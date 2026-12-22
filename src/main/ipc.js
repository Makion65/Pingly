'use strict';
// The single IPC surface: narrow, validated handlers only. The renderer never
// touches fs/network directly — everything goes through here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, dialog, BrowserWindow, shell } = require('electron');
const configStore = require('./config-store');
const threadStore = require('./thread-store');
const attachmentStore = require('./attachment-store');
const { streamChat, listModels } = require('./polystrata-client');
const { StreamMetrics, estimatePromptChars } = require('./metrics');
const dlog = require('./debug-log');

const MAX_TEXT_CHARS = 100000;
const MAX_INLINE_TEXT_CHARS = 100000; // per text attachment inlined into the prompt
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MIME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/i;

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  txt: 'text/plain', md: 'text/markdown', json: 'application/json',
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  ts: 'text/plain', py: 'text/plain', html: 'text/html', css: 'text/css',
  csv: 'text/plain', log: 'text/plain'
};

function guessMime(name) {
  return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase().slice(1)] || '';
}

// Build the outgoing OpenAI-style `messages` array for a thread.
// - System prompt is the byte-for-byte thread snapshot (prefix-cache safety).
// - History is append-only; stored messages are never reformatted.
// - Included image attachments become deterministic data-URL parts.
// - Text attachments are inlined as fenced blocks (truncated at the cap).
// - Consecutive identical plain-text user turns are deduped in the OUTGOING
//   copy only: resending after a blank/failed turn leaves two identical user
//   messages in storage, and duplicate consecutive turns are a known
//   degeneration trigger for Gemma-family models (repetition loops).
//   The prefix before the duplicate is unchanged, so the cache stays warm.
function buildOutgoingMessages(thread) {
  const messages = [];
  let lastUserTextKey = null;
  if (thread.systemPrompt) messages.push({ role: 'system', content: thread.systemPrompt });
  for (const m of thread.messages) {
    if (m.role === 'assistant') {
      messages.push({ role: 'assistant', content: typeof m.content === 'string' ? m.content : '' });
      lastUserTextKey = null;
      continue;
    }
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    const baseText = typeof m.content === 'string' ? m.content : '';
    if (atts.length === 0) {
      const key = baseText.trim();
      if (key && key === lastUserTextKey) continue; // drop the resend duplicate
      lastUserTextKey = key || null;
      messages.push({ role: 'user', content: baseText });
      continue;
    }
    lastUserTextKey = null; // attachment-bearing turns carry image parts; not comparable
    let text = baseText;
    const imageParts = [];
    for (const att of atts) {
      if (att.kind === 'image') {
        if (!att.includeInContext) continue; // user toggled older images off
        // Cached encode: re-reading and re-base64-ing every included image
        // on every turn blocked the main process on image-heavy threads.
        const url = attachmentStore.attachmentDataUrlCached(thread.id, att);
        if (!url) {
          text += `\n\n[Attachment unavailable: ${att.name}]`;
        } else {
          imageParts.push({ type: 'image_url', image_url: { url } });
        }
        continue;
      }
      const buf = attachmentStore.readAttachment(thread.id, att.relPath);
      if (!buf) {
        text += `\n\n[Attachment unavailable: ${att.name}]`;
        continue;
      }
      let content = buf.toString('utf8');
      if (content.length > MAX_INLINE_TEXT_CHARS) {
        content = `${content.slice(0, MAX_INLINE_TEXT_CHARS)}\n...[truncated]`;
      }
      const lang = path.extname(att.name).slice(1).toLowerCase();
      text += `\n\n[Attached file: ${att.name}]\n\`\`\`${lang}\n${content}\n\`\`\``;
    }
    if (imageParts.length > 0) {
      messages.push({ role: 'user', content: [{ type: 'text', text }, ...imageParts] });
    } else {
      messages.push({ role: 'user', content: text });
    }
  }
  return messages;
}
function registerIpc({ monitor, processManager, getConfig }) {
  const activeStreams = new Map(); // threadId -> AbortController

  const wrap = (fn) => async (event, payload) => {
    try {
      return { ok: true, value: await fn(event, payload) };
    } catch (err) {
      console.error('[ipc] handler failed:', err);
      dlog('ipc', 'handler failed:', err);
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  const handle = (channel, fn) => ipcMain.handle(channel, wrap(fn));

  // ---- Config -------------------------------------------------------------
  handle('config:get', () => getConfig());
  handle('config:set', (e, patch) => configStore.setConfig(patch));

  // ---- Threads ------------------------------------------------------------
  handle('threads:list', () => threadStore.listThreads());
  handle('threads:get', (e, p) => threadStore.getThread(p && p.id));
  handle('threads:create', (e, p) => threadStore.createThread({
    title: p && typeof p.title === 'string' ? p.title : '',
    systemPrompt: getConfig().systemPrompt // snapshotted at creation, kept identical across turns
  }));
  handle('threads:rename', (e, p) => threadStore.renameThread(p && p.id, p && p.title));
  handle('threads:delete', (e, p) => {
    const id = threadStore.assertThreadId(p && p.id);
    attachmentStore.clearPendingForThread(id);
    attachmentStore.deleteThreadAttachments(id);
    threadStore.deleteThread(id);
    return true;
  });
  handle('threads:search', (e, p) => threadStore.searchThreads(p && p.query));

  // ---- Messages (per-turn delete / re-send) ----------------------------------
  // Delete drops the message AND everything after it: history must stay a
  // valid prefix (append-only invariant), and a dangling assistant reply
  // without its user turn would poison the next request.
  handle('messages:delete', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    if (activeStreams.has(threadId)) throw new Error('A reply is still generating — stop it first');
    // Collect the attachments of everything being truncated BEFORE removing
    // it, then unlink the files: thread deletes clean up, per-message
    // deletes used to leave their files on disk forever.
    const thread = threadStore.getThread(threadId);
    const idx = thread ? thread.messages.findIndex((m) => m.id === (p && p.messageId)) : -1;
    const doomed = [];
    if (idx !== -1) {
      for (const m of thread.messages.slice(idx)) {
        for (const att of Array.isArray(m.attachments) ? m.attachments : []) {
          if (att && typeof att.relPath === 'string') doomed.push(att.relPath);
        }
      }
    }
    threadStore.truncateAfterMessage(threadId, p && p.messageId);
    for (const relPath of doomed) {
      try { fs.rmSync(attachmentStore.resolveAttachmentPath(threadId, relPath), { force: true }); } catch { /* already gone */ }
    }
    return true;
  });

  // Re-send a user message: drop it (and everything after it), re-save its
  // attachments as fresh pending ones (the original files are still on disk),
  // then hand the text + new ids back so the renderer sends it as a normal
  // turn through chat:send (which re-appends the user message and streams).
  handle('messages:resend', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    if (activeStreams.has(threadId)) throw new Error('A reply is still generating — stop it first');
    const thread = threadStore.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    const idx = thread.messages.findIndex((m) => m.id === (p && p.messageId));
    if (idx === -1) throw new Error('Message not found');
    const msg = thread.messages[idx];
    if (msg.role !== 'user') throw new Error('Only your own messages can be re-sent');
    threadStore.truncateAfterMessage(threadId, msg.id);
    const metas = [];
    for (const att of Array.isArray(msg.attachments) ? msg.attachments : []) {
      try {
        const buf = attachmentStore.readAttachment(threadId, att.relPath);
        if (buf) metas.push(attachmentStore.saveAttachment(threadId, { name: att.name, mime: att.mime, data: buf }));
      } catch { /* pruned by retention or unreadable — re-send the text without it */ }
    }
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      attachmentIds: metas.map((m) => m.id),
      attachments: metas
    };
  });

  // ---- Attachments ----------------------------------------------------------
  handle('attachments:save', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    if (!threadStore.getThread(threadId)) throw new Error('Thread not found');
    const isBuf = p.data instanceof ArrayBuffer;
    const isView = ArrayBuffer.isView(p.data);
    if (!isBuf && !isView) throw new Error('Attachment data must be binary');
    if (p.data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('Attachment exceeds the 20 MB limit');
    if (typeof p.name !== 'string' || p.name.length === 0 || p.name.length > 200) throw new Error('Invalid attachment name');
    const mime = typeof p.mime === 'string' && MIME_RE.test(p.mime) ? p.mime : '';
    return attachmentStore.saveAttachment(threadId, { name: p.name, mime, data: Buffer.from(p.data) });
  });

  handle('attachments:getDataUrl', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    const buf = attachmentStore.readAttachment(threadId, p && p.relPath);
    if (!buf) return null; // pruned by retention policy
    const mime = typeof p.mime === 'string' && MIME_RE.test(p.mime) ? p.mime : 'application/octet-stream';
    return attachmentStore.attachmentDataUrl(mime, buf);
  });

  handle('attachments:setInclude', (e, p) => {
    const thread = threadStore.getThread(p && p.threadId);
    if (!thread) throw new Error('Thread not found');
    const msg = thread.messages.find((m) => m.id === (p && p.messageId));
    if (!msg) throw new Error('Message not found');
    const att = (msg.attachments || []).find((a) => a.id === (p && p.attachmentId));
    if (!att) throw new Error('Attachment not found');
    att.includeInContext = Boolean(p.include);
    threadStore.updateMessage(p.threadId, p.messageId, { attachments: msg.attachments });
    return att;
  });

  // Native file picker for the `+` button (the main process owns dialog + fs).
  handle('dialog:pick', async (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showOpenDialog(win, {
      title: 'Attach files',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
        { name: 'Text & code', extensions: ['txt', 'md', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'html', 'py', 'rb', 'go', 'rs', 'c', 'h', 'cpp', 'cs', 'java', 'sh', 'bat', 'ps1', 'yml', 'yaml', 'toml', 'xml', 'sql', 'log', 'ini', 'cfg'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    if (res.canceled) return [];
    const saved = [];
    for (const filePath of res.filePaths.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) continue;
        if (st.size > MAX_ATTACHMENT_BYTES) {
          saved.push({ error: `${path.basename(filePath)}: exceeds the 20 MB limit` });
          continue;
        }
        const data = fs.readFileSync(filePath);
        saved.push(attachmentStore.saveAttachment(threadId, {
          name: path.basename(filePath),
          mime: guessMime(filePath),
          data
        }));
      } catch (err) {
        saved.push({ error: `${path.basename(filePath)}: ${err.message}` });
      }
    }
    return saved;
  });

  handle('dialog:pickLauncher', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showOpenDialog(win, {
      title: 'Select the PolyStrata launcher script',
      properties: ['openFile'],
      filters: [
        { name: 'Batch / command script', extensions: ['bat', 'cmd'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    return res.canceled ? null : (res.filePaths[0] || null);
  });
  // ---- Chat streaming -------------------------------------------------------
  handle('chat:send', async (event, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    const text = typeof p.text === 'string' ? p.text : '';
    if (text.length > MAX_TEXT_CHARS) throw new Error(`Message too long (max ${MAX_TEXT_CHARS} chars)`);
    const ids = Array.isArray(p.attachmentIds) ? p.attachmentIds.slice(0, MAX_ATTACHMENTS_PER_MESSAGE) : [];
    if (!text.trim() && ids.length === 0) throw new Error('Nothing to send');
    const thread = threadStore.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    if (activeStreams.has(threadId)) throw new Error('A response is already streaming in this conversation');

    const metas = attachmentStore.takePending(threadId, ids);
    if (metas.length !== ids.length) throw new Error('Some attachments are no longer available — please re-attach them');

    const userMsg = {
      id: crypto.randomUUID(),
      role: 'user',
      content: text,
      attachments: metas,
      createdAt: Date.now()
    };
    const stored = threadStore.appendMessage(threadId, userMsg); // returns the updated thread

    const config = getConfig();
    const messages = buildOutgoingMessages(stored);
    const promptChars = estimatePromptChars(messages);
    const imageCount = messages.reduce((n, m) =>
      n + (Array.isArray(m.content) ? m.content.filter((x) => x.type === 'image_url').length : 0), 0);

    const metrics = new StreamMetrics({ contextLimit: config.contextLimit, promptChars, imageCount });
    const controller = new AbortController();
    activeStreams.set(threadId, controller);
    const send = (channel, payload) => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, { threadId, ...payload });
    };

    let partial = '';
    let lastMetricsPush = 0;
    try {
      const result = await streamChat({
        config,
        messages,
        signal: controller.signal,
        onDelta: (delta, isReasoning) => {
          if (isReasoning) {
            // Thinking tokens: streamed to the renderer as a flagged delta so
            // it can show them in a collapsible "thinking" block, but never
            // stored. They start/advance the decode timer so tok/sec and the
            // token count stay honest for thinking models.
            metrics.onReasoningDelta(delta);
            send('chat:delta', { delta, reasoning: true });
          } else {
            partial += delta;
            metrics.onDelta(delta);
            send('chat:delta', { delta });
          }
          const now = Date.now();
          if (now - lastMetricsPush > 200) {
            lastMetricsPush = now;
            send('chat:metrics', metrics.snapshot());
          }
        }
      });
      metrics.setUsage(result.usage);
      if (!result.text || !result.text.trim()) {
        // The server finished without emitting any visible content — often a
        // degenerate generation (e.g. a repetition loop of whitespace/EOS
        // tokens at an inflated tok/sec). Don't store an empty assistant turn
        // (empty turns are themselves a Gemma degeneration trigger); surface
        // it as a visible error instead.
        throw new Error(
          'The server returned no content for this turn — the model likely ' +
          'degenerated into a repetition loop. Try sending again, or check the ' +
          "server's repetition penalty / chat template."
        );
      }
      const assistantMsg = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: result.text,
        createdAt: Date.now(),
        finishReason: result.finishReason || null
      };
      threadStore.appendMessage(threadId, assistantMsg);
      const snap = metrics.snapshot();
      send('chat:done', { messageId: assistantMsg.id, text: result.text, usage: result.usage || null, metrics: snap, cancelled: false });
      return { text: result.text, usage: result.usage || null, metrics: snap, cancelled: false };
    } catch (err) {
      const aborted = Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err && err.message))));
      if (partial.trim()) {
        // Persist whatever already streamed (guidelines: cancellation safety).
        const assistantMsg = {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: partial,
          createdAt: Date.now(),
          finishReason: aborted ? 'stopped' : 'error'
        };
        try { threadStore.appendMessage(threadId, assistantMsg); } catch (saveErr) { console.error('[ipc] partial save failed', saveErr); }
      }
      if (aborted) {
        const snap = metrics.snapshot();
        send('chat:done', { messageId: null, text: partial, usage: null, metrics: snap, cancelled: true });
        return { text: partial, usage: null, metrics: snap, cancelled: true };
      }
      throw err; // renderer surfaces the error via the rejected invoke
    } finally {
      activeStreams.delete(threadId);
    }
  });

  handle('chat:cancel', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    const ctrl = activeStreams.get(threadId);
    if (ctrl) {
      ctrl.abort();
      return true;
    }
    return false;
  });

  // ---- Server status & launcher ---------------------------------------------
  handle('server:status', () => {
    dlog('ipc', 'server:status invoked');
    const st = monitor.getState();
    dlog('ipc', 'server:status -> ' + JSON.stringify(st));
    return st;
  });
  handle('server:start', () => processManager.start());
  handle('server:stop', () => processManager.stop());
  // One-click model switch: stop the managed server, launch the profile's
  // launcher, persist the active profile (process-manager owns the rules).
  handle('models:switch', (e, p) => processManager.switchTo(p && p.profileId));
  // Probe an arbitrary baseUrl (the Settings form value, which may be
  // unsaved) and return the model ids it serves — feeds the model dropdown.
  handle('server:listModels', async (e, p) => {
    let baseUrl = p && typeof p.baseUrl === 'string' ? p.baseUrl.trim() : '';
    if (!baseUrl) baseUrl = getConfig().baseUrl;
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      throw new Error('baseUrl must be a valid http(s) URL');
    }
    // Prefer the key from the request payload (the Settings form value, which
    // may be newer than the saved config) so "Connect" works before Save.
    const payloadKey = p && typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
    return listModels(baseUrl, payloadKey || getConfig().apiKey);
  });
  handle('app:openExternal', (e, p) => {
    if (typeof p.url === 'string' && /^https?:\/\//i.test(p.url)) {
      shell.openExternal(p.url);
      return true;
    }
    return false;
  });
}

module.exports = { registerIpc, buildOutgoingMessages, guessMime };