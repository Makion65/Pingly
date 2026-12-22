'use strict';
// Optional lifecycle control for run-gemma4-ud-q4_k_m.bat.
// Rules (per guidelines):
// - Never kill a server this app did not spawn.
// - Spawn detached via `cmd /d /s /c "<bat>"` so paths with spaces work, then
//   `taskkill /PID <pid> /T /F` the whole tree on stop/exit so strata-poly.exe
//   and strata-vision.exe never stay orphaned holding VRAM.
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { stripPathQuotes } = require('./config-store');

class ProcessManager {
  constructor({ getConfig, setConfig, monitor }) {
    this.getConfig = getConfig;
    this.setConfig = setConfig;
    this.monitor = monitor;
    this.child = null;
    this.launchedByApp = false;
  }

  get isManaged() {
    return Boolean(this.launchedByApp && this.child && this.child.exitCode === null && !this.child.killed);
  }

  async start() {
    const state = this.monitor.getState();
    if (state.status === 'ready') {
      return { started: false, reason: 'already-running-external', message: 'PolyStrata is already running — leaving it untouched.' };
    }
    const cfg = this.getConfig();
    // Start must run the SELECTED model's server: prefer the active profile's
    // launcher and fall back to the global launcherPath (legacy single-launcher
    // setups). Previously this read only cfg.launcherPath, so the button always
    // launched one fixed script no matter which model was selected.
    const profile = (cfg.modelProfiles || []).find((p) => p.id === cfg.activeProfileId);
    // Defensive: legacy configs may still hold quoted paths (fs.existsSync
    // treats the quotes literally and reports "Launcher not found").
    const launcherPath = stripPathQuotes((profile && profile.launcherPath) || cfg.launcherPath || '');
    if (!launcherPath) {
      return { started: false, reason: 'no-launcher', message: 'Set the launcher .bat path in Settings first.' };
    }
    if (!fs.existsSync(launcherPath)) {
      return { started: false, reason: 'missing-launcher', message: `Launcher not found: ${launcherPath}` };
    }
    if (this.isManaged) {
      return { started: false, reason: 'already-managed', message: 'The launcher is already managed by this app.' };
    }

    const child = spawn(
      process.env.comspec || 'cmd.exe',
      ['/d', '/s', '/c', `"${launcherPath}"`],
      {
        cwd: path.dirname(launcherPath),
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
        // Tells launcher .bat files that Pingly owns this process tree: they
        // should skip any "relaunch myself in a minimized window" step,
        // which would orphan the server and break taskkill /T on Stop.
        env: { ...process.env, PINGLY_MANAGED_LAUNCH: '1' }
      }
    );
    this.child = child;
    this.launchedByApp = true;
    child.on('error', (err) => {
      console.error('[process-manager] launcher spawn error:', err.message);
      this.launchedByApp = false;
    });
    child.unref();
    return {
      started: true,
      pid: child.pid,
      message: 'Launcher started — the first load can take 1–3 minutes while ~17 GB of weights are read.'
    };
  }

  stop() {
    if (!this.isManaged) {
      return {
        stopped: false,
        message: this.launchedByApp
          ? 'The launcher process already exited.'
          : 'This app did not start the server, so it will not be stopped.'
      };
    }
    this.killTree();
    return { stopped: true, message: 'Stopped the managed server process tree.' };
  }

  // One-click model switch: kill the managed tree, wait for the (shared) port
  // to be released, persist the profile, then launch the new launcher .bat.
  // Same rule as stop(): never touch a server this app did not spawn.
  async switchTo(profileId) {
    const cfg = this.getConfig();
    const profile = (cfg.modelProfiles || []).find((p) => p.id === profileId);
    if (!profile) throw new Error('That model profile no longer exists.');

    // A profile may legally have NO launcher (e.g. an Ollama model served by
    // the system-tray app): switching then only applies its saved settings —
    // no server is stopped or started. A profile WITH a launcher must point
    // at an existing file.
    const launcherPath = stripPathQuotes(profile.launcherPath || '');
    const hasLauncher = Boolean(launcherPath);
    if (hasLauncher && !fs.existsSync(launcherPath)) {
      throw new Error(`Launcher not found: ${launcherPath}`);
    }

    // Check server ownership BEFORE persisting anything: if a server is
    // running that this app did not start, the switch must fail without
    // touching the config — otherwise the app would point at the new
    // profile while the old model is still serving requests (config and
    // running server left out of sync).
    const state = this.monitor.getState();
    if (state.status !== 'offline' && !this.isManaged) {
      throw new Error('PolyStrata is running, but this app did not start it — close it first, then switch.');
    }
    if (this.isManaged && cfg.activeProfileId === profileId && cfg.launcherPath === profile.launcherPath && state.status === 'ready') {
      return { switched: false, message: `"${profile.name}" is already the active model.` };
    }

    // Build the config patch. Profiles saved since the settings-snapshot
    // change carry a full snapshot (URL, key, generation options) that is
    // applied on switch; older profiles only carry launcherPath + model.
    const patch = { activeProfileId: profile.id };
    const snap = profile.settings && typeof profile.settings === 'object' ? profile.settings : null;
    if (snap) {
      for (const key of ['baseUrl', 'apiKey', 'model', 'contextLimit', 'temperature',
        'repetitionPenalty', 'maxTokens', 'systemPrompt', 'launcherPath']) {
        if (snap[key] !== undefined && snap[key] !== null) patch[key] = snap[key];
      }
    }
    if (!patch.launcherPath) patch.launcherPath = profile.launcherPath;
    if (!patch.model && profile.model) patch.model = profile.model;

    // Validate + persist BEFORE killing the old server, so an invalid
    // snapshot fails the switch without taking the running server down.
    if (typeof this.setConfig !== 'function') throw new Error('Config writer unavailable.');
    this.setConfig(patch);

    if (!hasLauncher) {
      // Settings-only switch: the profile is now active and its snapshot is
      // applied, but there is no server to start for it.
      return {
        switched: true,
        profile: { id: profile.id, name: profile.name },
        start: {
          started: false,
          reason: 'no-launcher',
          message: `Settings applied. "${profile.name}" has no launcher script, so no server was started — start one yourself, or set a launcher for this profile in Settings.`
        }
      };
    }

    if (this.isManaged) {
      this.killTree();
      let origin = null;
      try { origin = new URL(cfg.baseUrl).origin; } catch { /* skip the port wait */ }
      if (origin) await this.waitForPortFree(origin, 20000);
      try { this.monitor.setState('offline'); } catch { /* ignore */ }
    }

    const res = await this.start();
    return { switched: true, profile: { id: profile.id, name: profile.name }, start: res };
  }

  // PolyStrata builds share one port, so the old server must fully release it
  // before the new launcher can bind. Polls until the connection is refused.
  waitForPortFree(origin, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return (async () => {
      while (Date.now() < deadline) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 1500);
        try {
          await fetch(origin, { signal: ctrl.signal });
          // Server still answering — wait and re-check.
        } catch (err) {
          if (!err || err.name !== 'AbortError') return; // refused/failed => port free
        } finally {
          clearTimeout(t);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error('The previous server did not release the port in time — wait a few seconds and try again.');
    })();
  }

  killTree() {
    if (!this.child || !this.child.pid) return;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill.exe', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 });
      } else {
        try { process.kill(-this.child.pid, 'SIGKILL'); } catch { try { this.child.kill('SIGKILL'); } catch { /* ignore */ } }
      }
    } catch (err) {
      console.error('[process-manager] kill failed:', err.message);
    }
    this.launchedByApp = false;
  }

  // Called from before-quit: only ever kills a tree this app spawned.
  killManagedOnExit() {
    this.killTree();
  }
}

module.exports = { ProcessManager };