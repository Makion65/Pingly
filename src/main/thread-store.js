'use strict';
// Per-thread conversation persistence.
//   data/index.json           -> lightweight list of {id,title,createdAt,updatedAt}
//   data/threads/<id>.json    -> full thread: system-prompt snapshot + append-only messages
// All writes are atomic. Message history is never rewritten or reformatted once
// stored (prefix-cache safety per guidelines) — the single sanctioned exception
// is context compaction (applyCompaction below), driven by the pre-send
// context guard or the explicit 🧹 button, never silently.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { THREADS_DIR, INDEX_FILE } = require('./paths');
const { readJson, writeJsonAtomic } = require('./atomic-json');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertThreadId(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('Invalid thread id');
  return id;
}

function threadFile(id) {
  return path.join(THREADS_DIR, `${assertThreadId(id)}.json`);
}

function readIndex() {
  const idx = readJson(INDEX_FILE, { version: 1, threads: [] });
  if (!Array.isArray(idx.threads)) idx.threads = [];
  return idx;
}

function writeIndex(idx) {
  writeJsonAtomic(INDEX_FILE, idx);
}

function getThread(id) {
  assertThreadId(id);
  return readJson(threadFile(id), null);
}

function listThreads() {
  const idx = readIndex();
  return [...idx.threads].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function deriveTitle(text) {
  const firstLine = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || 'New conversation';
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
}

function createThread({ title, systemPrompt, toolCatalog }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const thread = {
    id,
    title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'New conversation',
    // System prompt is snapshotted at creation and kept byte-for-byte identical
    // across every turn so PolyStrata's prefix cache stays warm.
    systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : '',
    // Tool catalog snapshot, fixed at creation: the tool instructions/schemas
    // sent to the model stay byte-stable across the whole thread (prefix-cache
    // safety). null = plain chat, no MCP tools.
    toolCatalog: toolCatalog && typeof toolCatalog === 'object'
      ? {
          mode: toolCatalog.mode === 'native' ? 'native' : 'prompted',
          keys: Array.isArray(toolCatalog.keys) ? [...toolCatalog.keys] : [],
          text: typeof toolCatalog.text === 'string' ? toolCatalog.text : ''
        }
      : null,
    createdAt: now,
    updatedAt: now,
    messages: []
  };
  writeJsonAtomic(threadFile(id), thread);
  const idx = readIndex();
  idx.threads = idx.threads.filter((t) => t.id !== id);
  idx.threads.push({ id, title: thread.title, createdAt: now, updatedAt: now });
  writeIndex(idx);
  return thread;
}

function persistThread(thread) {
  writeJsonAtomic(threadFile(thread.id), thread);
  const idx = readIndex();
  idx.threads = idx.threads.filter((t) => t.id !== thread.id);
  idx.threads.push({ id: thread.id, title: thread.title, createdAt: thread.createdAt, updatedAt: thread.updatedAt });
  writeIndex(idx);
}

function renameThread(id, title) {
  assertThreadId(id);
  if (typeof title !== 'string' || !title.trim()) throw new Error('Title must be a non-empty string');
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  thread.title = title.trim().slice(0, 120);
  // Manual renames are permanent: the AI auto-namer (src/main/auto-title.js)
  // never touches a locked title again.
  thread.titleLocked = true;
  thread.updatedAt = Date.now();
  persistThread(thread);
  return thread;
}

// AI-generated title update. Refuses to touch a manually-locked title, and
// deliberately leaves `updatedAt` alone so an auto-rename never reshuffles
// the sidebar's sort order while the conversation is still open.
function setAutoTitle(id, title) {
  assertThreadId(id);
  if (typeof title !== 'string' || !title.trim()) return null;
  const thread = getThread(id);
  if (!thread || thread.titleLocked) return null;
  const next = title.trim().slice(0, 120);
  if (next === thread.title) return thread;
  thread.title = next;
  persistThread(thread);
  return thread;
}

// Apply an in-place upgrade to a thread's snapshot fields (additive tool
// catalog upgrades, see ipc.js threads:upgradeTools). Messages are never
// touched, and `updatedAt` is deliberately left alone so an upgrade never
// reshuffles the sidebar's sort order (same reasoning as setAutoTitle).
function applyThreadUpgrade(id, patch) {
  assertThreadId(id);
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  if (patch && typeof patch.systemPrompt === 'string') thread.systemPrompt = patch.systemPrompt;
  if (patch && patch.toolCatalog) thread.toolCatalog = patch.toolCatalog;
  persistThread(thread);
  return thread;
}

// Context compaction (ipc.js compactConversation): the ONE sanctioned rewrite
// of stored history — triggered only by the pre-send context guard or the
// explicit 🧹 action, never on a timer. The oldest whole turns are replaced
// by a note (optionally with an AI summary) in the system prompt; the kept
// tail is untouched, so replayed tool calls stay valid. `updatedAt` is left
// alone here — in the automatic flow the very next appendMessage re-stamps
// it, and a manual compaction shouldn't reshuffle the sidebar either.
function applyCompaction(id, patch) {
  assertThreadId(id);
  if (!patch || !Array.isArray(patch.messages)) throw new Error('Invalid compaction patch');
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  thread.messages = patch.messages;
  if (typeof patch.systemPrompt === 'string') thread.systemPrompt = patch.systemPrompt;
  if (typeof patch.systemPromptBase === 'string') thread.systemPromptBase = patch.systemPromptBase;
  // Only touch the summary when the caller explicitly carries one — a
  // calibration-only patch (tokenRatio) must not wipe an existing summary.
  if (patch.compactionSummary !== undefined) {
    thread.compactionSummary = typeof patch.compactionSummary === 'string' && patch.compactionSummary.trim()
      ? patch.compactionSummary.trim()
      : null;
  }
  // Per-thread tokens-per-char ratio learned from the server's own true
  // prompt counts (context-guard.parseContextOverflow / ipc.js recovery).
  // null = no calibration yet; estimators fall back to the default ratio.
  if (patch.tokenRatio !== undefined) {
    thread.tokenRatio = Number(patch.tokenRatio) > 0 ? Number(patch.tokenRatio) : null;
  }
  persistThread(thread);
  return thread;
}

function deleteThread(id) {
  assertThreadId(id);
  const file = threadFile(id);
  fs.rmSync(file, { force: true });
  const idx = readIndex();
  idx.threads = idx.threads.filter((t) => t.id !== id);
  writeIndex(idx);
}

function appendMessage(id, message) {
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  thread.messages.push(message);
  thread.updatedAt = Date.now();
  // Lifetime user-turn counter for auto-title checkpoints (auto-title.js).
  // Compaction deletes messages, and a survivor-count schedule would rewind
  // (turn 3 fires again after a mid-conversation compact) and over-polish
  // titles. applyCompaction never touches this field; legacy threads are
  // seeded from the surviving count on their first counted turn;
  // truncateAfterMessage does not roll it back (a rhythm counter, not an
  // accounting one).
  if (message && message.role === 'user') {
    const surviving = thread.messages.filter((m) => m.role === 'user').length; // includes the one just pushed
    const seeded = Number.isInteger(thread.userTurns) && thread.userTurns > 0 ? thread.userTurns : surviving - 1;
    thread.userTurns = seeded + 1;
  }
  // Auto-title from the first user message (rule-based, local; never a side API
  // request that would evict parked conversation cache slots).
  if (thread.messages.filter((m) => m.role === 'user').length === 1 && thread.title === 'New conversation') {
    thread.title = deriveTitle(message.content || (message.attachments && message.attachments.length ? 'Attachment' : ''));
  }
  persistThread(thread);
  return thread;
}

function updateMessage(id, messageId, patch) {
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  const msg = thread.messages.find((m) => m.id === messageId);
  if (!msg) throw new Error('Message not found');
  Object.assign(msg, patch);
  thread.updatedAt = Date.now();
  persistThread(thread);
  return thread;
}

// Delete a message AND everything after it. History must stay a valid prefix
// (append-only invariant); the derived title is intentionally left alone.
function truncateAfterMessage(id, messageId) {
  const thread = getThread(id);
  if (!thread) throw new Error('Thread not found');
  const idx = thread.messages.findIndex((m) => m.id === messageId);
  if (idx === -1) throw new Error('Message not found');
  thread.messages = thread.messages.slice(0, idx);
  thread.updatedAt = Date.now();
  persistThread(thread);
  return idx;
}

function searchThreads(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return listThreads().slice(0, 50).map((t) => ({ ...t, snippet: '' }));
  const results = [];
  for (const meta of listThreads()) {
    if (meta.title && meta.title.toLowerCase().includes(q)) {
      results.push({ ...meta, snippet: '' });
      continue;
    }
    const thread = getThread(meta.id);
    if (!thread) continue;
    for (const m of thread.messages) {
      const content = typeof m.content === 'string' ? m.content : '';
      const at = content.toLowerCase().indexOf(q);
      if (at >= 0) {
        const start = Math.max(0, at - 30);
        results.push({ ...meta, snippet: `${start > 0 ? '...' : ''}${content.slice(start, at + q.length + 60)}${at + q.length + 60 < content.length ? '...' : ''}` });
        break;
      }
    }
    if (results.length >= 50) break;
  }
  return results;
}

module.exports = {
  assertThreadId, threadFile, getThread, listThreads, createThread,
  renameThread, setAutoTitle, applyThreadUpgrade, applyCompaction, deleteThread, appendMessage, updateMessage, truncateAfterMessage, searchThreads, deriveTitle
};