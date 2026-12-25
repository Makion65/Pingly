'use strict';
// Pre-send context guard + compaction planner (pure, headless-testable).
//
// Why this exists: PolyStrata rejects (HTTP 400) rather than truncates when a
// request's prompt + answer headroom exceeds the context window, and Pingly
// used to surface that as a raw error AFTER the user message was already
// persisted — so every retry added tokens and failed harder (the "ratchet").
// This module holds the estimation and planning pieces; the orchestration
// (summarizer LLM calls, persistence) lives in ipc.js (compactConversation /
// ensureContextFits).
//
// Compaction is the ONE sanctioned rewrite of stored history (see
// thread-store.applyCompaction): the oldest whole turns are replaced by a
// note in the system prompt, optionally carrying an AI-written summary of
// what was removed. Turn boundaries are sacred: a kept range always starts at
// a user message, so native tool_calls/tool results are never orphaned.

const { CHARS_PER_TOKEN, IMAGE_TOKEN_ALLOWANCE } = require('./metrics');

// Fixed slack on top of the answer reserve: the ~4-chars/token estimate can
// run a few percent light on unusual text, and images are only approximated.
const SAFETY_MARGIN_TOKENS = 512;
// Servers that don't get an explicit max_tokens still need SOME answer room;
// PolyStrata's own overflow error cites a 1024-token minimum.
const MIN_ANSWER_RESERVE = 1024;
// Tokens per wire character used until a thread has been calibrated. Measured
// against a real server: prose-heavy requests tokenize at ~4+ chars/token,
// but JSON/tool-argument-heavy ones (escaped tool-call args, markdown, code)
// measure ~3.3 (0.30 tok/char). 0.28 slightly OVER-estimates prose (compacts
// a turn early — safe) and still under-counts JSON-heavy threads by ~7%;
// thread.tokenRatio — learned from the server's own overflow 400s, see
// ipc.js recoverFromContextOverflow — closes that gap per thread.
const DEFAULT_WIRE_TOKENS_PER_CHAR = 0.28;
// 🧹 force-bypass target: when the estimator says "fits" but the server keeps
// disagreeing, a forced compaction aims at this fraction of the budget so the
// oldest turns go with extra headroom.
const FORCE_COMPACT_FACTOR = 0.75;
// Per-message cap when condensing a transcript for the summarizer, so one
// enormous message can't blow the summarization request's own context.
const MAX_TRANSCRIPT_MSG_CHARS = 24000;
// Hard cap on the cumulative summary stored in the thread.
const MAX_SUMMARY_CHARS = 8000;

// Markers around the compaction note embedded in a thread's system prompt.
// Both must stay in sync with stripContextNote()/buildContextNote().
const CONTEXT_NOTE_OPEN = '[Pingly context note: ';
const CONTEXT_NOTE_CLOSE = 'Pingly end of context note]';

const SUMMARIZE_SYSTEM_PROMPT =
  'You compress parts of a chat conversation into a dense summary that an AI ' +
  'assistant will use to continue the conversation. Preserve: decisions made, ' +
  'facts, names, numbers, file paths, user preferences, and unfinished tasks. ' +
  'Drop: greetings, small talk, repetition, and formatting. When given an ' +
  'existing summary plus a new part of the transcript, reply with ONE merged ' +
  'summary covering both. Reply with the summary text only — no preamble, ' +
  'no labels, no markdown headers.';

function textLen(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let n = 0;
    for (const part of content) {
      if (part && part.type === 'text' && typeof part.text === 'string') n += part.text.length;
    }
    return n;
  }
  return 0;
}

// Token size of one STORED message (not the outgoing serialization): text +
// tool result + tool-call args + attachments. Deliberately slightly generous
// — over-estimating compacts a turn early; under-estimating hits the 400.
function estimateStoredMessageTokens(m) {
  if (!m || typeof m !== 'object') return 0;
  let tokens = Math.ceil(textLen(m.content) / CHARS_PER_TOKEN);
  if (typeof m.result === 'string') tokens += Math.ceil(m.result.length / CHARS_PER_TOKEN);
  if (Array.isArray(m.toolCalls)) {
    for (const c of m.toolCalls) {
      if (!c || typeof c !== 'object') continue;
      let argLen = 0;
      try { argLen = JSON.stringify(c.args || {}).length; } catch { argLen = 0; }
      tokens += Math.ceil((String(c.key || '').length + argLen) / CHARS_PER_TOKEN);
    }
  }
  if (Array.isArray(m.attachments)) {
    for (const att of m.attachments) {
      if (!att || typeof att !== 'object') continue;
      if (att.kind === 'image') {
        if (att.includeInContext !== false) tokens += IMAGE_TOKEN_ALLOWANCE;
      } else {
        // Text attachments are inlined up to the 100k-char cap; size is bytes.
        const chars = Math.min(Number(att.size) || 0, 100000);
        tokens += Math.ceil(chars / CHARS_PER_TOKEN);
      }
    }
  }
  return tokens;
}

// Total estimated prompt size of a stored thread (system prompt included).
function estimateStoredTokens(thread) {
  if (!thread || typeof thread !== 'object') return 0;
  let n = Math.ceil((typeof thread.systemPrompt === 'string' ? thread.systemPrompt.length : 0) / CHARS_PER_TOKEN);
  const msgs = Array.isArray(thread.messages) ? thread.messages : [];
  for (const m of msgs) n += estimateStoredMessageTokens(m);
  return n;
}

// How many tokens must stay free for the model's answer.
function answerReserveTokens(config) {
  const mt = config && Number.isFinite(config.maxTokens) ? config.maxTokens : 0;
  return mt > 0 ? mt : MIN_ANSWER_RESERVE;
}

// The prompt-size ceiling a request may occupy: window minus answer room
// minus estimation slack. Floored at 1024 so tiny windows stay usable.
function promptBudgetTokens(config) {
  const limit = config && Number.isFinite(config.contextLimit) && config.contextLimit > 0
    ? config.contextLimit : 65536;
  return Math.max(1024, limit - answerReserveTokens(config) - SAFETY_MARGIN_TOKENS);
}
/**
 * Plan which stored messages to drop so the remainder fits `budgetTokens`
 * (the budget available for MESSAGES — the caller subtracts the system
 * prompt's own tokens first). Returns { keepFrom, dropped, overflow }:
 *  - keepFrom: index of the first KEPT message. Always the start of a turn
 *    (a user message) so tool calls/results are never orphaned; 0 = keep all.
 *  - dropped: number of messages at the head being removed (=== keepFrom).
 *  - overflow: true when even the newest single turn exceeds the budget —
 *    the caller must then refuse the send with an explanation.
 * Keeps the MAXIMUM fitting suffix: the oldest user-message boundary whose
 * suffix still fits the budget.
 */
function planCompaction(messages, budgetTokens) {
  const msgs = Array.isArray(messages) ? messages : [];
  if (msgs.length === 0) return { keepFrom: 0, dropped: 0, overflow: false };
  const sizes = msgs.map(estimateStoredMessageTokens);
  let total = 0;
  for (const s of sizes) total += s;
  const budget = Math.max(0, Number(budgetTokens) || 0);
  if (total <= budget) return { keepFrom: 0, dropped: 0, overflow: false };
  // suffix[i] = tokens of messages[i..end].
  const suffix = new Array(msgs.length + 1).fill(0);
  for (let i = msgs.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + sizes[i];
  // Oldest-first scan: the first user-message boundary that fits keeps the
  // most history possible. (Newest-first would drop more than necessary.)
  let keepFrom = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role !== 'user') continue;
    if (suffix[i] <= budget) { keepFrom = i; break; }
  }
  if (keepFrom === -1) {
    // Not even the newest turn fits: keep the newest turn anyway, flag it.
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') { keepFrom = i; break; }
    }
    if (keepFrom === -1) keepFrom = Math.max(0, msgs.length - 1);
    return { keepFrom, dropped: keepFrom, overflow: true };
  }
  return { keepFrom, dropped: keepFrom, overflow: false };
}

// One condensed transcript line for the summarizer. Tool results are reduced
// to a stub — the summarizer only needs to know what happened, not re-read it.
function transcriptLine(m) {
  if (!m || typeof m !== 'object') return '';
  if (m.role === 'tool') {
    const result = typeof m.result === 'string' ? m.result : '';
    const stub = result.length > 400 ? `${result.slice(0, 400)}…[truncated]` : result;
    return `[Tool result ${m.server || '?'}.${m.tool || '?'}: ${stub}]`;
  }
  const who = m.role === 'user' ? 'User' : 'Assistant';
  let body = typeof m.content === 'string' ? m.content : '';
  if (body.length > MAX_TRANSCRIPT_MSG_CHARS) {
    body = `${body.slice(0, MAX_TRANSCRIPT_MSG_CHARS)}…[truncated]`;
  }
  return `${who}: ${body}`;
}

/**
 * Split messages[from..to) into chunks whose condensed transcripts each fit
 * `chunkTokenBudget`, so every summarization request stays inside the context
 * window even when the dropped range is enormous (the dropped part of an
 * overflowing thread can easily exceed the window by itself). A single
 * message larger than the budget becomes its own (hard-truncated) chunk.
 */
function planSummaryChunks(messages, from, to, chunkTokenBudget) {
  const msgs = Array.isArray(messages) ? messages : [];
  const start = Math.max(0, Math.floor(Number(from) || 0));
  const end = Math.min(msgs.length, Math.floor(Number(to) || 0));
  const budget = Math.max(256, Number(chunkTokenBudget) || 256);
  const chunks = [];
  let cur = [];
  let curTok = 0;
  for (let i = start; i < end; i++) {
    const line = transcriptLine(msgs[i]);
    if (!line.trim()) continue;
    const tok = Math.ceil(Math.min(line.length, MAX_TRANSCRIPT_MSG_CHARS) / CHARS_PER_TOKEN);
    if (cur.length > 0 && curTok + tok > budget) {
      chunks.push(cur.join('\n'));
      cur = [];
      curTok = 0;
    }
    cur.push(line);
    curTok += tok;
  }
  if (cur.length > 0) chunks.push(cur.join('\n'));
  return chunks;
}

// The note embedded in the system prompt after a compaction. With a summary
// it carries the recap; without one it just tells the model the head of the
// conversation is gone. Rebuilt (never appended) on every compaction, so
// repeated compactions can't grow the prompt unboundedly.
function buildContextNote({ dropped, summary }) {
  const n = Number(dropped) || 0;
  const plural = n === 1 ? 'message' : 'messages';
  const s = summary && String(summary).trim() ? String(summary).trim() : '';
  if (s) {
    return `${CONTEXT_NOTE_OPEN}${n} earlier ${plural} from this conversation were replaced by the summary below to fit the model's context window. The messages after the summary are unchanged and are the live conversation.\n\n${s}\n\n${CONTEXT_NOTE_CLOSE}`;
  }
  return `${CONTEXT_NOTE_OPEN}${n} earlier ${plural} from this conversation were removed to fit the model's context window. The earlier conversation is no longer available to you; the messages below are unchanged.\n\n${CONTEXT_NOTE_CLOSE}`;
}

function buildCompactedSystemPrompt(basePrompt, { dropped, summary }) {
  const base = typeof basePrompt === 'string' ? basePrompt : '';
  return `${base}\n\n${buildContextNote({ dropped, summary })}`;
}

// Remove a previously-embedded context note. Compactions re-derive the prompt
// from the stored systemPromptBase; this is the fallback for threads whose
// base was never captured. Anything the prompt gained AFTER the note (e.g.
// tool lines appended by the 🧰 upgrade) is preserved.
function stripContextNote(systemPrompt) {
  const sp = typeof systemPrompt === 'string' ? systemPrompt : '';
  const start = sp.indexOf(CONTEXT_NOTE_OPEN);
  if (start === -1) return sp;
  const end = sp.indexOf(CONTEXT_NOTE_CLOSE, start);
  const after = end === -1 ? '' : sp.slice(end + CONTEXT_NOTE_CLOSE.length);
  return `${sp.slice(0, start)}${after}`.trimEnd();
}

// ---- Wire-level estimation ------------------------------------------------
// The stored-text estimator above measures raw content, but what the server
// actually tokenizes is the SERIALIZED request: OpenAI envelopes, escaped
// tool-call arguments, inlined attachment data — plus the full JSON schemas
// of native-mode tools. Measuring the JSON.stringify'd wire chars lands
// within a few percent; the remaining chars/token variance is corrected per
// thread by `tokenRatio` (server tokens / wire chars), which ipc.js learns
// from the server's own overflow-400 responses.

// Estimated prompt tokens for a wire char count (serialized messages +
// tool schemas). Uses the thread's calibrated ratio when it has one.
function wireTokens(wireChars, tokenRatio) {
  const chars = Math.max(0, Number(wireChars) || 0);
  if (chars === 0) return 0;
  const ratio = Number(tokenRatio) > 0 ? Number(tokenRatio) : DEFAULT_WIRE_TOKENS_PER_CHAR;
  return Math.ceil(chars * ratio);
}

// Per-thread calibration: the tokens-per-char ratio implied by the server's
// true prompt count for a request whose wire size was `wireChars` characters.
// Returns null when either input is unusable (caller keeps the default).
function calibrateTokenRatio(actualTokens, wireChars) {
  const actual = Number(actualTokens);
  const chars = Number(wireChars);
  if (!(actual > 0) || !(chars > 0)) return null;
  return actual / chars;
}

// Parse PolyStrata's context-overflow rejection, which reports the request's
// REAL prompt size: "request exceeds the context window. the prompt (130703
// tokens) leaves 361 of the 131072-token context, fewer than the 1024 an
// answer needs". Returns { actualTokens, windowTokens } (either null when
// that part is missing/different-shaped) or null when this isn't an overflow
// rejection — ipc.js uses the numbers to calibrate and compact for real.
function parseContextOverflow(message) {
  const s = String(message || '');
  if (!/exceeds the context window/i.test(s)) return null;
  const prompt = /prompt \(([\d,]+) tokens\)/i.exec(s);
  if (!prompt) return null; // without the true count there is nothing to calibrate
  const window = /of the ([\d,]+)-token context/i.exec(s);
  return {
    actualTokens: Number(prompt[1].replace(/,/g, '')),
    windowTokens: window ? Number(window[1].replace(/,/g, '')) : null
  };
}

module.exports = {
  SAFETY_MARGIN_TOKENS, MIN_ANSWER_RESERVE, MAX_TRANSCRIPT_MSG_CHARS, MAX_SUMMARY_CHARS,
  DEFAULT_WIRE_TOKENS_PER_CHAR, FORCE_COMPACT_FACTOR,
  CONTEXT_NOTE_OPEN, CONTEXT_NOTE_CLOSE, SUMMARIZE_SYSTEM_PROMPT,
  estimateStoredMessageTokens, estimateStoredTokens, answerReserveTokens, promptBudgetTokens,
  wireTokens, calibrateTokenRatio, parseContextOverflow,
  planCompaction, planSummaryChunks, transcriptLine,
  buildContextNote, buildCompactedSystemPrompt, stripContextNote
};