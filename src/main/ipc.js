'use strict';
// The single IPC surface: narrow, validated handlers only. The renderer never
// touches fs/network directly — everything goes through here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, dialog, BrowserWindow, shell, clipboard } = require('electron');
const configStore = require('./config-store');
const threadStore = require('./thread-store');
const attachmentStore = require('./attachment-store');
const { streamChat, listModels } = require('./polystrata-client');
const { StreamMetrics, estimatePromptChars, CHARS_PER_TOKEN } = require('./metrics');
const contextGuard = require('./context-guard');
const dlog = require('./debug-log');
const { runToolTurn, stableJson } = require('./mcp/tool-loop');
const { executeTool } = require('./mcp/tool-executor');
const { probeEngine } = require('./mcp/tool-call-parser');
const builtinTools = require('./mcp/builtin-tools');
const webSearch = require('./mcp/web-search');
const { TAVILY_KEY_FILE } = require('./paths');
const autoTitle = require('./auto-title');

// Tavily key lives in data/ (gitignored); web-search.js stays Electron-free.
webSearch.init({ keyFile: TAVILY_KEY_FILE });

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
  // Tool-aware serialization, chosen by the thread's frozen catalog mode:
  //   'native'   -> OpenAI tool_calls + role:'tool' result messages
  //   'prompted' -> the model's fenced blocks replayed as assistant text,
  //                 results fed back as user messages in the exact shape the
  //                 prompt block promises ("[Tool result: <server>.<tool>]")
  //   null       -> plain chat (no catalog)
  const mode = thread.toolCatalog && thread.toolCatalog.mode === 'native'
    ? 'native'
    : (thread.toolCatalog ? 'prompted' : null);
  // Tool results that exist, for dangling-call protection: an assistant
  // tool_call is only replayed when its result message is present.
  const resultIds = new Set();
  if (mode === 'native') {
    for (const m of thread.messages) {
      if (m.role === 'tool' && typeof m.toolCallId === 'string' && m.toolCallId) resultIds.add(m.toolCallId);
    }
  }
  let lastUserTextKey = null;
  if (thread.systemPrompt) messages.push({ role: 'system', content: thread.systemPrompt });
  for (const m of thread.messages) {
    if (m.role === 'tool') {
      const result = typeof m.result === 'string' ? m.result : '';
      if (mode === 'native') {
        messages.push({ role: 'tool', tool_call_id: m.toolCallId || '', content: result });
      } else {
        messages.push({ role: 'user', content: `[Tool result: ${m.server || '?'}.${m.tool || '?'}]\n${result}` });
        lastUserTextKey = null; // tool results must never be deduped away
      }
      continue;
    }
    if (m.role === 'assistant') {
      lastUserTextKey = null;
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      if (mode === 'native' && calls.length > 0) {
        const toolCalls = calls
          .filter((c) => c && typeof c.id === 'string' && c.id && resultIds.has(c.id))
          .map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.key || `${c.server}.${c.tool}`, arguments: stableJson(c.args || {}) }
          }));
        if (toolCalls.length > 0) {
          messages.push({
            role: 'assistant',
            content: typeof m.content === 'string' && m.content ? m.content : null,
            tool_calls: toolCalls
          });
          continue;
        }
      }
      if (mode === 'prompted' && calls.length > 0) {
        // Replay the exact fenced blocks the model emitted (deterministic
        // key order => byte-identical to what was stored in the transcript).
        const blocks = calls
          .map((c) => '```tool-call\n' + JSON.stringify({ server: c.server, tool: c.tool, args: c.args || {} }) + '\n```')
          .join('\n');
        const content = typeof m.content === 'string' && m.content.trim() ? `${m.content}\n\n${blocks}` : blocks;
        messages.push({ role: 'assistant', content });
        continue;
      }
      messages.push({ role: 'assistant', content: typeof m.content === 'string' ? m.content : '' });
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
function registerIpc({ monitor, processManager, getConfig, mcp, broadcast }) {
  const activeStreams = new Map(); // threadId -> AbortController
  // AI auto-naming pushes renamed titles to open windows via the broadcast fn.
  autoTitle.init({ broadcast });

  // Native tool-calling capability probe, cached per engine config (a probe is
  // a full request; never re-probe on every thread creation). Invalidated
  // automatically when baseUrl/model/apiKey change.
  const nativeProbeCache = { key: '', native: false, detail: '' };
  async function engineSupportsNativeTools(config) {
    const key = `${config.baseUrl}|${config.model}|${config.apiKey}`;
    if (nativeProbeCache.key === key) return nativeProbeCache;
    let probe = { native: false, detail: 'probe failed' };
    try {
      probe = await probeEngine({ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model });
    } catch (err) {
      probe = { native: false, detail: err && err.message ? err.message : String(err) };
    }
    nativeProbeCache.key = key;
    nativeProbeCache.native = Boolean(probe.native);
    nativeProbeCache.detail = probe.detail || '';
    dlog('mcp', `native tool probe (${key}):`, nativeProbeCache.native, '-', nativeProbeCache.detail);
    return nativeProbeCache;
  }

  // Tool catalog snapshot for a NEW thread: null when there are no tools at
  // all (MCP off/unready AND no Tavily key). Mode A ('native') when the
  // engine honours function calling, else mode B ('prompted') with the
  // instruction block baked into the system prompt snapshot (byte-stable for
  // the whole thread — prefix-cache safety). Built-in tools ride along with
  // every tool-enabled thread: preview_file always, web_search whenever a
  // Tavily key exists — independently of MCP health, since it is plain HTTPS
  // from the main process, not a stdio child.
  async function snapshotToolCatalog(config) {
    const mcpReady = Boolean(mcp && config.mcp && config.mcp.enabled === true && mcp.hasReadyTools());
    const web = webSearch.hasKey();
    if (!mcpReady && !web) return null;
    const mcpCatalog = mcpReady ? mcp.buildCatalog() : null;
    const keys = mcpCatalog && mcpCatalog.keys.length ? [...mcpCatalog.keys] : [];
    keys.push(builtinTools.BUILTIN_PREVIEW_KEY);
    if (web) keys.push(builtinTools.BUILTIN_WEB_KEY);
    const probe = await engineSupportsNativeTools(config);
    if (probe.native) {
      return { mode: 'native', keys: keys.sort(), text: '' };
    }
    const parts = [];
    if (mcpCatalog && mcpCatalog.keys.length) parts.push(mcp.buildCatalogText());
    parts.push(builtinTools.builtinCatalogText({ web }));
    return { mode: 'prompted', keys: keys.sort(), text: parts.join('\n') };
  }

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
  handle('threads:create', async (e, p) => {
    const config = getConfig();
    // Tool catalog is frozen at creation: mode + keys + (mode B) instruction
    // text. In prompted mode the instruction block is appended to the system
    // prompt snapshot so every turn sends byte-identical prefixes.
    const toolCatalog = await snapshotToolCatalog(config);
    let systemPrompt = config.systemPrompt; // snapshotted at creation, kept identical across turns
    if (toolCatalog && toolCatalog.mode === 'prompted' && toolCatalog.text) {
      systemPrompt = `${systemPrompt}\n\n${toolCatalog.text}`;
    }
    return threadStore.createThread({
      title: p && typeof p.title === 'string' ? p.title : '',
      systemPrompt,
      toolCatalog
    });
  });
  handle('threads:rename', (e, p) => threadStore.renameThread(p && p.id, p && p.title));
  handle('threads:delete', (e, p) => {
    const id = threadStore.assertThreadId(p && p.id);
    attachmentStore.clearPendingForThread(id);
    attachmentStore.deleteThreadAttachments(id);
    threadStore.deleteThread(id);
    return true;
  });
  handle('threads:search', (e, p) => threadStore.searchThreads(p && p.query));

  // Additively apply the CURRENT tool catalog to an existing thread (one that
  // was created before a new MCP server / built-in tool existed). Additive
  // only: existing keys are never removed or reordered, so replayed history
  // stays valid (stored tool calls keep referencing keys that still exist)
  // and prefix-cache damage is minimized (new schemas append at the end).
  // Cost: the thread's next message processes a slightly changed prompt prefix
  // once — acceptable for older threads, which usually aren't in the server's
  // parked-cache slots anyway.
  handle('threads:upgradeTools', async (e, p) => {
    const id = threadStore.assertThreadId(p && p.id);
    const thread = threadStore.getThread(id);
    if (!thread) throw new Error('Thread not found');
    if (activeStreams.has(id)) throw new Error('A reply is still generating — try again once it finishes');
    const config = getConfig();
    const fresh = await snapshotToolCatalog(config);
    if (!fresh) throw new Error('No tools available right now (MCP is off or no server is connected)');
    const existing = thread.toolCatalog;
    if (!existing) {
      // Plain-chat thread (created with no catalog): adopt the current one
      // wholesale. In prompted mode the instruction text must ride along in
      // the system prompt too, exactly like threads:create does.
      let systemPrompt = thread.systemPrompt || '';
      if (fresh.mode === 'prompted' && fresh.text) systemPrompt = `${systemPrompt}\n\n${fresh.text}`;
      threadStore.applyThreadUpgrade(id, {
        systemPrompt,
        toolCatalog: { mode: fresh.mode, keys: [...fresh.keys], text: fresh.text || '' }
      });
      return { added: [...fresh.keys] };
    }
    const have = new Set(existing.keys);
    const missing = fresh.keys.filter((k) => !have.has(k));
    if (!missing.length) return { added: [] };
    const keys = [...existing.keys, ...missing]; // additive: old order preserved
    let systemPrompt = thread.systemPrompt || '';
    let text = existing.text || '';
    if (existing.mode === 'prompted') {
      // The model must SEE new tools in the prompt: append instruction lines
      // for exactly the missing keys. (Native-mode threads get schemas
      // rebuilt from `keys` on every send, so they need no text.)
      const schemas = mcp.getToolSchemas(missing).concat(builtinTools.builtinToolSchemas(missing));
      const lines = schemas.map((s) => `- ${s.function.name}: ${s.function.description}`);
      if (lines.length) {
        systemPrompt = `${systemPrompt}\n${lines.join('\n')}`;
        text = text ? `${text}\n${lines.join('\n')}` : lines.join('\n');
      }
    }
    threadStore.applyThreadUpgrade(id, {
      systemPrompt,
      toolCatalog: { mode: existing.mode, keys, text }
    });
    return { added: missing };
  });

  // Per-conversation web-search toggle (the 🌐 button): adds or removes the
  // built-in web_search key in the thread's frozen catalog. Adding is the
  // same one-time cache-miss trade-off as threads:upgradeTools. Removing is
  // replay-safe: stored tool-call messages simply reference a key that is no
  // longer in the tools array. Prompted-mode threads keep their instruction
  // lines in the system prompt (append-only history), but execution refuses
  // web calls once the key is gone — clean "off" semantics without history
  // rewrites.
  handle('threads:setWebSearch', async (e, p) => {
    const id = threadStore.assertThreadId(p && p.id);
    const thread = threadStore.getThread(id);
    if (!thread) throw new Error('Thread not found');
    if (activeStreams.has(id)) throw new Error('A reply is still generating — try again once it finishes');
    const enabled = Boolean(p && p.enabled);
    if (enabled && !webSearch.hasKey()) {
      throw new Error('No Tavily API key found — save a line starting with tvly- into data/tavily-key.txt, then try again');
    }
    const existing = thread.toolCatalog;
    const has = Boolean(existing && Array.isArray(existing.keys) &&
      existing.keys.includes(builtinTools.BUILTIN_WEB_KEY));
    if (enabled === has) return { enabled: has, added: [], removed: [] };
    if (enabled && !existing) {
      // Plain-chat thread: adopt the current built-in toolkit wholesale,
      // exactly like the no-catalog branch of threads:upgradeTools.
      const fresh = await snapshotToolCatalog(getConfig());
      if (!fresh) throw new Error('No tools available right now');
      let systemPrompt = thread.systemPrompt || '';
      if (fresh.mode === 'prompted' && fresh.text) systemPrompt = `${systemPrompt}\n\n${fresh.text}`;
      threadStore.applyThreadUpgrade(id, {
        systemPrompt,
        toolCatalog: { mode: fresh.mode, keys: [...fresh.keys], text: fresh.text || '' }
      });
      return { enabled: true, added: [...fresh.keys], removed: [] };
    }
    const keys = existing.keys.slice();
    if (enabled) {
      keys.push(builtinTools.BUILTIN_WEB_KEY); // additive: old order preserved
    } else {
      keys.splice(keys.indexOf(builtinTools.BUILTIN_WEB_KEY), 1);
    }
    let systemPrompt = thread.systemPrompt || '';
    let text = existing.text || '';
    if (enabled && existing.mode === 'prompted') {
      // The model must SEE the tool in prompted mode: append its instruction
      // line(s) for exactly the key being added (upgradeTools pattern).
      const schemas = builtinTools.builtinToolSchemas([builtinTools.BUILTIN_WEB_KEY]);
      const lines = schemas.map((s) => `- ${s.function.name}: ${s.function.description}`);
      if (lines.length) {
        systemPrompt = `${systemPrompt}\n${lines.join('\n')}`;
        text = text ? `${text}\n${lines.join('\n')}` : lines.join('\n');
      }
    }
    threadStore.applyThreadUpgrade(id, {
      systemPrompt,
      toolCatalog: { mode: existing.mode, keys, text }
    });
    return {
      enabled,
      added: enabled ? [builtinTools.BUILTIN_WEB_KEY] : [],
      removed: enabled ? [] : [builtinTools.BUILTIN_WEB_KEY]
    };
  });

  // ---- Context compaction ------------------------------------------------------
  // PolyStrata 400s instead of truncating when prompt + answer headroom exceeds
  // the context window, and Pingly used to persist the user message before that
  // rejection — every retry then failed harder. These helpers keep a thread
  // inside its window BEFORE anything is sent or stored:
  //   - estimate the upcoming request; if over budget, drop the oldest whole
  //     turns (turn boundaries only, so tool calls/results are never orphaned);
  //   - 'summarize' mode replaces the dropped range with an AI-written recap
  //     (chunked map-reduce so the summarizer itself always fits), embedded in
  //     the system prompt; 'trim' mode just drops the range; a failed
  //     summarizer always falls back to trim so the send is never blocked.
  // The note is rebuilt from systemPromptBase on every compaction, so repeated
  // compactions replace each other instead of growing the prompt.

  // Map-reduce summary of messages[0..keepFrom): condensed transcript split
  // into context-window-sized chunks, each merged into the running summary by
  // one small deterministic request (temp 0, thinking off — same side-request
  // pattern as auto-title.js; a failure here is harmless because the caller
  // falls back to trim).
  async function summarizeDroppedRange(thread, config, keepFrom, existingSummary, budget) {
    const chunkBudget = Math.max(2048, budget - 2048); // room for system + summary + output
    const chunks = contextGuard.planSummaryChunks(thread.messages, 0, keepFrom, chunkBudget);
    if (!chunks.length) throw new Error('Nothing to summarize');
    let summary = existingSummary || '';
    for (const chunk of chunks) {
      const userContent = summary
        ? `Existing summary of the earlier conversation:\n${summary}\n\n---\nMerged into one summary, add what happens in this next part of the transcript:\n\n${chunk}`
        : `Summarize this part of the conversation:\n\n${chunk}`;
      const result = await streamChat({
        config: { ...config, temperature: 0, maxTokens: 1024, thinkingMode: 'off' },
        messages: [
          { role: 'system', content: contextGuard.SUMMARIZE_SYSTEM_PROMPT },
          { role: 'user', content: userContent }
        ],
        onDelta: () => {}
      });
      const text = String((result && result.text) || '').trim();
      if (text) summary = text; // the model returns the FULL merged summary
    }
    if (!summary) throw new Error('Summarizer returned no text');
    if (summary.length > contextGuard.MAX_SUMMARY_CHARS) {
      summary = `${summary.slice(0, contextGuard.MAX_SUMMARY_CHARS)}…`;
    }
    return summary;
  }

  // Thread ids currently being compacted. The guard runs BEFORE the stream is
  // registered in activeStreams, so a manual 🧹 press could otherwise race a
  // guard-initiated compaction on the same thread.
  const compactingThreads = new Set();

  // Wire-level char count of what would ACTUALLY be sent for a thread: the
  // serialized outgoing messages (OpenAI envelopes, escaped tool-call args,
  // inlined attachment data URLs) PLUS the native-mode tool schemas the
  // request carries. This is what the server's tokenizer sees; converting to
  // tokens needs a chars/token ratio — the thread's calibrated `tokenRatio`
  // when known, else context-guard's conservative default. `extraMsg` (the
  // not-yet-persisted user turn) is appended for pre-send estimates.
  function outgoingWireChars(t, extraMsg) {
    if (!t || typeof t !== 'object') return 0;
    const thread = extraMsg
      ? { ...t, messages: [...(Array.isArray(t.messages) ? t.messages : []), extraMsg] }
      : t;
    let chars = 0;
    try {
      chars = JSON.stringify(buildOutgoingMessages(thread)).length;
    } catch {
      // Unserializable attachment metadata etc. — fall back to raw stored-text
      // chars rather than reporting a bogus zero (which would look like "fits").
      let n = typeof thread.systemPrompt === 'string' ? thread.systemPrompt.length : 0;
      for (const m of Array.isArray(thread.messages) ? thread.messages : []) {
        n += contextGuard.estimateStoredMessageTokens(m) * CHARS_PER_TOKEN;
      }
      return n;
    }
    const cat = thread.toolCatalog;
    if (cat && cat.mode === 'native') {
      try {
        // Built-in schemas ride every native request; MCP schemas only when a
        // server is ready to provide them (built-in-only threads count too).
        let schemas = builtinTools.builtinToolSchemas(cat.keys);
        if (mcp && typeof mcp.getToolSchemas === 'function' && mcp.hasReadyTools()) {
          schemas = mcp.getToolSchemas(cat.keys).concat(schemas);
        }
        chars += JSON.stringify(schemas).length;
      } catch { /* schema read failed: estimate without them; the squeeze loop and server-truth recovery cover the rest */ }
    }
    return chars;
  }

  // Compact one conversation. opts: { force, budgetTokens }.
  // Returns { dropped, mode, summary, overflow, tokens, budget }.
  async function compactConversation(threadId, mode, opts) {
    if (compactingThreads.has(threadId)) {
      throw new Error('This conversation is already being compacted — try again in a moment');
    }
    compactingThreads.add(threadId);
    try {
      return await compactConversationInner(threadId, mode, opts);
    } finally {
      compactingThreads.delete(threadId);
    }
  }

  async function compactConversationInner(threadId, mode, opts = {}) {
    const config = getConfig();
    const budget = contextGuard.promptBudgetTokens(config);
    // Target the remainder must fit: the default budget; the 🧹 force-bypass
    // shrinks it (the estimator said "fits" but the server kept disagreeing);
    // opts.budgetTokens is an explicit cap used by the server-truth recovery
    // path (never looser than the real budget).
    let target = budget;
    if (opts.force) target = Math.floor(budget * contextGuard.FORCE_COMPACT_FACTOR);
    if (Number(opts.budgetTokens) > 0) target = Math.max(256, Math.min(target, Math.floor(Number(opts.budgetTokens))));

    let dropped = 0;
    let usedMode = mode;
    let gotSummary = false;
    let overflow = false;
    let squeeze = 1;
    for (let attempt = 0; attempt < 6; attempt++) {
      const thread = threadStore.getThread(threadId);
      if (!thread) throw new Error('Thread not found');
      const msgs = Array.isArray(thread.messages) ? thread.messages : [];
      const sysTokens = Math.ceil((typeof thread.systemPrompt === 'string' ? thread.systemPrompt.length : 0) / CHARS_PER_TOKEN);
      // planCompaction works on STORED-text sizes (relative turn weights), but
      // the target is wire-calibrated. Scale the plan budget by the factor the
      // wire estimate shows over the stored estimate, so the first pass drops
      // enough even when the server's tokenizer runs ~25% hot on JSON content.
      const storedEst = contextGuard.estimateStoredTokens(thread);
      const wireEst = contextGuard.wireTokens(outgoingWireChars(thread), thread.tokenRatio);
      const scale = storedEst > 0 ? Math.max(1, wireEst / storedEst) : 1;
      const planBudget = Math.max(0, Math.floor(target * squeeze) - sysTokens) / scale;
      const plan = contextGuard.planCompaction(msgs, planBudget);
      overflow = Boolean(plan && plan.overflow);
      if (!plan || plan.dropped <= 0) break; // everything fits the (scaled) target

      let summary = typeof thread.compactionSummary === 'string' && thread.compactionSummary.trim()
        ? thread.compactionSummary.trim() : null;
      let attemptMode = mode;
      if (mode === 'summarize') {
        try {
          summary = await summarizeDroppedRange(thread, config, plan.keepFrom, summary, budget);
        } catch (err) {
          // Best-effort: a failed summarizer must never block the send — fall
          // back to a plain trim (the user still gets their answer).
          dlog('compact', `thread ${String(threadId).slice(0, 8)} summarize failed, trimming instead: ${err && err.message ? err.message : err}`);
          attemptMode = 'trim';
        }
      }
      const kept = msgs.slice(plan.keepFrom);
      const base = thread.systemPromptBase || contextGuard.stripContextNote(thread.systemPrompt || '');
      const systemPrompt = contextGuard.buildCompactedSystemPrompt(base, {
        dropped: plan.dropped,
        summary: attemptMode === 'summarize' ? summary : null
      });
      threadStore.applyCompaction(threadId, {
        messages: kept,
        systemPrompt,
        systemPromptBase: base,
        compactionSummary: attemptMode === 'summarize' ? summary : null
      });
      dropped += plan.dropped;
      usedMode = attemptMode;
      gotSummary = gotSummary || (attemptMode === 'summarize' && Boolean(summary));
      dlog('compact', `thread ${String(threadId).slice(0, 8)}: dropped ${plan.dropped}/${msgs.length} messages (${attemptMode}${plan.overflow ? ', overflow' : ''}, attempt ${attempt + 1})`);
      if (plan.overflow) break; // newest turn alone is over target: nothing left to gain
      // Wire-verified: if the calibrated estimate STILL exceeds the target
      // (estimator error), squeeze the plan harder and drop more.
      const after = threadStore.getThread(threadId);
      const afterEst = after ? contextGuard.wireTokens(outgoingWireChars(after), after.tokenRatio) : 0;
      if (afterEst <= target) break;
      squeeze *= 0.8;
    }
    const finalThread = threadStore.getThread(threadId);
    const tokens = finalThread ? contextGuard.wireTokens(outgoingWireChars(finalThread), finalThread.tokenRatio) : 0;
    return { dropped, mode: usedMode, summary: gotSummary, overflow, tokens, budget };
  }

  // Refuse-or-compact check used by chat:send, run BEFORE the user message is
  // persisted so a turn that cannot fit never ratchets the conversation
  // further over the limit. Over budget -> compact per Settings -> autoCompact.
  async function ensureContextFits(threadId, thread, incomingMsg, config) {
    const budget = contextGuard.promptBudgetTokens(config);
    // Wire-level, calibrated estimate: serialize what would ACTUALLY be sent
    // (envelopes, escaped tool-call args, inlined attachments, native tool
    // schemas) and apply the thread's learned tokens-per-char ratio. The old
    // stored-chars estimate under-counted JSON-heavy threads by ~25% and let
    // the server 400 requests the guard called "fits".
    const estFor = (t, extra) => contextGuard.wireTokens(outgoingWireChars(t, extra), t.tokenRatio);
    const est = estFor(thread, incomingMsg);
    if (est <= budget) return { dropped: 0 };
    const mode = config.autoCompact === 'trim' || config.autoCompact === 'off' ? config.autoCompact : 'summarize';
    if (mode === 'off') {
      throw new Error(
        `This conversation needs ~${est.toLocaleString()} tokens, but the ${Number(config.contextLimit).toLocaleString()}-token window leaves ~${budget.toLocaleString()} for prompts, and automatic compaction is off in Settings ("When the context window fills"). Use the 🧹 button to compact, delete older messages, or start a new conversation.`
      );
    }
    dlog('compact', `thread ${String(threadId).slice(0, 8)} over budget (~${est.toLocaleString()} > ~${budget.toLocaleString()}); compacting (${mode})`);
    const res = await compactConversation(threadId, mode);
    const updated = threadStore.getThread(threadId);
    const after = estFor(updated, incomingMsg);
    if (after > budget) {
      throw new Error(
        `Even after compacting, this turn needs ~${after.toLocaleString()} tokens — the newest messages alone exceed the ${Number(config.contextLimit).toLocaleString()}-token window. Delete or re-send a smaller message, or raise the context window in Settings.`
      );
    }
    return res;
  }

  // Server-truth recovery: PolyStrata's overflow 400 reports the request's
  // REAL prompt size ("the prompt (130703 tokens) leaves 361 of the
  // 131072-token context…"). When a request still slips past the pre-send
  // guard (chars/token variance on JSON-heavy threads), this learns the
  // server's true tokens-per-char ratio for the thread, persists it, compacts
  // until the calibrated estimate fits the budget, and returns a friendly,
  // actionable Error for the renderer. Returns null when `err` is not an
  // overflow rejection — the caller rethrows the original then.
  async function recoverFromContextOverflow(threadId, err) {
    const parsed = contextGuard.parseContextOverflow(err && err.message);
    if (!parsed || !(parsed.actualTokens > 0)) return null;
    const thread = threadStore.getThread(threadId);
    if (!thread) return null;
    const config = getConfig();
    const budget = contextGuard.promptBudgetTokens(config);
    // The stored thread already includes the failed user turn (persisted
    // before the request), so its wire chars are the rejected request's size.
    const wireChars = outgoingWireChars(thread);
    const ratio = contextGuard.calibrateTokenRatio(parsed.actualTokens, wireChars);
    dlog('compact', `thread ${String(threadId).slice(0, 8)}: server overflow — ${parsed.actualTokens} real tokens vs ${wireChars} wire chars (ratio ${ratio ? ratio.toFixed(4) : 'n/a'}); compacting to fit`);
    // Persist the learned ratio FIRST: every later estimate — this compaction's
    // own verification, the pre-send guard, the 🧹 button — becomes
    // server-accurate for this thread's content mix.
    if (ratio) threadStore.applyCompaction(threadId, { messages: thread.messages, tokenRatio: ratio });
    let res = null;
    try {
      res = await compactConversation(threadId, 'trim', { budgetTokens: budget });
    } catch (cErr) {
      dlog('compact', `thread ${String(threadId).slice(0, 8)}: recovery compaction failed: ${cErr && cErr.message ? cErr.message : cErr}`);
    }
    const n = res && Number(res.dropped) > 0 ? Number(res.dropped) : 0;
    const limit = parsed.windowTokens || Number(config.contextLimit) || 0;
    const head = `PolyStrata counted this request at ${parsed.actualTokens.toLocaleString()} tokens — over the ${limit.toLocaleString()}-token context window.`;
    if (n > 0) {
      return new Error(
        `${head} Pingly removed ${n} older message${n === 1 ? '' : 's'} and calibrated its estimate to the server's counter. ` +
        'Re-send your last message (the ↻ button on it) — it will fit now.'
      );
    }
    return new Error(
      `${head} Compaction found nothing older to drop — the newest messages alone exceed the window. ` +
      'Shorten your message, delete older turns (🗑 on each), or raise the context window in Settings.'
    );
  }

  // Manual compaction (🧹 button). Explicit user intent: defaults to
  // 'summarize' even when the automatic guard is set to 'trim'. p.force is the
  // bypass for when the estimator says "fits" but the server keeps 400ing.
  handle('threads:compact', async (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.id);
    const thread = threadStore.getThread(threadId);
    if (!thread) throw new Error('Thread not found');
    if (activeStreams.has(threadId)) throw new Error('A reply is still generating — try again once it finishes');
    const config = getConfig();
    const requested = p && p.mode;
    const mode = requested === 'trim' || requested === 'summarize'
      ? requested
      : (config.autoCompact === 'trim' ? 'trim' : 'summarize');
    return compactConversation(threadId, mode, { force: Boolean(p && p.force) });
  });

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
    // A new turn supersedes any pending/in-flight auto-title job for this thread.
    autoTitle.cancel(threadId);

    const metas = attachmentStore.takePending(threadId, ids);
    if (metas.length !== ids.length) throw new Error('Some attachments are no longer available — please re-attach them');

    const userMsg = {
      id: crypto.randomUUID(),
      role: 'user',
      content: text,
      attachments: metas,
      createdAt: Date.now()
    };
    const config = getConfig();

    // Context guard: check BEFORE persisting the user message, so a turn that
    // cannot fit never ratchets the conversation further over the limit (the
    // old failure mode: the server 400s, the message stays stored, and every
    // retry is bigger than the last). Over budget -> compact per Settings ->
    // autoCompact ('summarize' | 'trim' | 'off').
    await ensureContextFits(threadId, thread, userMsg, config);

    const stored = threadStore.appendMessage(threadId, userMsg); // returns the updated thread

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

    // ---- Tool turn (thread has a frozen MCP catalog and servers are live) ----
    // The agentic loop owns persistence + streaming for this turn; the plain
    // path below only runs for threads without a catalog (or when every MCP
    // server went away, so chat never blocks on MCP health).
    // A built-in-only catalog (web_search / preview_file, no MCP servers)
    // still needs the tool loop — those tools run in-process, so MCP health
    // is irrelevant to them.
    const catBuiltinOnly = Boolean(
      stored.toolCatalog && Array.isArray(stored.toolCatalog.keys) && stored.toolCatalog.keys.length &&
      stored.toolCatalog.keys.every((k) => builtinTools.isBuiltinKey(k))
    );
    if (stored.toolCatalog && mcp && (mcp.hasReadyTools() || catBuiltinOnly)) {
      const catalog = stored.toolCatalog;
      const tools = catalog.mode === 'native'
        ? (mcp.hasReadyTools() ? mcp.getToolSchemas(catalog.keys) : []).concat(builtinTools.builtinToolSchemas(catalog.keys))
        : undefined;
      let partial = '';
      let lastMetricsPush = 0;
      try {
        const result = await runToolTurn({
          threadId,
          threadStore,
          manager: mcp,
          config,
          mode: catalog.mode,
          tools,
          signal: controller.signal,
          // Recognize built-in tool calls (native keys AND prompted server/tool
          // blocks) so they never fall through to the "unknown tool" path.
          builtinResolver: (key, server, tool) => {
            // Web first: isBuiltinKey/isBuiltinCall now cover BOTH built-ins,
            // so the specific tool must be identified before the generic
            // preview fallback would swallow it.
            const isWeb = key === builtinTools.BUILTIN_WEB_KEY ||
              (String(server || '').toLowerCase() === builtinTools.BUILTIN_SERVER_NAME &&
                tool === builtinTools.BUILTIN_WEB_TOOL);
            if (isWeb) {
              return { server: builtinTools.BUILTIN_SERVER_NAME, tool: builtinTools.BUILTIN_WEB_TOOL };
            }
            if (builtinTools.isBuiltinKey(key) || builtinTools.isBuiltinCall(server, tool)) {
              return { server: builtinTools.BUILTIN_SERVER_NAME, tool: builtinTools.BUILTIN_PREVIEW_TOOL };
            }
            return null;
          },
          builtins: {
            // preview_file: main reads the file, then pushes it to THIS thread's
            // window; the renderer opens it in the split-screen preview pane.
            execute: async (call) => {
              const start = Date.now();
              if (call.tool === builtinTools.BUILTIN_WEB_TOOL) {
                // Enforce the per-thread 🌐 toggle at execution time: a
                // prompted-mode thread keeps its instruction lines after
                // "off", so a stale call must be refused here, not served.
                const t = threadStore.getThread(threadId);
                const catKeys = t && t.toolCatalog && Array.isArray(t.toolCatalog.keys) ? t.toolCatalog.keys : [];
                if (!catKeys.includes(builtinTools.BUILTIN_WEB_KEY)) {
                  return {
                    ok: false,
                    result: '[Tool error] Web search is turned off for this conversation — the user can re-enable it with the 🌐 button.',
                    truncated: false, durationMs: 0, error: 'web search off'
                  };
                }
                const query = call.args && typeof call.args.query === 'string' ? call.args.query : '';
                const maxResults = call.args && call.args.max_results != null ? Number(call.args.max_results) : undefined;
                const res = await webSearch.search(query, { maxResults });
                if (!res.ok) {
                  return {
                    ok: false,
                    result: `[Tool error] Web search failed: ${res.error}`,
                    truncated: false, durationMs: Date.now() - start, error: res.error
                  };
                }
                return {
                  ok: true, result: res.text, truncated: Boolean(res.truncated),
                  durationMs: Date.now() - start, error: null
                };
              }
              if (call.tool !== builtinTools.BUILTIN_PREVIEW_TOOL) {
                return { ok: false, result: `[Tool error] Unknown built-in tool "${call.server}.${call.tool}".`, truncated: false, durationMs: 0, error: 'unknown builtin' };
              }
              const requested = call.args && typeof call.args.path === 'string' ? call.args.path : '';
              const res = builtinTools.readPreviewFile(requested);
              if (!res.ok) {
                return {
                  ok: false,
                  result: `[Tool error] Could not open "${requested || '(no path)'}": ${res.error}.`,
                  truncated: false, durationMs: Date.now() - start, error: res.error
                };
              }
              send('preview:openFile', { lang: res.lang, code: res.code, title: res.title, path: requested });
              return {
                ok: true,
                result: `Opened ${res.title} in the preview pane (rendered as ${res.lang}, ${res.bytes} bytes). ` +
                  'The user can see it now — do not paste the file contents into chat.',
                truncated: false, durationMs: Date.now() - start, error: null
              };
            }
          },
          onDelta: (delta, isReasoning) => {
            if (isReasoning) {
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
          },
          send,
          buildMessages: () => buildOutgoingMessages(threadStore.getThread(threadId)),
          maxIterations: 8
        });
        metrics.setUsage(result.usage);
        const finalThread = threadStore.getThread(threadId);
        const lastMsg = finalThread && finalThread.messages.length
          ? finalThread.messages[finalThread.messages.length - 1]
          : null;
        const snap = metrics.snapshot();
        send('chat:done', {
          messageId: lastMsg && lastMsg.role === 'assistant' ? lastMsg.id : null,
          text: result.text,
          usage: result.usage || null,
          metrics: snap,
          cancelled: false
        });
        autoTitle.schedule(threadId);
        return { text: result.text, usage: result.usage || null, metrics: snap, cancelled: false };
      } catch (err) {
        const aborted = Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err && err.message))));
        if (aborted) {
          // runToolTurn already persisted the partial text (cancellation safety).
          const snap = metrics.snapshot();
          send('chat:done', { messageId: null, text: partial, usage: null, metrics: snap, cancelled: true });
          return { text: partial, usage: null, metrics: snap, cancelled: true };
        }
        // Server said the prompt exceeds the window: learn its real counter,
        // compact for real, and hand the user an actionable error instead of a
        // raw 400 (the retry ratchet must never resume).
        const recovery = await recoverFromContextOverflow(threadId, err);
        if (recovery) throw recovery;
        throw err;
      } finally {
        activeStreams.delete(threadId);
      }
    }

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
      autoTitle.schedule(threadId);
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
      // Server said the prompt exceeds the window: learn its real counter,
      // compact for real, and hand the user an actionable error instead of a
      // raw 400 (the retry ratchet must never resume).
      const recovery = await recoverFromContextOverflow(threadId, err);
      if (recovery) throw recovery;
      throw err; // renderer surfaces the error via the rejected invoke
    } finally {
      activeStreams.delete(threadId);
    }
  });

  handle('chat:cancel', (e, p) => {
    const threadId = threadStore.assertThreadId(p && p.threadId);
    autoTitle.cancel(threadId); // a stopped turn should not trigger titling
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
  // ---- MCP ----------------------------------------------------------------
  // Server list + live status for Settings. State changes are also pushed to
  // the renderer via 'mcp:state' broadcasts (main.js wires manager onChange).
  handle('mcp:list', () => (mcp ? mcp.listStatus() : []));
  // Save the MCP config (validated + normalized by config-store), then
  // reconcile live connections so only changed/added/removed servers churn.
  handle('mcp:save', async (e, p) => {
    const payload = p && p.mcp && typeof p.mcp === 'object' ? p.mcp : p;
    if (!payload || typeof payload !== 'object') throw new Error('Invalid mcp payload');
    const saved = configStore.setConfig({ mcp: payload });
    if (mcp) await mcp.syncWithConfig();
    return { mcp: saved.mcp, status: mcp ? mcp.listStatus() : [] };
  });
  // Settings "Test" button: run one tool through the production executor
  // (same timeout/size caps the agentic loop uses).
  handle('mcp:test-tool', async (e, p) => {
    if (!mcp) throw new Error('MCP is not available');
    const serverId = p && typeof p.serverId === 'string' ? p.serverId : '';
    const toolName = p && typeof p.toolName === 'string' ? p.toolName : '';
    if (!serverId || !toolName) throw new Error('serverId and toolName are required');
    const args = p && p.args && typeof p.args === 'object' ? p.args : {};
    return executeTool({ manager: mcp, serverId, toolName, args, timeoutMs: 30000, maxChars: 4000 });
  });
  // Whether the current engine honours native function calling (Settings info
  // line; also decides mode A vs mode B for new threads).
  handle('mcp:probe', async () => engineSupportsNativeTools(getConfig()));
  // Drive roots for the Settings "Filesystem server" preset (Windows: probe
  // A:–Z: and keep the ones that exist; other platforms: just "/").
  handle('mcp:listDrives', () => {
    const drives = [];
    if (process.platform === 'win32') {
      for (let code = 65; code <= 90; code++) {
        const root = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(root)) drives.push(root);
        } catch { /* probe failures are not fatal */ }
      }
    } else {
      drives.push('/');
    }
    return drives;
  });

  handle('app:openExternal', (e, p) => {
    if (typeof p.url === 'string' && /^https?:\/\//i.test(p.url)) {
      shell.openExternal(p.url);
      return true;
    }
    return false;
  });

  // ---- Clipboard (right-click context menu) --------------------------------
  // The sandboxed renderer cannot read/write the OS clipboard directly, so
  // the custom right-click menu round-trips text through here.
  handle('clipboard:readText', () => {
    try { return clipboard.readText(); } catch { return ''; }
  });
  handle('clipboard:writeText', (e, p) => {
    const text = typeof (p && p.text) === 'string' ? p.text : '';
    if (!text) return false;
    clipboard.writeText(text.slice(0, 1000000));
    return true;
  });

  // ---- Preview pane download --------------------------------------------------
  // "Save as…" for a code block: native save dialog + utf8 write in main.
  handle('files:saveAs', async (e, p) => {
    const text = typeof (p && p.text) === 'string' ? p.text : '';
    if (!text) throw new Error('Nothing to save');
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showSaveDialog(win, {
      title: 'Save file',
      defaultPath: String((p && p.name) || 'download.txt').slice(0, 120)
    });
    if (res.canceled || !res.filePath) return { saved: false };
    fs.writeFileSync(res.filePath, text, 'utf8');
    return { saved: true, filePath: res.filePath };
  });
}

module.exports = { registerIpc, buildOutgoingMessages, guessMime };