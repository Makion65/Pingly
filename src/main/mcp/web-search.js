'use strict';
// Tavily web search behind the built-in web_search tool (builtin-tools.js).
// Plain HTTPS from the main process — no MCP server involved. The API key
// lives in data/tavily-key.txt (gitignored) and is wired in by ipc.js via
// init(), so this module stays Electron-free like the rest of src/main/mcp/:
// headlessly testable, errors returned instead of thrown, and the key never
// appears in results, logs, or error text.
const fs = require('node:fs');

const API_URL = 'https://api.tavily.com/search';
const TIMEOUT_MS = 20000;      // one round-trip; 20s is generous
const MAX_SNIPPET_CHARS = 600; // per-result snippet cap keeps prompts lean
const MAX_RESULT_CHARS = 4500; // whole-payload cap for the tool result
const ANSWER_CHARS = 800;      // Tavily's direct-answer field cap

let keyFile = null;
let keyCache = { mtimeMs: -1, key: '' };

/** Wire the key file path (called once from ipc.js at startup). */
function init(opts) {
  keyFile = opts && opts.keyFile ? String(opts.keyFile) : null;
  keyCache = { mtimeMs: -1, key: '' };
}

// First line starting with "tvly-" wins; comments and blank lines are fine,
// so the user can keep notes around the key. Cached by file mtime.
function readKey() {
  if (!keyFile) return '';
  let st;
  try { st = fs.statSync(keyFile); } catch { return ''; }
  if (keyCache.mtimeMs === st.mtimeMs) return keyCache.key;
  let key = '';
  try {
    const line = fs.readFileSync(keyFile, 'utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => /^tvly-/i.test(s));
    key = line || '';
  } catch { key = ''; }
  keyCache = { mtimeMs: st.mtimeMs, key };
  return key;
}

/** True when a usable Tavily key is configured. */
function hasKey() {
  return Boolean(readKey());
}

/**
 * Run one Tavily search. Never throws; the key is never included in any
 * return value or error message.
 * @param {string} query
 * @param {{maxResults?: number}} [opts]
 * @returns {Promise<{ok: true, text: string, truncated: boolean} | {ok: false, error: string}>}
 */
async function search(query, opts) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'no query given' };
  const key = readKey();
  if (!key) return { ok: false, error: 'no Tavily API key configured (data/tavily-key.txt)' };
  const maxResults = Math.min(10, Math.max(1, Math.round(Number(opts && opts.maxResults) || 5)));

  let res;
  try {
    res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      // 'basic' depth costs 1 credit per search (free-tier friendly) and
      // still returns the direct answer plus ranked results.
      body: JSON.stringify({ query: q, max_results: maxResults, search_depth: 'basic', include_answer: true }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (err) {
    const msg = String((err && err.message) || err);
    return {
      ok: false,
      error: /timeout/i.test(msg)
        ? `Tavily did not respond within ${Math.round(TIMEOUT_MS / 1000)}s`
        : `could not reach Tavily (${msg})`
    };
  }

  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error body */ }

  if (!res.ok) {
    const detail = data && data.detail;
    const detailStr = typeof detail === 'string' ? detail : (detail && detail.error) || (data && data.error) || '';
    if (res.status === 401) return { ok: false, error: 'Tavily rejected the API key (401) — check data/tavily-key.txt' };
    if (res.status === 432 || res.status === 429) return { ok: false, error: 'Tavily quota or rate limit hit — try again later' };
    return { ok: false, error: `Tavily returned ${res.status}${detailStr ? `: ${String(detailStr).slice(0, 200)}` : ''}` };
  }

  const lines = [];
  const answer = data && typeof data.answer === 'string' ? data.answer.trim() : '';
  if (answer) lines.push(`Answer: ${answer.slice(0, ANSWER_CHARS)}`);
  const results = Array.isArray(data && data.results) ? data.results : [];
  results.slice(0, maxResults).forEach((r, i) => {
    const title = String((r && r.title) || '(untitled)').replace(/\s+/g, ' ').trim().slice(0, 160);
    const url = String((r && r.url) || '');
    const snippet = String((r && r.content) || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS);
    lines.push(`${i + 1}. ${title}\n   ${url}${snippet ? `\n   ${snippet}` : ''}`);
  });
  if (!lines.length) return { ok: false, error: 'Tavily returned no results for that query' };

  let text = `Web search results for: "${q}"\n\n${lines.join('\n')}`;
  let truncated = false;
  if (text.length > MAX_RESULT_CHARS) {
    text = `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated]`;
    truncated = true;
  }
  return { ok: true, text, truncated };
}

module.exports = { init, hasKey, search };