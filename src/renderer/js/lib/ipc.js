'use strict';
// Thin typed-ish wrapper around the preload bridge (window.pingly).
// Every IPC result is {ok, value} | {ok:false, error} — unwrap() normalizes
// failures into thrown Errors so views can use try/catch.
(function () {
  'use strict';

  const api = window.pingly;
  if (!api) {
    throw new Error('Pingly preload bridge missing — is contextIsolation/preload configured?');
  }

  // Must be async: every api.*() call returns a Promise from ipcRenderer.invoke.
  // A synchronous unwrap would inspect the Promise itself (res.ok === undefined)
  // and throw even when the main process replied successfully — this was the
  // real cause of the bogus "Unexpected IPC failure" toasts (threads were in
  // fact created on disk while the UI reported failure).
  async function unwrap(promise) {
    let res;
    try {
      res = await promise;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.error('[ipc] call rejected:', msg);
      throw err;
    }
    if (res && res.ok === true) return res.value;
    let detail;
    if (res && res.error) {
      detail = res.error;
    } else if (res === undefined || res === null) {
      // The main process replied with nothing — classic sign that a stale app
      // instance (started before the current code was saved) is handling IPC.
      detail = 'Main process sent no IPC reply. If you just changed code, a stale Pingly instance may still be running — fully quit it (check Task Manager for electron.exe) and restart.';
    } else {
      detail = `Malformed IPC reply from main process: ${JSON.stringify(res)}`.slice(0, 240);
    }
    console.error('[ipc] call failed:', detail);
    throw new Error(detail);
  }

  window.PinglyIpc = {
    // config
    getConfig: () => unwrap(api.config.get()),
    setConfig: (patch) => unwrap(api.config.set(patch)),
    // threads
    listThreads: () => unwrap(api.threads.list()),
    getThread: (id) => unwrap(api.threads.get(id)),
    createThread: (title) => unwrap(api.threads.create(title)),
    renameThread: (id, title) => unwrap(api.threads.rename(id, title)),
    deleteThread: (id) => unwrap(api.threads.remove(id)),
    searchThreads: (query) => unwrap(api.threads.search(query)),
    upgradeThreadTools: (id) => unwrap(api.threads.upgradeTools(id)),
    setWebSearch: (id, enabled) => unwrap(api.threads.setWebSearch(id, enabled)),
    compactThread: (id, mode, force) => unwrap(api.threads.compact(id, mode, force)),
    onThreadsUpdated: (cb) => api.threads.onUpdated(cb),
    // messages (delete a turn / re-send a user turn)
    deleteMessage: (threadId, messageId) => unwrap(api.messages.remove(threadId, messageId)),
    resendMessage: (threadId, messageId) => unwrap(api.messages.resend(threadId, messageId)),
    // attachments
    saveAttachment: (threadId, file) => unwrap(api.attachments.save(threadId, file)),
    getAttachmentUrl: (threadId, relPath, mime) => unwrap(api.attachments.getDataUrl(threadId, relPath, mime)),
    setAttachmentInclude: (threadId, messageId, attachmentId, include) =>
      unwrap(api.attachments.setInclude(threadId, messageId, attachmentId, include)),
    pickFiles: (threadId) => unwrap(api.dialog.pick(threadId)),
    pickLauncher: () => unwrap(api.dialog.pickLauncher()),
    // chat
    sendChat: (payload) => unwrap(api.chat.send(payload)),
    cancelChat: (threadId) => unwrap(api.chat.cancel(threadId)),
    onDelta: (cb) => api.chat.onDelta(cb),
    onMetrics: (cb) => api.chat.onMetrics(cb),
    onDone: (cb) => api.chat.onDone(cb),
    onToolActivity: (cb) => api.chat.onToolActivity(cb),
    onPreviewFile: (cb) => api.chat.onPreviewFile(cb),
    // mcp
    listMcpServers: () => unwrap(api.mcp.list()),
    saveMcp: (mcpConfig) => unwrap(api.mcp.save(mcpConfig)),
    testMcpTool: (serverId, toolName, args) => unwrap(api.mcp.testTool(serverId, toolName, args)),
    probeMcpTools: () => unwrap(api.mcp.probe()),
    listMcpDrives: () => unwrap(api.mcp.listDrives()),
    onMcpState: (cb) => api.mcp.onState(cb),
    // server + misc
    getServerStatus: () => unwrap(api.server.status()),
    startServer: () => unwrap(api.server.start()),
    stopServer: () => unwrap(api.server.stop()),
    listModels: (baseUrl, apiKey) => unwrap(api.server.listModels(baseUrl, apiKey)),
    onServerState: (cb) => api.server.onState(cb),
    switchModel: (profileId) => unwrap(api.models.switchTo(profileId)),
    openExternal: (url) => api.app.openExternal(url),
    // clipboard (right-click menu) + preview download
    readClipboardText: () => unwrap(api.clipboard.readText()),
    writeClipboardText: (text) => unwrap(api.clipboard.writeText(text)),
    saveFileAs: (name, text) => unwrap(api.files.saveAs(name, text))
  };

  // Shared helpers used across views
  window.PinglyUi = {
    toastEl: null,
    toastTimer: null,
    toast(message, kind) {
      const el = this.toastEl || (this.toastEl = document.getElementById('toast'));
      if (!el) return;
      el.textContent = message;
      el.classList.remove('hidden', 'toast-error');
      if (kind === 'error') el.classList.add('toast-error');
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => el.classList.add('hidden'), kind === 'error' ? 5000 : 2600);
    },
    formatBytes(n) {
      if (!Number.isFinite(n)) return '';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    },
    formatTime(ts) {
      if (!ts) return '';
      const d = new Date(ts);
      const now = new Date();
      const sameDay = d.toDateString() === now.toDateString();
      if (sameDay) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
      if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    },
    copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
      }
      return Promise.resolve(fallbackCopy(text));
      function fallbackCopy(t) {
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch { /* ignore */ }
        document.body.removeChild(ta);
      }
    }
  };
})();