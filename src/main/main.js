'use strict';
// Pingly main process: app lifecycle, window creation (hardened), wiring of
// monitor/launcher/IPC. All network + fs work happens in sibling modules.
const path = require('node:path');
const { app, BrowserWindow, shell } = require('electron');
const { ensureDataDirs } = require('./paths');
const { getConfig, setConfig } = require('./config-store');
const { pruneAttachments } = require('./attachment-store');
const { ServerMonitor } = require('./server-monitor');
const { ProcessManager } = require('./process-manager');
const { registerIpc } = require('./ipc');
const { McpManager } = require('./mcp/mcp-manager');
const dlog = require('./debug-log');

// Diagnostics: capture crashes / unhandled rejections into debug.log.
process.on('uncaughtException', (err) => dlog('main', 'uncaughtException', err));
process.on('unhandledRejection', (reason) => dlog('main', 'unhandledRejection', reason));
dlog('main', '=== RUN START === argv=' + JSON.stringify(process.argv));

const SMOKE = process.argv.includes('--smoke');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    // Never exit silently: this happens whenever a stale Pingly instance still
    // holds the lock, making `npm start` look like a no-op while the old window
    // (running old main-process code) stays on screen.
    console.error('[main] Another Pingly instance is already running — this launch is exiting.');
    console.error('[main] Fully quit the old app (close every Pingly window / stop it in Task Manager) and run npm start again.');
  app.quit();
} else {
  let mainWindow = null;
  let monitor = null;
  let processManager = null;
  let mcp = null;

  function broadcast(channel, payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    ensureDataDirs();

    // Attachment retention pruning (data/config.json -> attachmentRetention).
    const cfg = getConfig();
    if (cfg.attachmentRetention === '7d') pruneAttachments(7);
    else if (cfg.attachmentRetention === '30d') pruneAttachments(30);

    monitor = new ServerMonitor(getConfig);
    monitor.onChange = (state) => { dlog('monitor', 'onChange -> ' + JSON.stringify(state)); broadcast('server:state', state); };
    processManager = new ProcessManager({ getConfig, setConfig, monitor });
    // MCP server manager: connects configured stdio/HTTP servers, exposes the
    // tool registry to ipc.js, and pushes live status to the renderer.
    mcp = new McpManager({
      getConfig,
      onChange: (status) => broadcast('mcp:state', status)
    });
    registerIpc({ monitor, processManager, getConfig, mcp, broadcast });

    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 960,
      minHeight: 620,
      backgroundColor: '#0b0713',
      title: 'Pingly',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
        contextIsolation: true,   // required by guidelines
        nodeIntegration: false,   // required by guidelines
        sandbox: true,
        spellcheck: false
      }
    });

    // --- renderer/main diagnostics (written to debug.log) ---
    const wcDiag = mainWindow.webContents;
    // Electron 45 delivers console-message as a single details object
    // ({level, message, line, sourceId}). Registering a multi-arg listener
    // triggers the "'console-message' arguments are deprecated" warning, and
    // the old code also had message/level in the wrong positions for the
    // legacy form — so take exactly one parameter here.
    wcDiag.on('console-message', (details) => {
      const { level, message, line, sourceId } = (details && typeof details === 'object') ? details : {};
      dlog('renderer', `[L${level}] ${message} (${sourceId}:${line})`);
    });
    wcDiag.on('did-finish-load', () => dlog('main', 'did-finish-load'));
    wcDiag.on('did-fail-load', (e, code, desc, url) => dlog('main', `did-fail-load code=${code} desc=${desc} url=${url}`));
    wcDiag.on('preload-error', (e, preloadPath, error) => dlog('main', `preload-error ${preloadPath}: ${error && error.message}`));
    wcDiag.on('render-process-gone', (e, details) => dlog('main', `render-process-gone ${JSON.stringify(details)}`));
    dlog('main', 'window created; loading index.html');

    // Open http(s) links in the external browser, never inside the app.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (e, url) => {
      // Block any navigation away from the local app shell.
      if (!url.startsWith('file:')) e.preventDefault();
    });

    mainWindow.once('ready-to-show', () => mainWindow.show());
    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    if (process.env.PINGLY_DEVTOOLS === '1') mainWindow.webContents.openDevTools({ mode: 'detach' });

    monitor.start();

    // Connect configured MCP servers in the background — a broken server must
    // never block the window or plain chat (each connect is caught in init()).
    mcp.init().catch((err) => dlog('mcp', 'init failed:', err));

    // Optional auto-start: only when the server is NOT already reachable.
    if (cfg.autoStartServer) {
      setTimeout(() => {
        const st = monitor.getState();
        if (st.status === 'offline') {
          processManager.start().catch((err) => console.error('[main] autostart failed:', err));
        }
      }, 1500);
    }

    if (SMOKE) {
      const wc = mainWindow.webContents;
      const timeout = setTimeout(() => { console.log('SMOKE_TIMEOUT'); app.exit(1); }, 25000);
      wc.once('did-finish-load', () => {
        console.log('SMOKE_OK');
        setTimeout(() => { clearTimeout(timeout); console.log('SMOKE_DONE'); app.exit(0); }, 3000);
      });
      wc.once('render-process-gone', (e, details) => {
        clearTimeout(timeout);
        console.error('SMOKE_RENDER_GONE', JSON.stringify(details));
        app.exit(1);
      });
      wc.once('did-fail-load', (e, code, desc) => {
        clearTimeout(timeout);
        console.error('SMOKE_LOAD_FAILED', code, desc);
        app.exit(1);
      });
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    try { if (mcp) mcp.shutdownAll(); } catch (err) { console.error('[main] mcp.shutdownAll:', err.message); }
    try { if (processManager) processManager.killManagedOnExit(); } catch (err) { console.error('[main] killManagedOnExit:', err.message); }
    try { if (monitor) monitor.stop(); } catch { /* ignore */ }
  });
}