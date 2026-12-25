'use strict';
// AI conversation titles ("auto-naming").
//
// Design (agreed 2026-12-24):
//  - The first user message already gets an instant, rule-based local title
//    (thread-store.deriveTitle). This module POLISHES the title with a tiny
//    LLM request at conversation checkpoints: after turn 3, then every 5
//    turns (8, 13, 18, ...).
//  - Never touches the active stream: it is scheduled only after chat:done
//    and fires once the thread has been idle for DEBOUNCE_MS. Any new turn
//    (chat:send / chat:cancel) cancels the pending or in-flight job.
//  - Manual renames lock the thread (thread.titleLocked) — auto-naming never
//    overrides a user-chosen title.
//  - Best-effort by construction: every failure path is silent (debug log
//    only); the current title always survives.
//  - Cache note: the title request is a separate, minimal conversation
//    (system + condensed transcript, max_tokens=32, temp 0). On servers that
//    park conversations in KV cache this may evict the open thread's slot;
//    that is the accepted trade-off, and Settings -> autoTitle can disable it.
const { getConfig } = require('./config-store');
const threadStore = require('./thread-store');
const { streamChat } = require('./polystrata-client');
const dlog = require('./debug-log');

const DEBOUNCE_MS = 8000;        // idle time after a turn before titling
const FIRST_CHECKPOINT = 3;      // first AI polish after the 3rd user turn
const CHECKPOINT_STEP = 5;       // then at 8, 13, 18, ...
const TRANSCRIPT_MESSAGES = 6;   // recent turns condensed into the prompt
const TRANSCRIPT_MSG_CHARS = 400;
const MAX_TITLE_CHARS = 60;

const TITLE_SYSTEM_PROMPT =
  'You write short titles for chat conversations. Reply with ONLY the title ' +
  'itself: 2 to 5 words, no quotes, no trailing punctuation, no explanation.';

let broadcastFn = null;
const timers = new Map();   // threadId -> setTimeout handle
const inflight = new Map(); // threadId -> AbortController

function init({ broadcast } = {}) {
  broadcastFn = typeof broadcast === 'function' ? broadcast : null;
}

// Checkpoints: turn 3, then every CHECKPOINT_STEP turns after that.
function isCheckpoint(userTurns) {
  if (!Number.isInteger(userTurns) || userTurns < FIRST_CHECKPOINT) return false;
  return userTurns === FIRST_CHECKPOINT || (userTurns - FIRST_CHECKPOINT) % CHECKPOINT_STEP === 0;
}

// Model output is untrusted text: take the first non-empty line, strip common
// wrappers (quotes, labels, markdown, trailing punctuation) and cap the length.
function cleanTitle(raw) {
  const firstLine = String(raw || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  let s = firstLine
    .replace(/^[\s"'`#*\-–—:]+/, '')
    .replace(/[\s"'`#*.\u2026]+$/, '')
    .replace(/^(?:title|conversation title|chat title|name)\s*[:\-–]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > MAX_TITLE_CHARS) s = `${s.slice(0, MAX_TITLE_CHARS - 3).trimEnd()}...`;
  return s;
}

// Condense the conversation for the title prompt: the most recent user and
// assistant text only (tool rows and reasoning are noise for naming), each
// truncated hard so the request stays tiny.
function buildTranscript(thread) {
  const msgs = (thread.messages || []).filter(
    (m) => (m.role === 'user' || m.role === 'assistant') &&
           typeof m.content === 'string' && m.content.trim()
  );
  return msgs.slice(-TRANSCRIPT_MESSAGES).map((m) =>
    `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim().replace(/\s+/g, ' ').slice(0, TRANSCRIPT_MSG_CHARS)}`
  ).join('\n');
}

function cancel(threadId) {
  const timer = timers.get(threadId);
  if (timer) { clearTimeout(timer); timers.delete(threadId); }
  const controller = inflight.get(threadId);
  if (controller) {
    inflight.delete(threadId);
    try { controller.abort(); } catch { /* already settled */ }
  }
}

// Schedule an auto-title check DEBOUNCE_MS from now (replaces any pending one).
function schedule(threadId) {
  cancel(threadId);
  const timer = setTimeout(() => {
    timers.delete(threadId);
    run(threadId);
  }, DEBOUNCE_MS);
  timers.set(threadId, timer);
}

async function run(threadId) {
  let controller = null;
  try {
    const config = getConfig();
    if (config.autoTitle === false) return;
    const thread = threadStore.getThread(threadId);
    if (!thread || thread.titleLocked) return;
    const userTurns = (thread.messages || []).filter((m) => m.role === 'user').length;
    if (!isCheckpoint(userTurns)) return;
    const transcript = buildTranscript(thread);
    if (!transcript) return;

    controller = new AbortController();
    inflight.set(threadId, controller);
    const result = await streamChat({
      config: { ...config, temperature: 0, maxTokens: 32, thinkingMode: 'off' },
      messages: [
        { role: 'system', content: TITLE_SYSTEM_PROMPT },
        { role: 'user', content: `Write a short title for the conversation below.\n\n${transcript}` }
      ],
      signal: controller.signal,
      onDelta: () => {} // the resolved text is all we need; no streaming UI here
    });
    inflight.delete(threadId);

    const title = cleanTitle(result && result.text);
    if (!title || title === thread.title) return;
    const updated = threadStore.setAutoTitle(threadId, title);
    if (!updated) return;
    dlog('auto-title', `thread ${threadId.slice(0, 8)} -> "${title}"`);
    if (broadcastFn) broadcastFn('threads:updated', { id: updated.id, title: updated.title });
  } catch (err) {
    // Best-effort: a failed title never disturbs the chat or the UI.
    if (controller) inflight.delete(threadId);
    dlog('auto-title', `thread ${String(threadId).slice(0, 8)} skipped: ${err && err.message ? err.message : err}`);
  }
}

module.exports = { init, schedule, cancel, isCheckpoint, cleanTitle };