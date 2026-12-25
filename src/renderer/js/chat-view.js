'use strict';
// Chat view: message rendering (safe markdown), streaming with live tok/sec +
// context fill, pending-attachment tray, paste/+/drag-drop attachment paths,
// copy buttons, lightbox. All network + disk work happens in the main process.
(function () {
  'use strict';

  const els = {};
  let onThreadChanged = null; // () => void — sidebar/header refresh (app.js)

  let currentThread = null;
  let pending = [];            // attachment metas not yet sent
  const dataUrlCache = new Map(); // `${threadId}:${attId}` -> dataURL | null
  const mdBlockCache = new WeakMap(); // content element -> codeBlocks[]

  const stream = {
    active: false,
    threadId: null,
    text: '',
    reasoning: '',      // thinking-model reasoning text (streaming only, never persisted)
    rafPending: false,
    liveEl: null,       // bubble content element receiving answer deltas
    rowEl: null,        // the whole live row (removed on error so no stale typing bubble)
    reasoningEl: null,      // <details> block inside the live bubble
    reasoningTextEl: null,  // text container inside the reasoning block
    activityEl: null,       // live tool-activity container inside the bubble
    activityRows: new Map(),  // activityId -> DOM row
    activityInfo: new Map()   // activityId -> "server.tool" label
  };

  // ---------------- helpers ----------------

  function roleLabel(role) { return role === 'user' ? 'You' : role === 'tool' ? 'Tool' : 'Pingly'; }
  function avatarText(role) { return role === 'user' ? '☺' : role === 'tool' ? '🔧' : 'P'; }

  function argsPreview(args) {
    let s = '';
    try {
      s = JSON.stringify(args || {});
      if (s.length > 56) s = `${s.slice(0, 56)}…`;
    } catch { s = ''; }
    return s === '{}' ? '' : ` ${s}`;
  }

  async function attDataUrl(threadId, att) {
    const key = `${threadId}:${att.id}`;
    if (dataUrlCache.has(key)) return dataUrlCache.get(key);
    let url = null;
    try {
      url = await window.PinglyIpc.getAttachmentUrl(threadId, att.relPath, att.mime);
    } catch { url = null; }
    dataUrlCache.set(key, url);
    return url;
  }

  function buildAttachmentList(threadId, atts, msgEl) {
    const wrap = document.createElement('div');
    wrap.className = 'att-list';
    for (const att of atts || []) {
      if (att.kind === 'image') {
        const img = document.createElement('img');
        img.className = 'att-img';
        img.alt = att.name;
        img.title = att.name;
        img.addEventListener('click', () => {
          if (img.src) window.ChatView.showLightbox(img.src);
        });
        attDataUrl(threadId, att).then((url) => {
          if (url) img.src = url;
          else img.replaceWith(missingNote(att));
        });
        wrap.appendChild(img);
      } else {
        const chip = document.createElement('span');
        chip.className = 'att-chip' + (att.includeInContext === false ? ' off' : '');
        const name = document.createElement('span');
        name.className = 'att-name';
        name.textContent = att.name;
        const size = document.createElement('span');
        size.className = 'att-size';
        size.textContent = window.PinglyUi.formatBytes(att.size);
        chip.append(name, size);
        // Toggle whether this (older) attachment is sent to the model —
        // lets multi-day threads near the context limit drop image payloads.
        if (msgEl && msgEl.dataset.messageId) {
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'att-toggle';
          toggle.title = att.includeInContext === false
            ? 'Include in context (send to model)'
            : 'Exclude from context (keep file locally)';
          toggle.textContent = att.includeInContext === false ? '⊘' : '👁';
          toggle.addEventListener('click', async () => {
            const next = !(att.includeInContext !== false);
            try {
              await window.PinglyIpc.setAttachmentInclude(threadId, msgEl.dataset.messageId, att.id, next);
              att.includeInContext = next;
              chip.classList.toggle('off', !next);
              toggle.textContent = next ? '👁' : '⊘';
            } catch (err) {
              window.PinglyUi.toast(err.message, 'error');
            }
          });
          chip.appendChild(toggle);
        }
        wrap.appendChild(chip);
      }
    }
    return wrap;
  }

  function missingNote(att) {
    const note = document.createElement('span');
    note.className = 'att-missing';
    note.textContent = `⚠ ${att.name} (file expired — removed by retention policy)`;
    return note;
  }
  function renderMarkdownInto(el, text) {
    const { html, codeBlocks } = window.SafeMarkdown.render(text);
    el.innerHTML = html; // fully escaped/sanitized by SafeMarkdown
    if (codeBlocks.length) mdBlockCache.set(el, codeBlocks);
    else mdBlockCache.delete(el);
  }

  // Tool-result message: a compact card (server.tool, status, duration) with
  // the raw result text. No copy/delete actions — deleting a single tool
  // result would orphan its assistant tool_call, and the UI only truncates
  // from user/assistant boundaries.
  function buildToolResultEl(msg) {
    const row = document.createElement('div');
    row.className = 'msg tool';
    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = '🔧';
    const body = document.createElement('div');
    body.className = 'msg-body';
    const role = document.createElement('div');
    role.className = 'msg-role';
    role.textContent = `Tool · ${window.PinglyUi.formatTime(msg.createdAt)}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const card = document.createElement('div');
    card.className = 'tool-result-card';
    const head = document.createElement('div');
    head.className = 'tool-result-head';
    const ok = msg.status === 'ok';
    const mark = document.createElement('span');
    mark.className = ok ? 'tool-status-ok' : 'tool-status-err';
    mark.textContent = ok ? '✓' : '✗';
    const name = document.createElement('span');
    const dur = Number.isFinite(msg.durationMs) && msg.durationMs > 0 ? ` · ${msg.durationMs}ms` : '';
    name.textContent = `${msg.server || '?'}.${msg.tool || '?'}${msg.truncated ? ' (truncated)' : ''}${dur}`;
    head.append(mark, name);
    const pre = document.createElement('pre');
    pre.className = 'tool-result-text';
    pre.textContent = typeof msg.result === 'string' ? msg.result : '';
    card.append(head, pre);
    bubble.appendChild(card);
    body.append(role, bubble);
    row.append(avatar, body);
    return row;
  }

  function buildMessageEl(msg) {
    if (msg.role === 'tool') return buildToolResultEl(msg);
    const row = document.createElement('div');
    row.className = `msg ${msg.role === 'user' ? 'user' : 'assistant'}`;
    if (msg.id) row.dataset.messageId = msg.id;

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = avatarText(msg.role);

    const body = document.createElement('div');
    body.className = 'msg-body';

    const role = document.createElement('div');
    role.className = 'msg-role';
    role.textContent = `${roleLabel(msg.role)} · ${window.PinglyUi.formatTime(msg.createdAt)}`;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    if (msg.attachments && msg.attachments.length) {
      bubble.appendChild(buildAttachmentList(currentThread.id, msg.attachments, row));
    }

    const content = document.createElement('div');
    content.className = 'msg-content';
    if (msg.role === 'assistant') {
      renderMarkdownInto(content, msg.content);
    } else {
      // User text is plain (no markdown) but still escaped for safety.
      content.innerHTML = window.SafeMarkdown.escapeHtml(msg.content).replace(/\n/g, '<br>');
    }
    bubble.appendChild(content);
    // Assistant turns that called tools: show what was called as compact chips
    // under the bubble (the results render as their own tool rows below).
    if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'tool-call-chips';
      for (const c of msg.toolCalls) {
        const chip = document.createElement('span');
        chip.className = 'tool-chip';
        chip.textContent = `⚙ ${c.server || '?'}.${c.tool || '?'}${argsPreview(c.args)}`;
        if (c.key) chip.title = `Tool key: ${c.key}`;
        chips.appendChild(chip);
      }
      bubble.appendChild(chips);
    }
    body.append(role, bubble);

    // One-click copy on replies
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-copy';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => {
      window.PinglyUi.copyText(msg.content || '');
      copyBtn.textContent = 'Copied ✓';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
    });
    actions.appendChild(copyBtn);
    // Re-send a user turn: truncates the thread after it, then sends it again.
    if (msg.role === 'user' && msg.id) {
      const resendBtn = document.createElement('button');
      resendBtn.type = 'button';
      resendBtn.className = 'btn-copy';
      resendBtn.textContent = '↻ Re-send';
      resendBtn.title = 'Delete this message and everything after it, then send it again';
      resendBtn.addEventListener('click', () => { resendMessage(msg.id); });
      actions.appendChild(resendBtn);
    }
    // Delete this message and everything after it.
    if (msg.id) {
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn-copy btn-msg-danger';
      deleteBtn.textContent = 'Delete';
      deleteBtn.title = 'Delete this message and everything after it';
      deleteBtn.addEventListener('click', () => { deleteMessage(msg.id); });
      actions.appendChild(deleteBtn);
    }
    if (msg.role === 'assistant' && msg.finishReason === 'stopped') {
      const note = document.createElement('span');
      note.className = 'att-missing';
      note.textContent = '(stopped)';
      actions.appendChild(note);
    }
    body.appendChild(actions);

    row.append(avatar, body);
    return row;
  }

  function isNearBottom() {
    return els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 120;
  }

  function scrollToBottom(force) {
    if (force || isNearBottom()) {
      els.messages.scrollTop = els.messages.scrollHeight;
    }
  }

  function renderThread(thread) {
    els.messages.textContent = '';
    const hasMessages = thread.messages && thread.messages.length > 0;
    els.emptyState.classList.toggle('hidden', Boolean(hasMessages));
    els.messages.classList.toggle('hidden', !hasMessages);
    for (const msg of thread.messages || []) {
      els.messages.appendChild(buildMessageEl(msg));
    }
    els.chatTitle.textContent = thread.title;
    els.chatSubtitle.textContent =
      `${thread.messages.length} message${thread.messages.length === 1 ? '' : 's'} · stored locally`;
    scrollToBottom(true);
  }
  // ---------------- streaming ----------------

  function setStreamingUI(on) {
    els.btnSend.classList.toggle('hidden', on);
    els.btnStop.classList.toggle('hidden', !on);
    els.input.disabled = on;
    if (on) {
      setStatus('Generating…');
    } else {
      setStatus('Ready');
      // Keep the final tok/sec visible after the reply finishes; the next
      // stream's metrics events overwrite it as soon as generation starts.
    }
  }

  function setStatus(text) {
    els.statusText.textContent = text;
  }

  function createLiveAssistant() {
    const row = document.createElement('div');
    row.className = 'msg assistant';
    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = 'P';
    const body = document.createElement('div');
    body.className = 'msg-body';
    const role = document.createElement('div');
    role.className = 'msg-role';
    role.textContent = 'Pingly · typing';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    // Reasoning must be a SIBLING of the answer content: scheduleLiveRender()
    // replaces stream.liveEl's innerHTML wholesale, and the block stays put
    // because it lives outside the element being re-rendered.
    const reasoning = document.createElement('details');
    reasoning.className = 'msg-reasoning hidden';
    const summary = document.createElement('summary');
    summary.textContent = 'Thinking…';
    const reasoningText = document.createElement('div');
    reasoningText.className = 'msg-reasoning-text';
    reasoning.append(summary, reasoningText);
    bubble.appendChild(reasoning);
    const content = document.createElement('div');
    content.className = 'msg-content';
    content.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
    bubble.appendChild(content);
    // Live tool-activity rows (start/done/note) appear here while the agentic
    // loop executes MCP tools between streams.
    const activity = document.createElement('div');
    activity.className = 'tool-activity hidden';
    bubble.appendChild(activity);
    body.append(role, bubble);
    row.append(avatar, body);
    els.messages.classList.remove('hidden');
    els.emptyState.classList.add('hidden');
    els.messages.appendChild(row);
    stream.liveEl = content;
    stream.reasoningEl = reasoning;
    stream.reasoningTextEl = reasoningText;
    stream.activityEl = activity;
    stream.activityRows = new Map();
    stream.activityInfo = new Map();
    stream.rowEl = row;
    scrollToBottom(true);
    return content;
  }

  function scheduleLiveRender() {
    if (stream.rafPending) return;
    stream.rafPending = true;
    requestAnimationFrame(() => {
      stream.rafPending = false;
      if (!stream.liveEl || !stream.active) return;
      renderMarkdownInto(stream.liveEl, stream.text);
      scrollToBottom(false);
    });
  }

  function updateMetrics(snap) {
    if (!snap) return;
    if (Number.isFinite(snap.tokPerSec)) {
      // Show the completion token count next to the rate so the two can be
      // cross-checked against the server console (it includes hidden
      // reasoning tokens for thinking models).
      const toks = Number.isFinite(snap.completionTokens)
        ? ` · ${Math.round(snap.completionTokens).toLocaleString()} tokens out`
        : '';
      els.tokRate.textContent = `${snap.tokPerSec.toFixed(1)} tok/sec${toks}`;
      els.tokRate.title = 'Generation speed and completion tokens (includes hidden reasoning tokens for thinking models).';
    }
    const pct = Math.max(0, Math.min(100, snap.fillPct || 0));
    els.ctxFill.style.width = `${pct}%`;
    els.ctxFill.classList.toggle('ok', pct < 70);
    els.ctxFill.classList.toggle('warn', pct >= 70 && pct < 90);
    els.ctxFill.classList.toggle('crit', pct >= 90);
    els.ctxNumbers.textContent = `${Math.round(snap.contextUsed).toLocaleString()} / ${Number(snap.contextLimit).toLocaleString()}`;
    els.ctxWrap.title = `Context used: ${Math.round(snap.contextUsed).toLocaleString()} of ${Number(snap.contextLimit).toLocaleString()} tokens (${pct.toFixed(1)}%)`;
  }

  async function finalizeStream(error) {
    if (!stream.active) return;
    stream.active = false;
    stream.threadId = null;
    setStreamingUI(false);
    if (error) {
      // Remove the optimistic live row (the "Pingly · typing" dots). Leaving
      // it in place stranded a permanent typing bubble above every error.
      if (stream.rowEl) {
        try { stream.rowEl.remove(); } catch { /* already gone */ }
      }
      const errEl = document.createElement('div');
      errEl.className = 'bubble error-bubble';
      errEl.textContent = `⚠ ${error}`;
      els.messages.appendChild(errEl);
      setStatus('Error');
      scrollToBottom(true);
    } else {
      // Replace the optimistic live DOM with the persisted thread so the
      // rows get real message ids — which is what enables the per-message
      // Delete / Re-send buttons (both are gated on msg.id).
      await reloadCurrent();
    }
    stream.liveEl = null;
    stream.rowEl = null;
    stream.reasoningEl = null;
    stream.reasoningTextEl = null;
    stream.activityEl = null;
    stream.activityRows = new Map();
    stream.activityInfo = new Map();
    stream.reasoning = '';
    if (onThreadChanged) onThreadChanged();
  }

  // Starts a generation: locks the composer, shows the live bubble and
  // primes the stream state. Shared by sendMessage and resendMessage.
  function beginStream() {
    stream.active = true;
    stream.threadId = currentThread ? currentThread.id : null;
    stream.text = '';
    stream.reasoning = '';
    setStreamingUI(true);
    createLiveAssistant();
  }

  async function sendMessage() {
    if (!currentThread) {
      window.PinglyUi.toast('Create or select a conversation first');
      return;
    }
    if (stream.active) return;
    const text = els.input.value;
    const ids = pending.map((p) => p.id);
    if (!text.trim() && ids.length === 0) return;

    els.input.value = '';
    autoGrow();
    // Capture BEFORE clearing: clearPending() resets the shared display
    // snapshot, and reading it afterwards sent an empty attachment list, so
    // chips were missing from the optimistic user bubble until reload.
    const snapshot = pending.slice();
    clearPending();
    pending = [];

    await sendTurn(text, ids, snapshot);
  }

  // Shows the user turn optimistically (main process persists it), primes the
  // stream and runs chat:send. Shared by sendMessage and resendMessage.
  async function sendTurn(text, attachmentIds, attachmentsForDisplay) {
    els.messages.appendChild(buildMessageEl({
      role: 'user',
      content: text,
      attachments: attachmentsForDisplay,
      createdAt: Date.now()
    }));
    scrollToBottom(true);
    beginStream();
    try {
      // Deltas/metrics/done arrive via IPC events; the invoke resolves at
      // stream end. finalizeStream is idempotent (guarded by stream.active).
      await window.PinglyIpc.sendChat({
        threadId: currentThread.id,
        text,
        attachmentIds
      });
      await finalizeStream(null);
    } catch (err) {
      await finalizeStream(err.message || 'Stream failed');
    }
  }

  // ---------------- per-message actions ----------------

  // Styled confirm overlay from app.js when available, native confirm otherwise.
  async function confirmAction(title, label) {
    const api = (window.PinglyApp && window.PinglyApp.askConfirm) ||
      (window.PinglyUi && window.PinglyUi.askConfirm);
    if (typeof api === 'function') return api(title, label);
    return window.confirm(`${title}\n\n${label}`);
  }

  async function deleteMessage(messageId) {
    if (!currentThread) return;
    if (stream.active) {
      window.PinglyUi.toast('A reply is still generating — stop it first', 'error');
      return;
    }
    const ok = await confirmAction('Delete message?', 'This deletes the message and everything after it.');
    if (!ok) return;
    try {
      await window.PinglyIpc.deleteMessage(currentThread.id, messageId);
      await reloadCurrent();
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  async function resendMessage(messageId) {
    if (!currentThread) return;
    if (stream.active) {
      window.PinglyUi.toast('A reply is still generating — stop it first', 'error');
      return;
    }
    const msg = (currentThread.messages || []).find((m) => m.id === messageId);
    if (!msg || msg.role !== 'user') return;
    const ok = await confirmAction('Re-send message?', 'This deletes the message and everything after it, then sends it again.');
    if (!ok) return;
    try {
      // Main truncates the thread after this message and re-saves its
      // attachments as fresh pending ones; re-enter the normal send path.
      const res = await window.PinglyIpc.resendMessage(currentThread.id, messageId);
      await sendTurn(res.text, res.attachmentIds || [], res.attachments || []);
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
      // resendMessage can fail after truncating the thread on disk, and the
      // success path needs no reload here: sendTurn always ends in
      // finalizeStream, which reloads from disk on every path.
      await reloadCurrent();
    }
  }

  let pendingSnapshotForDisplay = [];
  // ---------------- pending attachment tray ----------------

  function renderPending() {
    els.pendingTray.textContent = '';
    els.pendingTray.classList.toggle('hidden', pending.length === 0);
    pending.forEach((meta, index) => {
      const chip = document.createElement('span');
      chip.className = 'pending-chip';
      if (meta.kind === 'image' && currentThread) {
        const img = document.createElement('img');
        img.alt = meta.name;
        attDataUrl(currentThread.id, meta).then((url) => { if (url) img.src = url; });
        chip.appendChild(img);
      }
      const name = document.createElement('span');
      name.textContent = `${meta.name} (${window.PinglyUi.formatBytes(meta.size)})`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'att-remove';
      remove.title = 'Remove attachment';
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        pending.splice(index, 1);
        renderPending();
      });
      chip.append(name, remove);
      els.pendingTray.appendChild(chip);
    });
  }

  function clearPending() {
    pending = [];
    pendingSnapshotForDisplay = [];
    renderPending();
  }

  async function addFiles(fileList) {
    if (!currentThread) {
      window.PinglyUi.toast('Create or select a conversation first');
      return;
    }
    if (stream.active) return;
    for (const f of Array.from(fileList)) {
      if (pending.length >= 10) {
        window.PinglyUi.toast('Maximum 10 attachments per message');
        break;
      }
      try {
        if (f.size > 20 * 1024 * 1024) {
          window.PinglyUi.toast(`${f.name || 'file'}: exceeds the 20 MB limit`, 'error');
          continue;
        }
        const buf = await f.arrayBuffer();
        const meta = await window.PinglyIpc.saveAttachment(currentThread.id, {
          name: f.name || 'pasted-image.png',
          mime: f.type || '',
          data: buf
        });
        pending.push(meta);
      } catch (err) {
        window.PinglyUi.toast(err.message, 'error');
      }
    }
    renderPending();
  }

  async function pickViaDialog() {
    if (!currentThread) {
      window.PinglyUi.toast('Create or select a conversation first');
      return;
    }
    try {
      const results = await window.PinglyIpc.pickFiles(currentThread.id);
      for (const r of results) {
        if (r.error) window.PinglyUi.toast(r.error, 'error');
        else pending.push(r);
      }
      renderPending();
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  // ---------------- composer & window-level input ----------------

  function autoGrow() {
    els.input.style.height = 'auto';
    els.input.style.height = `${Math.min(els.input.scrollHeight, 180)}px`;
  }

  let dragDepth = 0;
  function initDnd() {
    // preventDefault everywhere so Electron never navigates to a dropped file.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      els.dropOverlay.classList.remove('hidden');
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) els.dropOverlay.classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      els.dropOverlay.classList.add('hidden');
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) addFiles(files);
    });
  }

  function initPaste() {
    // Clipboard paste: images (incl. Windows Snipping Tool) and text files.
    document.addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) {
        e.preventDefault();
        addFiles(files);
      }
    });
  }
  function initDelegation() {
    els.messages.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('.btn-copy-code');
      if (copyBtn) {
        const contentEl = copyBtn.closest('.msg-content');
        const blocks = contentEl ? mdBlockCache.get(contentEl) : null;
        const btns = contentEl ? Array.from(contentEl.querySelectorAll('.btn-copy-code')) : [];
        const idx = btns.indexOf(copyBtn);
        if (blocks && blocks[idx]) {
          window.PinglyUi.copyText(blocks[idx].code);
          copyBtn.textContent = 'Copied ✓';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
        }
        return;
      }
      const prevBtn = e.target.closest('.btn-preview-code');
      if (prevBtn) {
        const contentEl = prevBtn.closest('.msg-content');
        const blocks = contentEl ? mdBlockCache.get(contentEl) : null;
        const btns = contentEl ? Array.from(contentEl.querySelectorAll('.btn-preview-code')) : [];
        const idx = btns.indexOf(prevBtn);
        if (blocks && blocks[idx]) openPreview(blocks[idx].lang, blocks[idx].code);
        return;
      }
      const link = e.target.closest('a.md-link');
      if (link) {
        e.preventDefault();
        window.PinglyIpc.openExternal(link.href);
      }
    });

    // Right-click a code block: its own menu (Copy / Preview / Download).
    // Runs on the messages container, i.e. before the document-level menu in
    // context-menu.js, which skips already-handled (defaultPrevented) events.
    els.messages.addEventListener('contextmenu', (e) => {
      const block = e.target.closest('.code-block');
      if (!block) return; // other right-clicks fall through to the global menu
      e.preventDefault();
      const contentEl = block.closest('.msg-content');
      const blocks = contentEl ? mdBlockCache.get(contentEl) : null;
      const all = contentEl ? Array.from(contentEl.querySelectorAll('.code-block')) : [];
      const idx = all.indexOf(block);
      const data = (blocks && blocks[idx]) ? blocks[idx] : { lang: '', code: block.textContent || '' };
      window.PinglyContextMenu.show(e.clientX, e.clientY, [
        { label: '⧉  Copy code', onClick: () => window.PinglyUi.copyText(data.code) },
        { label: '⧉  Open preview', onClick: () => openPreview(data.lang, data.code) },
        { label: '⬇  Download…', onClick: () => downloadCode(data.lang, data.code) }
      ]);
    });
  }

  function showLightbox(src) {
    els.lightboxImg.src = src;
    els.lightbox.classList.remove('hidden');
  }

  // ---------------- split-screen preview ----------------
  // Right side of #main: renders a code block live (HTML in a sandboxed
  // iframe with an opaque origin — it can never touch the app), with Copy /
  // Download / Close actions. Opened via the Preview button on a code block
  // or its right-click menu.
  const preview = { open: false, lang: '', code: '' };

  const PREVIEW_EXT = {
    html: 'html', htm: 'html', xhtml: 'html', svg: 'svg', xml: 'xml',
    js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', ts: 'ts', typescript: 'ts',
    jsx: 'jsx', tsx: 'tsx',
    css: 'css', scss: 'css',
    md: 'md', markdown: 'md',
    json: 'json', py: 'py', python: 'py',
    csv: 'csv', yml: 'yml', yaml: 'yml', sh: 'sh', bat: 'bat', ps1: 'ps1',
    txt: 'txt'
  };

  function previewFileName(lang) {
    const ext = PREVIEW_EXT[String(lang || '').toLowerCase()] || 'txt';
    return `pingly-code.${ext}`;
  }

  // Builds the document shown in the preview iframe. HTML is used verbatim;
  // JS/CSS get a minimal shell; everything else falls back to plain <pre>.
  function buildPreviewDoc(lang, code) {
    const l = String(lang || '').toLowerCase();
    // `</script` inside JS code would end the shell's script tag early.
    const safeJs = code.replace(/<\/script/gi, '<\\/script');
    if (l === 'html' || l === 'htm' || l === 'xhtml') return code;
    if (l === 'js' || l === 'javascript' || l === 'mjs' || l === 'cjs' ||
        l === 'ts' || l === 'typescript' || l === 'jsx' || l === 'tsx') {
      return '<!doctype html><html><head><meta charset="utf-8">' +
        '<style>body{font:13px/1.5 Consolas,monospace;background:#0b0713;color:#e9e4f5;' +
        'padding:12px;margin:0;white-space:pre-wrap;word-break:break-word}</style></head><body>' +
        '<script>\n(function(){var out=[];function flush(){document.getElementById("o").textContent=out.join("\\n");}' +
        '["log","info","warn","error"].forEach(function(k){var o=console[k].bind(console);' +
        'console[k]=function(){out.push(Array.prototype.map.call(arguments,function(a){' +
        'try{return typeof a==="object"?JSON.stringify(a):String(a);}catch(e){return String(a);}}).join(" "));flush();o.apply(null,arguments);};});' +
        'window.onerror=function(m,s,ln){out.push("Error: "+m+" (line "+ln+")");flush();};' +
        'try{\n' + safeJs + '\n}catch(e){out.push("Error: "+e.message);flush();}' +
        '})();\n</script><pre id="o"></pre></body></html>';
    }
    if (l === 'css' || l === 'scss') {
      return '<!doctype html><html><head><meta charset="utf-8"><style>\n' + code +
        '\n</style></head><body>' +
        '<div class="preview-sample"><h1>Sample heading</h1><p>Some sample text to show off the styles.</p>' +
        '<button type="button">A button</button><a href="#">A link</a>' +
        '<ul><li>First item</li><li>Second item</li></ul>' +
        '<input type="text" placeholder="Text input"><div class="card">A card</div></div></body></html>';
    }
    if (l === 'svg' || l === 'xml') {
      return '<!doctype html><html><head><meta charset="utf-8">' +
        '<style>body{background:#fff;margin:0;padding:12px}</style></head><body>' + code + '</body></html>';
    }
    // Fallback: plain code view (light-on-dark, escaped by the browser).
    return '<!doctype html><html><head><meta charset="utf-8">' +
      '<style>body{font:13px/1.5 Consolas,monospace;background:#0b0713;color:#e9e4f5;' +
      'padding:12px;margin:0;white-space:pre-wrap;word-break:break-word}</style></head><body>' +
      code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
      '</body></html>';
  }

  function openPreview(lang, code, title) {
    preview.lang = String(lang || '').toLowerCase();
    preview.code = String(code == null ? '' : code);
    els.previewTitle.textContent = title
      ? String(title)
      : (preview.lang ? `Preview · ${preview.lang}` : 'Preview');
    els.previewBody.textContent = '';
    const isMd = preview.lang === 'md' || preview.lang === 'markdown';
    if (isMd) {
      // Markdown renders through the same sanitizer as chat bubbles.
      const div = document.createElement('div');
      div.className = 'preview-md msg-content';
      renderMarkdownInto(div, preview.code);
      els.previewBody.appendChild(div);
    } else {
      const frame = document.createElement('iframe');
      frame.className = 'preview-frame';
      // sandbox WITHOUT allow-same-origin => opaque origin: the previewed
      // content can run scripts but can never reach the app's DOM/storage.
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.srcdoc = buildPreviewDoc(preview.lang, preview.code);
      els.previewBody.appendChild(frame);
    }
    els.previewPane.classList.remove('hidden');
    els.main.classList.add('split');
    preview.open = true;
  }

  function closePreview() {
    if (!preview.open) return;
    preview.open = false;
    els.previewBody.textContent = ''; // tears down any running iframe
    els.previewPane.classList.add('hidden');
    els.main.classList.remove('split');
  }

  async function downloadCode(lang, code) {
    try {
      const res = await window.PinglyIpc.saveFileAs(previewFileName(lang), String(code || ''));
      if (res && res.saved) window.PinglyUi.toast(`Saved to ${res.filePath}`);
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  function downloadCurrentPreview() {
    downloadCode(preview.lang, preview.code);
  }

  // ---------------- public API ----------------

  function openThread(thread) {
    currentThread = thread;
    closePreview();
    clearPending();
    if (!stream.active) setStreamingUI(false);
    renderThread(thread);
    els.input.focus();
  }

  function clearCurrentThread() {
    currentThread = null;
    closePreview();
    clearPending();
    els.messages.textContent = '';
    els.messages.classList.add('hidden');
    els.emptyState.classList.remove('hidden');
    els.chatTitle.textContent = 'No conversation';
    els.chatSubtitle.textContent = '';
  }

  async function reloadCurrent() {
    if (!currentThread) return;
    try {
      const fresh = await window.PinglyIpc.getThread(currentThread.id);
      if (fresh) {
        currentThread = fresh;
        renderThread(fresh);
      } else {
        clearCurrentThread();
      }
    } catch { /* thread may have been deleted */ }
  }

  function isStreaming() { return stream.active; }

  function init(handlers) {
    onThreadChanged = handlers && handlers.onThreadChanged;

    els.messages = document.getElementById('messages');
    els.emptyState = document.getElementById('empty-state');
    els.chatTitle = document.getElementById('chat-title');
    els.chatSubtitle = document.getElementById('chat-subtitle');
    els.input = document.getElementById('input');
    els.composer = document.getElementById('composer');
    els.btnSend = document.getElementById('btn-send');
    els.btnStop = document.getElementById('btn-stop');
    els.btnAttach = document.getElementById('btn-attach');
    els.pendingTray = document.getElementById('pending-tray');
    els.statusText = document.getElementById('status-text');
    els.tokRate = document.getElementById('tok-rate');
    els.ctxFill = document.getElementById('ctx-fill');
    els.ctxNumbers = document.getElementById('ctx-numbers');
    els.ctxWrap = document.getElementById('ctx-wrap');
    els.dropOverlay = document.getElementById('drop-overlay');
    els.lightbox = document.getElementById('lightbox');
    els.lightboxImg = document.getElementById('lightbox-img');
    els.main = document.getElementById('main');
    els.previewPane = document.getElementById('preview-pane');
    els.previewBody = document.getElementById('preview-body');
    els.previewTitle = document.getElementById('preview-title');

    // Preview pane actions.
    const btnPrevCopy = document.getElementById('btn-preview-copy');
    if (btnPrevCopy) btnPrevCopy.addEventListener('click', () => {
      window.PinglyUi.copyText(preview.code);
      btnPrevCopy.textContent = 'Copied ✓';
      setTimeout(() => { btnPrevCopy.textContent = 'Copy'; }, 1400);
    });
    const btnPrevDownload = document.getElementById('btn-preview-download');
    if (btnPrevDownload) btnPrevDownload.addEventListener('click', downloadCurrentPreview);
    const btnPrevClose = document.getElementById('btn-preview-close');
    if (btnPrevClose) btnPrevClose.addEventListener('click', closePreview);

    els.composer.addEventListener('submit', (e) => {
      e.preventDefault();
      sendMessage();
    });
    els.btnStop.addEventListener('click', () => {
      if (stream.threadId) window.PinglyIpc.cancelChat(stream.threadId).catch(() => {});
    });
    els.btnAttach.addEventListener('click', pickViaDialog);
    els.input.addEventListener('input', autoGrow);
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    els.lightbox.addEventListener('click', () => els.lightbox.classList.add('hidden'));

    initDnd();
    initPaste();
    initDelegation();

    // ---- streaming events from the main process ----
    window.PinglyIpc.onDelta((p) => {
      if (!stream.active || !p || p.threadId !== stream.threadId) return;
      if (p.reasoning || p.isReasoning) {
        // Thinking-model reasoning: plain text (no markdown), shown live in
        // the collapsible block, never persisted to the thread.
        stream.reasoning += p.delta || '';
        if (stream.reasoningEl) {
          stream.reasoningEl.classList.remove('hidden');
          stream.reasoningEl.open = true;
        }
        if (stream.reasoningTextEl) stream.reasoningTextEl.textContent = stream.reasoning;
      } else {
        stream.text += p.delta || '';
        // The answer has started — collapse the reasoning block so the reply
        // is what the user sees (they can re-open it from the summary).
        if (stream.reasoningEl && stream.reasoningEl.open) stream.reasoningEl.open = false;
      }
      scheduleLiveRender();
    });
    window.PinglyIpc.onMetrics((p) => {
      if (!stream.active || !p || p.threadId !== stream.threadId) return;
      updateMetrics(p);
    });
    window.PinglyIpc.onDone((p) => {
      if (!p || p.threadId !== stream.threadId) return;
      if (p.metrics) updateMetrics(p.metrics);
      if (p.cancelled) setStatus('Stopped');
      // The pending sendChat() invoke resolves right after; finalizeStream
      // there reloads the thread from disk (single source of truth).
    });
    // Live MCP tool activity (start / done / note) during an agentic turn.
    // Rows accumulate inside the live bubble; the thread reload after
    // finalize replaces them with the persisted tool-result cards.
    window.PinglyIpc.onToolActivity((p) => {
      if (!stream.active || !p || p.threadId !== stream.threadId) return;
      const box = stream.activityEl;
      if (!box) return;
      box.classList.remove('hidden');
      if (p.phase === 'start') {
        const row = document.createElement('div');
        row.className = 'tool-act-row';
        row.textContent = `⏳ ${p.server || '?'}.${p.tool || '?'}${argsPreview(p.args)}…`;
        box.appendChild(row);
        stream.activityInfo.set(p.activityId, `${p.server || '?'}.${p.tool || '?'}`);
        stream.activityRows.set(p.activityId, row);
      } else if (p.phase === 'done') {
        const label = stream.activityInfo.get(p.activityId) || 'tool';
        let row = stream.activityRows.get(p.activityId);
        if (!row) {
          // A done without start (unknown tool, denied call) — append a fresh row.
          row = document.createElement('div');
          row.className = 'tool-act-row';
          box.appendChild(row);
        }
        const mark = document.createElement('span');
        mark.className = p.ok ? 'tool-act-ok' : 'tool-act-err';
        mark.textContent = p.ok
          ? `✓ ${label} · ${p.bytes} chars · ${p.durationMs}ms`
          : `✗ ${label}${p.error ? ` — ${p.error}` : ''}`;
        row.textContent = '';
        row.appendChild(mark);
      } else if (p.phase === 'note') {
        const row = document.createElement('div');
        row.className = 'tool-act-note';
        row.textContent = p.text || '';
        box.appendChild(row);
      }
      scrollToBottom(false);
    });
    // The assistant can open a file in this pane itself, via the built-in
    // pingly.preview_file tool: main reads the file and pushes it here.
    window.PinglyIpc.onPreviewFile((p) => {
      if (!p || !currentThread || p.threadId !== currentThread.id) return;
      openPreview(p.lang, p.code, p.title);
    });
  }

  window.ChatView = { init, openThread, clearCurrentThread, reloadCurrent, isStreaming, showLightbox, closePreview };
})();