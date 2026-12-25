'use strict';
// App-wide right-click menu: cut/copy/paste/select-all in editable fields,
// copy selection / copy message on chat text, open/copy on links. The
// sandboxed renderer cannot touch the OS clipboard directly, so text moves
// through the main-process clipboard IPC (window.PinglyIpc). Views may claim
// a right-click first via e.preventDefault() — code blocks get their own
// menu from chat-view.js before this document-level handler runs.
(function () {
  'use strict';

  let menuEl = null;
  let detachClose = null;

  function close() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
    if (detachClose) { detachClose(); detachClose = null; }
  }

  function attachCloseListeners() {
    const onDown = (e) => { if (menuEl && !menuEl.contains(e.target)) close(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const dismiss = () => close();
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('wheel', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    detachClose = () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }

  // items: array of { label, onClick } or '-' for a separator.
  function show(x, y, items) {
    close();
    const usable = (items || []).filter(Boolean);
    if (!usable.length) return;
    menuEl = document.createElement('div');
    menuEl.className = 'pmenu';
    menuEl.setAttribute('role', 'menu');
    for (const item of usable) {
      if (item === '-') {
        const sep = document.createElement('div');
        sep.className = 'pmenu-sep';
        menuEl.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pmenu-item';
      btn.setAttribute('role', 'menuitem');
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        close();
        try { item.onClick(); } catch { /* keep the app alive */ }
      });
      menuEl.appendChild(btn);
    }
    document.body.appendChild(menuEl);
    // Clamp so the menu always stays fully inside the viewport.
    const r = menuEl.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
    attachCloseListeners();
  }

  // Paste the OS clipboard into the currently focused editable element.
  async function pasteText() {
    let text = '';
    try { text = await window.PinglyIpc.readClipboardText(); } catch { return; }
    if (!text) return;
    document.execCommand('insertText', false, text);
  }

  function writeText(text) {
    if (!text) return;
    window.PinglyIpc.writeClipboardText(text).catch(() => { /* surfaced nowhere; best-effort */ });
  }

  function editableOf(target) {
    return (target && target.closest)
      ? target.closest('input, textarea, [contenteditable="true"]')
      : null;
  }

  document.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return; // a view already provided its own menu
    e.preventDefault();
    const target = e.target;
    const editable = editableOf(target);
    const items = [];

    if (editable) {
      // Editable field (composer, settings, search…): classic edit menu.
      items.push(
        { label: '✂  Cut', onClick: () => { editable.focus(); document.execCommand('cut'); } },
        { label: '⧉  Copy', onClick: () => { editable.focus(); document.execCommand('copy'); } },
        '-',
        { label: '📋  Paste', onClick: () => { editable.focus(); pasteText(); } },
        {
          label: '☑  Select all',
          onClick: () => {
            editable.focus();
            if (typeof editable.select === 'function') editable.select();
            else document.execCommand('selectAll');
          }
        }
      );
    } else {
      const selection = window.getSelection ? String(window.getSelection() || '') : '';
      if (selection.trim()) {
        items.push({ label: '⧉  Copy selection', onClick: () => writeText(selection) });
      }
      if (target && target.closest) {
        const msgContent = target.closest('.msg-content');
        if (msgContent) {
          items.push({ label: '⧉  Copy message', onClick: () => writeText(msgContent.textContent || '') });
        }
        const link = target.closest('a.md-link');
        if (link) {
          items.push(
            { label: '↗  Open link', onClick: () => window.PinglyIpc.openExternal(link.href) },
            { label: '⧉  Copy link address', onClick: () => writeText(link.href) }
          );
        }
      }
    }

    if (items.length) show(e.clientX, e.clientY, items);
  });

  // Any left-click outside a future menu closes a stale one (safety net).
  window.addEventListener('contextmenu', close, true);

  window.PinglyContextMenu = { show, close };
})();