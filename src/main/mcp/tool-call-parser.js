'use strict';
// Mode-B tool-call detection: parse ```tool-call fenced blocks out of a model
// reply, plus a native-capability probe for the current engine. Pure module —
// no Electron imports, usable from the headless test harness.
const { streamChat } = require('../polystrata-client');

const BLOCK_OPEN = '```tool-call';

function snippet(s, n = 120) {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

/**
 * Parse every ```tool-call block in `text` (closed OR unclosed-at-EOF).
 * Resolves with { calls: [{server, tool, args, raw}], errors: [string] } —
 * malformed blocks are surfaced as errors, never thrown, so one bad block can
 * still leave the good ones actionable.
 */
function parseToolCallBlocks(text) {
  const calls = [];
  const errors = [];
  const src = String(text || '');
  let pos = 0;
  while (true) {
    const open = src.indexOf(BLOCK_OPEN, pos);
    if (open === -1) break;
    const lineEnd = src.indexOf('\n', open);
    if (lineEnd === -1) { pos = open + BLOCK_OPEN.length; continue; } // no content yet
    const bodyStart = lineEnd + 1;
    const close = src.indexOf('```', bodyStart);
    const body = close === -1 ? src.slice(bodyStart) : src.slice(bodyStart, close);
    pos = close === -1 ? src.length : close + 3;
    const trimmed = body.trim();
    if (!trimmed) { errors.push('empty tool-call block'); continue; }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch (err) {
      errors.push(`malformed JSON in tool-call block: ${err.message} — "${snippet(trimmed)}"`);
      continue;
    }
    if (!obj || typeof obj !== 'object') { errors.push(`tool-call block is not an object — "${snippet(trimmed)}"`); continue; }
    const server = typeof obj.server === 'string' ? obj.server.trim() : '';
    const tool = typeof obj.tool === 'string' ? obj.tool.trim() : '';
    if (!server || !tool) { errors.push(`tool-call block missing "server"/"tool" — "${snippet(trimmed)}"`); continue; }
    const args = (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) ? obj.args : {};
    calls.push({ server, tool, args, raw: trimmed });
  }
  return { calls, errors };
}

// The probe asks the engine to call a dummy tool it can never reach; a native
// function-calling server answers with finish_reason 'tool_calls'.
const PROBE_TOOL = {
  type: 'function',
  function: {
    name: 'pingly_probe',
    description: 'Pingly capability probe. Call this tool with no arguments.',
    parameters: { type: 'object', properties: {}, required: [] }
  }
};

/**
 * Probe whether `baseUrl` (OpenAI-compatible) honours native tool calling.
 * Resolves with { native: boolean, detail: string } — never throws; HTTP
 * failures come back as native:false with a readable detail. Retries once
 * against `<base>/v1` when the bare base 404s (same convention as the client).
 */
async function probeEngine({ baseUrl, apiKey, model, timeoutMs = 20000 }) {
  if (!baseUrl || !model) return { native: false, detail: 'No base URL or model configured' };
  const base = String(baseUrl).replace(/\/+$/, '');
  const candidates = base.endsWith('/v1') ? [base] : [base, `${base}/v1`];
  let lastDetail = 'probe failed';
  for (const url of candidates.map((b) => `${b}/chat/completions`)) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
          model,
          stream: false,
          max_tokens: 64,
          messages: [{ role: 'user', content: 'Reply by calling the probe tool.' }],
          tools: [PROBE_TOOL],
          tool_choice: { type: 'function', function: { name: 'pingly_probe' } }
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.status === 404) { lastDetail = `HTTP 404 from ${url}`; continue; }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { native: false, detail: `HTTP ${res.status} from ${url}${body ? `: ${snippet(body, 160)}` : ''}` };
      }
      const json = await res.json().catch(() => null);
      const msg = json && json.choices && json.choices[0] && json.choices[0].message;
      if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        return { native: true, detail: 'returned tool_calls for a forced tool choice' };
      }
      return { native: false, detail: 'HTTP 200 but no tool_calls in the reply (tools likely ignored)' };
    } catch (err) {
      lastDetail = err && err.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : (err.message || String(err));
    }
  }
  return { native: false, detail: lastDetail };
}

module.exports = { parseToolCallBlocks, probeEngine, PROBE_TOOL };