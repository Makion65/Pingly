'use strict';
// OpenAI-compatible SSE streaming client for PolyStrata.
// All HTTP work lives in the main process (per guidelines). Parsing rules:
// ignore empty lines and ':' comments, strip the `data:` prefix, trim, stop
// cleanly on [DONE], tolerate malformed chunks / missing usage fields.

function normalizeBase(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

// "Authorization: Bearer <key>" — uses the user-configured API key when set
// (some PolyStrata builds reject chats without one); falls back to the
// historical 'local' placeholder for servers that accept any non-empty key.
function authHeader(config) {
  const key = config && typeof config.apiKey === 'string' && config.apiKey.trim()
    ? config.apiKey.trim()
    : 'local';
  return `Bearer ${key}`;
}

/**
 * Stream a chat completion. Resolves with {text, finishReason, usage, toolCalls}.
 * Throws on HTTP errors / network failure; rejects with an AbortError-named
 * error when `signal` is aborted (caller persists whatever partial text).
 *
 * `tools` (optional): OpenAI-style tools[] schemas. When present, `tool_choice`
 * is sent as 'auto' and any streamed tool_calls are accumulated and returned
 * as [{ id, name, arguments (parsed object), argumentsRaw }] so the agentic
 * loop can execute them (mode A — native function calling).
 */
async function streamChat({ config, messages, signal, onDelta, tools }) {
  const base = normalizeBase(config.baseUrl);
  const payload = {
    model: config.model,
    messages,
    temperature: config.temperature,
    stream: true,
    stream_options: { include_usage: true }
  };
  if (Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  // Only send the extra sampling fields when they carry meaning, so servers
  // that don't understand them (or that reject unknown fields) keep working.
  if (Number.isFinite(config.repetitionPenalty) && config.repetitionPenalty > 1) {
    payload.repetition_penalty = config.repetitionPenalty;
  }
  if (Number.isInteger(config.maxTokens) && config.maxTokens > 0) {
    payload.max_tokens = config.maxTokens;
  }
  // Thinking/reasoning control (thinking-mode models only). 'default' sends
  // nothing so the server decides; on/off set the common thinking flags and
  // effort rides along as reasoning_effort. Servers that ignore unknown
  // fields (all local OpenAI-compatible ones) simply disregard them.
  //
  // Strata / PolyStrata (Qwen4 engine): the top-level `enable_thinking` is
  // ignored there and a request without `reasoning_effort` falls back to the
  // engine default — Qwen4 thinks at "high" — so Off must ALSO send
  // reasoning_effort:'none' plus chat_template_kwargs.enable_thinking:false,
  // or the model keeps emitting reasoning with the toggle off. NOTE: the
  // server validates reasoning_effort against {none, low, medium, high, max}
  // and rejects 'off' with HTTP 400 (see debug.log 2026-12-20).
  if (config.thinkingMode === 'on' || config.thinkingMode === 'off') {
    const thinkingOn = config.thinkingMode === 'on';
    payload.thinking = thinkingOn;         // Ollama-style flag
    payload.enable_thinking = thinkingOn;  // vLLM / Qwen3-style flag
    if (!thinkingOn) {
      payload.reasoning_effort = 'none';   // Strata / PolyStrata / Qwen4: kills the <think> template
      payload.chat_template_kwargs = { ...(payload.chat_template_kwargs || {}), enable_thinking: false };
    }
  }
  if (config.thinkingMode === 'on' && ['low', 'medium', 'high'].includes(config.thinkingEffort)) {
    // Qwen4's chat template raises on 'medium' (its levels are off/low/high/
    // xhigh); Strata's own client maps medium up to high, so we do the same.
    const effort = config.thinkingEffort === 'medium' ? 'high' : config.thinkingEffort;
    payload.reasoning_effort = effort;
    payload.chat_template_kwargs = { enable_thinking: true, reasoning_effort: effort };
  }
  const body = JSON.stringify(payload);
  const postChat = (url) => fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader(config)
    },
    body,
    signal
  });

  let res;
  try {
    res = await postChat(`${base}/chat/completions`);
    if (res.status === 404 && !/\/v1$/.test(base)) {
      // Base URL without a /v1 prefix — many OpenAI-compatible servers
      // (Ollama, LM Studio proxies, etc.) expose it under /v1. Retry once,
      // but only when the base doesn't already end in /v1 (avoids /v1/v1/...).
      const retry = await postChat(`${base}/v1/chat/completions`);
      if (retry.status !== 404) res = retry;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error(`Cannot reach PolyStrata at ${base}: ${err && err.message ? err.message : err}`);
  }

  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 400); } catch { /* ignore */ }
    const authHint = (res.status === 401 || res.status === 403)
      ? ' — API key rejected; check Settings → API key (some servers require a specific key format)'
      : '';
    throw new Error(`PolyStrata responded ${res.status} ${res.statusText || ''}${authHint}${detail ? ` — ${detail}` : ''}`.trim());
  }
  if (!res.body) throw new Error('PolyStrata returned an empty response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let finishReason = null;
  let usage = null;
  // Accumulated streamed tool_calls, indexed by the chunk's `index` field.
  const toolCallsAcc = [];

  const handleLine = (raw) => {
    const line = raw.replace(/\r$/, '');
    if (!line) return;                  // ignore empty lines
    if (line.startsWith(':')) return;   // ignore SSE comment lines
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') return;      // stop cleanly (loop ends with the stream)
    let json;
    try { json = JSON.parse(data); } catch { return; } // tolerate malformed chunks
    const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
    const delta = choice && choice.delta;
    if (delta && typeof delta.content === 'string' && delta.content.length > 0) {
      text += delta.content;
      if (onDelta) onDelta(delta.content, false);
    }
    // Thinking models emit reasoning on delta.reasoning_content (some
    // servers use delta.reasoning). The renderer shows it in a collapsible
    // block during streaming; it is never stored. These tokens also consume
    // the generation budget and count toward usage.completion_tokens
    // — report them (second arg = true) so the decode timer / tok-per-sec
    // covers them instead of showing an inflated rate.
    if (delta) {
      const reasoning = (typeof delta.reasoning_content === 'string' && delta.reasoning_content)
        ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' && delta.reasoning ? delta.reasoning : '');
      if (reasoning && onDelta) onDelta(reasoning, true);
    }
    // Native function calling: tool_calls arrive as streamed deltas keyed by
    // `index` (id + name on the first fragment, arguments stringified in
    // pieces). Some servers also send the complete tool_calls on
    // delta.message / choice.message — accept both shapes.
    const incomingCalls = (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
      ? delta.tool_calls
      : ((choice && choice.message && Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0)
        ? choice.message.tool_calls
        : null);
    if (incomingCalls) {
      for (const tc of incomingCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const idx = Number.isInteger(tc.index) ? tc.index : toolCallsAcc.length;
        while (toolCallsAcc.length <= idx) toolCallsAcc.push({ id: '', name: '', argsBuf: '' });
        const acc = toolCallsAcc[idx];
        if (typeof tc.id === 'string' && tc.id) acc.id = tc.id;
        const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
        if (fn) {
          if (typeof fn.name === 'string' && fn.name) acc.name = fn.name;
          if (typeof fn.arguments === 'string') acc.argsBuf += fn.arguments;
        }
      }
    }
    if (choice && choice.finish_reason) finishReason = choice.finish_reason;
    if (json.usage && typeof json.usage === 'object') usage = json.usage; // may arrive on an empty-choices final chunk
  };

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const l of lines) handleLine(l);
  }
  buffer += decoder.decode();
  if (buffer) {
    for (const l of buffer.split('\n')) handleLine(l);
  }

  // Finalize accumulated tool_calls: parse each arguments buffer (tolerate
  // malformed JSON by keeping an empty object plus the raw string).
  const toolCalls = toolCallsAcc
    .filter((tc) => tc.name)
    .map((tc, i) => {
      let parsed = {};
      const raw = tc.argsBuf || '';
      if (raw) {
        try {
          const p = JSON.parse(raw);
          if (p && typeof p === 'object' && !Array.isArray(p)) parsed = p;
        } catch { /* keep {} */ }
      }
      return {
        id: tc.id || `call_${i}`,
        name: tc.name,
        arguments: parsed,
        argumentsRaw: raw
      };
    });

  return { text, finishReason, usage, toolCalls };
}

// Candidate model-list endpoints, tried in order:
//   {base}/models   — OpenAI-compatible servers where the base already includes /v1
//   {base}/v1/models — OpenAI-compatible servers on a bare base (Ollama, LM Studio…)
//   {base}/api/tags — Ollama's native endpoint ({models:[{name}]})
const MODEL_ENDPOINTS = ['/models', '/v1/models', '/api/tags'];

/**
 * Fetch the list of model ids the server reports. Probes the candidate
 * endpoints above and accepts both the OpenAI ({data:[{id}]}) and the
 * Ollama ({models:[{name}]}) response shapes.
 * Used by the Settings "Connect" button to populate the model dropdown.
 * Resolves with an array of id strings (possibly empty); throws with a
 * human-readable message (including per-endpoint diagnostics) when all
 * candidates fail.
 */
async function listModels(baseUrl, apiKey) {
  const base = normalizeBase(baseUrl);
  const key = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : 'local';
  const problems = [];

  for (const path of MODEL_ENDPOINTS) {
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5000)
      });
    } catch (err) {
      problems.push(`${path}: ${err && err.name === 'TimeoutError' ? 'timed out' : (err && err.message ? err.message : err)}`);
      continue;
    }

    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 120).replace(/\s+/g, ' ').trim(); } catch { /* ignore */ }
      const authHint = (res.status === 401 || res.status === 403)
        ? ' (API key rejected; check Settings → API key)'
        : '';
      problems.push(`${path} → ${res.status} ${res.statusText || ''}${authHint}${detail ? ` (${detail})` : ''}`);
      continue;
    }

    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (json && Array.isArray(json.data)) {
      return json.data
        .map((m) => (m && typeof m.id === 'string' ? m.id : null))
        .filter((id) => Boolean(id));
    }
    if (json && Array.isArray(json.models)) {
      // Ollama native shape
      return json.models
        .map((m) => (m && typeof m.name === 'string' ? m.name : null))
        .filter((name) => Boolean(name));
    }
    problems.push(`${path} → 200 but unrecognized response shape`);
  }

  throw new Error(`Could not list models at ${base}. Tried: ${problems.join('; ')}`);
}

module.exports = { streamChat, listModels, normalizeBase };