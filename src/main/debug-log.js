'use strict';
// Tiny file-based logger so we can diagnose runtime issues when stdout/stderr
// redirection is unreliable in this environment (launch_out.log/launch_err.log
// both come back empty). Logging must never throw into the app.
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');

// Lives in the data dir (project root in dev, next to the exe when packaged)
// so it never lands inside the read-only app.asar.
const LOG_FILE = path.join(DATA_DIR, 'debug.log');

function fmt(v) {
  if (v instanceof Error) return v.stack || String(v);
  if (typeof v === 'object' && v !== null) {
    try { return JSON.stringify(v); } catch (_) { return String(v); }
  }
  return String(v);
}

function dlog(tag, ...parts) {
  try {
    const line = `[${new Date().toISOString()}] [${tag}] ${parts.map(fmt).join(' ')}\n`;
    fs.appendFileSync(LOG_FILE, line);
  } catch (_) { /* logging must never break the app */ }
}

// Truncate the log so each run starts with a clean file.
dlog.reset = function reset() {
  try { fs.writeFileSync(LOG_FILE, `# debug.log fresh run started ${new Date().toISOString()}\n`); } catch (_) {}
};

// Rotation: the log grew without bound. Once it passes ~2 MB, move it to
// debug.old.log (keeping one backup of the previous run) and start fresh.
// Runs once at require time, before main.js writes its RUN START line.
dlog.rotate = function rotate(maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size <= maxBytes) return;
    const oldFile = path.join(path.dirname(LOG_FILE), 'debug.old.log');
    try { fs.rmSync(oldFile, { force: true }); } catch (_) { /* ignore */ }
    fs.renameSync(LOG_FILE, oldFile);
  } catch (_) { /* no log file yet, or locked — never break the app */ }
};
dlog.rotate();

module.exports = dlog;