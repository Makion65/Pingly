'use strict';
// Diagnostics harness — loaded FIRST in index.html, before every other app
// script. CSP forbids inline scripts, so this lives in its own file.
// Everything is logged via console.error, which the main-process
// console-message hook funnels into debug.log (no DevTools needed).
(function () {
  const tag = '[error-catcher]';

  function log() {
    try {
      const args = Array.from(arguments);
      console.error.apply(console, [tag].concat(args));
    } catch (_) { /* never throw from the catcher itself */ }
  }

  // Uncaught exceptions in any script (parse or runtime), with file/line.
  window.addEventListener('error', function (e) {
    log('window.error:', e && e.message, 'at', e && e.filename, ':', e && e.lineno);
  });

  // Rejected promises nobody awaited (e.g. a hanging/failed ipcRenderer.invoke).
  window.addEventListener('unhandledrejection', function (e) {
    const r = e && e.reason;
    const detail = r && (r.stack || r.message) ? (r.stack || r.message) : String(r);
    log('unhandledrejection:', detail);
  });

  // Report bridge availability right when the DOM is ready — this runs after
  // all <script> tags but BEFORE DOMContentLoaded handlers of app code fire,
  // so we see the true post-load state of the preload bridge.
  document.addEventListener('DOMContentLoaded', function () {
    log('DOMContentLoaded. bridge check: window.pingly =', typeof window.pingly,
      '| window.PinglyIpc =', typeof window.PinglyIpc,
      '| window.PinglyUi =', typeof window.PinglyUi,
      '| PinglyIpc.getServerStatus =',
      window.PinglyIpc && typeof window.PinglyIpc.getServerStatus,
      '| PinglyIpc.onServerState =',
      window.PinglyIpc && typeof window.PinglyIpc.onServerState);
  });

  log('script loaded (before app scripts)');
})();