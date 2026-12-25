'use strict';
// Sidebar: conversation list (contacts-style, per the messenger mockups),
// new/rename/delete, and debounced search over titles + message content.
(function () {
  'use strict';

  const els = {};
  let onSelect = null;          // (threadId) => void  — set by app.js
  let onRename = null;          // (threadId, currentTitle) => void — set by app.js
  let onDelete = null;          // (threadId) => void — set by app.js
  let currentId = null;
  let threads = [];
  let searchTimer = null;

  function initials(title) {
    const words = String(title || '?').trim().split(/\s+/).slice(0, 2);
    return words.map((w) => w[0] || '').join('').toUpperCase() || '?';
  }

  function renderList(items, snippets) {
    els.list.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'thread-snippet';
      empty.style.padding = '14px 10px';
      empty.textContent = els.search.value.trim() ? 'No matches' : 'No conversations yet';
      els.list.appendChild(empty);
      return;
    }
    for (const t of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thread-item' + (t.id === currentId ? ' active' : '');
      btn.dataset.id = t.id;

      const av = document.createElement('div');
      av.className = 'thread-avatar';
      av.textContent = initials(t.title);

      const meta = document.createElement('div');
      meta.className = 'thread-meta';
      const title = document.createElement('div');
      title.className = 'thread-title';
      title.textContent = t.title; // textContent = safe
      meta.appendChild(title);
      const sub = snippets && snippets[t.id]
        ? snippets[t.id]
        : window.PinglyUi.formatTime(t.updatedAt);
      const snippet = document.createElement('div');
      snippet.className = 'thread-snippet';
      snippet.textContent = sub;
      meta.appendChild(snippet);

      const time = document.createElement('span');
      time.className = 'thread-time';
      time.textContent = window.PinglyUi.formatTime(t.updatedAt);

      btn.append(av, meta, time);
      btn.addEventListener('click', () => {
        if (onSelect) onSelect(t.id);
      });
      // Right-click: rename/delete straight from the list (messenger-style).
      // preventDefault claims the right-click before context-menu.js's
      // document-level handler sees it, so only our menu shows.
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (!window.PinglyContextMenu) return;
        const items = [];
        if (onRename) items.push({ label: '✏  Rename…', onClick: () => onRename(t.id, t.title) });
        if (onDelete) items.push({ label: '🗑  Delete…', onClick: () => onDelete(t.id) });
        window.PinglyContextMenu.show(e.clientX, e.clientY, items);
      });
      els.list.appendChild(btn);
    }
  }

  async function refresh() {
    try {
      const q = els.search.value.trim();
      if (q) {
        const results = await window.PinglyIpc.searchThreads(q);
        threads = results.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updatedAt }));
        const snippets = {};
        for (const r of results) if (r.snippet) snippets[r.id] = r.snippet;
        renderList(threads, snippets);
      } else {
        threads = await window.PinglyIpc.listThreads();
        renderList(threads, null);
      }
    } catch (err) {
      window.PinglyUi.toast(`Could not load conversations: ${err.message}`, 'error');
    }
  }

  function setCurrent(id) {
    currentId = id;
    for (const el of els.list.querySelectorAll('.thread-item')) {
      el.classList.toggle('active', el.dataset.id === id);
    }
  }

  function init(handlers) {
    onSelect = handlers.onSelect;
    onRename = handlers.onRename || null;
    onDelete = handlers.onDelete || null;
    els.list = document.getElementById('thread-list');
    els.search = document.getElementById('thread-search');
    els.newChat = document.getElementById('btn-new-chat');

    els.newChat.addEventListener('click', () => handlers.onNew());
    els.search.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refresh, 220);
    });
    refresh();
  }

  window.ThreadSidebar = { init, refresh, setCurrent };
})();