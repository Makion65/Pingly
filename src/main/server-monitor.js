'use strict';
// Polls the PolyStrata status URL and derives offline / loading / ready.
// Heuristic: connection failure => offline; port open but /v1/models not yet
// serving entries => loading (model weights still being read); models listed
// => ready. Transitions are pushed to the renderer via the onChange callback.
const dlog = require('./debug-log');
const POLL_INTERVAL_MS = 5000;
const PROBE_TIMEOUT_MS = 3000;

class ServerMonitor {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.onChange = null; // (state) => void
    this.state = { status: 'offline', note: '', changedAt: Date.now() };
    this.timer = null;
    this.probing = false;
  }

  getState() {
    return { ...this.state };
  }

  start() {
    if (this.timer) return;
    dlog('monitor', 'start() — probing now');
    this.probe();
    this.timer = setInterval(() => this.probe(), POLL_INTERVAL_MS);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async probe() {
    if (this.probing) return;
    this.probing = true;
    try {
      const cfg = this.getConfig();
      let origin;
      try {
        origin = new URL(cfg.baseUrl).origin;
      } catch {
        this.setState('offline');
        return;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
      try {
        // Status monitor URL: probe the server root first.
        await fetch(origin, { method: 'GET', signal: ctrl.signal });
        // Port is open — check whether the model is actually served yet.
        let ready = false;
        let note = '';
        try {
          const m = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
            headers: { Authorization: `Bearer ${cfg.apiKey && cfg.apiKey.trim() ? cfg.apiKey.trim() : 'local'}` },
            signal: ctrl.signal
          });
          if (m.ok) {
            const j = await m.json();
            ready = Array.isArray(j.data) && j.data.length > 0;
          } else if (m.status === 401 || m.status === 403) {
            // Server is up but rejects the key: surface that instead of
            // polling "Connecting…" forever with no explanation.
            note = 'auth';
          }
        } catch {
          ready = false;
        }
        this.setState(ready ? 'ready' : 'loading', ready ? '' : note);
      } catch {
        this.setState('offline');
      } finally {
        clearTimeout(timer);
      }
    } finally {
      this.probing = false;
    }
  }

  setState(status, note = '') {
    if (this.state.status === status && (this.state.note || '') === note) return;
    dlog('monitor', `state ${this.state.status}${this.state.note ? `:${this.state.note}` : ''} -> ${status}${note ? `:${note}` : ''}`);
    this.state = { status, note, changedAt: Date.now() };
    if (this.onChange) this.onChange(this.getState());
  }
}

module.exports = { ServerMonitor };