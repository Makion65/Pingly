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
    reasoningEl: null,      // <details> block inside the live bubble
    reasoningTextEl: null   // text container inside the reasoning block
  };

  // ---------------- helpers ----------------

  function roleLabel(role) { return role === 'user' ? 'You' : 'Pingly'; }
  function avatarText(role) { return role === 'user' ? '☺' : 'P'; }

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

  function buildMessageEl(msg) {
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
    body.append(role, bubble);
    row.append(avatar, body);
    els.messages.classList.remove('hidden');
    els.emptyState.classList.add('hidden');
    els.messages.appendChild(row);
    stream.liveEl = content;
    stream.reasoningEl = reasoning;
    stream.reasoningTextEl = reasoningText;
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
    stream.reasoningEl = null;
    stream.reasoningTextEl = null;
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
      const link = e.target.closest('a.md-link');
      if (link) {
        e.preventDefault();
        window.PinglyIpc.openExternal(link.href);
      }
    });
  }

  function showLightbox(src) {
    els.lightboxImg.src = src;
    els.lightbox.classList.remove('hidden');
  }

  // ---------------- public API ----------------

  function openThread(thread) {
    currentThread = thread;
    clearPending();
    if (!stream.active) setStreamingUI(false);
    renderThread(thread);
    els.input.focus();
  }

  function clearCurrentThread() {
    currentThread = null;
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
  }

  window.ChatView = { init, openThread, clearCurrentThread, reloadCurrent, isStreaming, showLightbox };
})();