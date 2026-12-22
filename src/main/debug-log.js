'use strict';
// Tiny file-based logger so we can diagnose runtime issues when stdout/stderr
// redirection is unreliable in this environment (launch_out.log/launch_err.log
// both come back empty). Logging must never throw into the app.
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, '..', '..', 'debug.log');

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

module.exports = dlog;