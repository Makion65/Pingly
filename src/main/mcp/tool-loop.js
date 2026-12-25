'use strict';
// The agentic tool loop used inside chat:send when a thread has a tool catalog.
//
// Flow (per turn):
//   stream -> model asks for tools -> execute each via MCP -> persist the
//   assistant turn + one tool-result message per call -> stream again -> ...
// until the model replies without tool calls (final answer), a guard trips
// (iteration cap / identical repeat), or the user aborts.
//
// Persistence rules (prefix-cache + replay safety):
//   - Every persisted assistant turn that carries toolCalls is followed by one
//     tool message per call — including denied/aborted/repeated/unknown calls —
//     so mode-A replays never contain dangling tool_call ids.
//   - Mode B ("prompted") stores the same shapes; the outgoing-message builder
//     in ipc.js decides how they are serialized per mode.
//   - On abort, any partial assistant text is persisted before rethrowing.
//
// All persistence + events go through the injected opts so this module stays
// testable headlessly (no Electron imports).

const crypto = require('node:crypto');
const { streamChat } = require('../polystrata-client');
const { parseToolCallBlocks } = require('./tool-call-parser');
const { executeTool } = require('./tool-executor');

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

// Canonical JSON for repeat detection: key order must not matter.
function stableJson(v) {
  try { return JSON.stringify(sortDeep(v)); } catch { return String(v); }
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

function humanError(err) {
  if (!err) return 'Unknown error';
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

// Turn one stream result into resolved call entries for the active mode.
// Native mode: result.toolCalls with namespaced keys. Prompted mode: fenced
// blocks parsed out of the text. Unresolved entries keep unresolved:true so
// the loop can persist an error result the model can react to.
//
// builtinResolver(key, server, tool) -> { server, tool } | null lets the loop
// recognize in-process built-in tools (builtin-tools.js) that no MCP server
// provides; such entries carry builtin:true and are executed via
// opts.builtins.execute instead of the MCP executor.
function detectCalls(result, mode, manager, builtinResolver) {
  const resolveBuiltin = (key, server, tool) =>
    (typeof builtinResolver === 'function' && builtinResolver(key, server, tool)) || null;
  if (mode === 'native') {
    const calls = (Array.isArray(result.toolCalls) ? result.toolCalls : []).map((tc) => {
      const resolved = manager.resolveKey(tc.name);
      if (!resolved) {
        const b = resolveBuiltin(tc.name, null, null);
        if (b) {
          return {
            callId: tc.id || `call_${crypto.randomUUID()}`,
            key: `${b.server}__${b.tool}`,
            server: b.server,
            tool: b.tool,
            serverId: null,
            args: (tc.arguments && typeof tc.arguments === 'object') ? tc.arguments : {},
            unresolved: false,
            builtin: true
          };
        }
      }
      return {
        callId: tc.id || `call_${crypto.randomUUID()}`,
        key: tc.name,
        server: resolved ? resolved.serverName : '(unknown)',
        tool: resolved ? resolved.tool : tc.name,
        serverId: resolved ? resolved.serverId : null,
        args: (tc.arguments && typeof tc.arguments === 'object') ? tc.arguments : {},
        unresolved: !resolved
      };
    });
    return { calls, errors: [] };
  }
  const parsed = parseToolCallBlocks(result.text);
  const calls = parsed.calls.map((p) => {
    const resolved = manager.findTool(p.server, p.tool);
    if (!resolved) {
      const b = resolveBuiltin(null, p.server, p.tool);
      if (b) {
        return {
          callId: `call_${crypto.randomUUID()}`,
          key: `${b.server}__${b.tool}`,
          server: b.server,
          tool: b.tool,
          serverId: null,
          args: p.args,
          unresolved: false,
          builtin: true
        };
      }
    }
    return {
      callId: `call_${crypto.randomUUID()}`,
      key: resolved ? resolved.key : `${p.server}__${p.tool}`,
      server: resolved ? resolved.serverName : p.server,
      tool: resolved ? resolved.tool : p.tool,
      serverId: resolved ? resolved.serverId : null,
      args: p.args,
      unresolved: !resolved
    };
  });
  return { calls, errors: parsed.errors };
}

/**
 * Run one user turn to completion with tool calling enabled. Persists every
 * assistant/tool message itself; resolves with { text, usage, finishReason }.
 * Throws AbortError (after persisting partial text) on cancellation.
 *
 * @param {object} opts
 * @param {string} opts.threadId
 * @param {object} opts.threadStore — main thread-store module
 * @param {object} opts.manager — McpManager
 * @param {object} opts.config — live config snapshot
 * @param {'native'|'prompted'} opts.mode
 * @param {Array} opts.tools — mode-A schemas (ignored in prompted mode)
 * @param {AbortSignal} opts.signal
 * @param {object} [opts.metrics] — session metrics (via opts.onDelta)
 * @param {(delta: string, isReasoning: boolean) => void} [opts.onDelta]
 * @param {(channel: string, payload: object) => void} opts.send — thread-scoped broadcast
 * @param {() => Array} opts.buildMessages — rebuilds outgoing messages from the store
 * @param {(call: object) => Promise<boolean>} [opts.requestApproval] — user gate per call
 * @param {number} opts.maxIterations — tool-execution rounds allowed per turn
 */
async function runToolTurn(opts) {
  const { threadId, threadStore, manager, config, mode, tools, signal, send, buildMessages, requestApproval } = opts;
  const maxIterations = Number.isFinite(opts.maxIterations) && opts.maxIterations > 0 ? opts.maxIterations : 8;
  const activity = (payload) => { try { send('chat:toolActivity', payload); } catch { /* ignore */ } };
  const persist = (msg) => threadStore.appendMessage(threadId, msg);
  const seen = new Map(); // signature -> count (repeat detection across the whole turn)
  let partial = '';       // text of the stream currently in flight (abort persistence)
  let last = null;        // final plain-stream result

  for (let round = 1; ; round++) {
    if (signal.aborted) throw abortError();
    partial = '';
    let result;
    try {
      result = await streamChat({
        config,
        messages: buildMessages(),
        signal,
        tools: mode === 'native' ? tools : undefined,
        onDelta: (delta, isReasoning) => {
          if (!isReasoning) partial += delta;
          if (typeof opts.onDelta === 'function') opts.onDelta(delta, isReasoning);
        }
      });
    } catch (err) {
      const isAbort = err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')));
      if (isAbort && partial.trim()) {
        try {
          persist({ id: crypto.randomUUID(), role: 'assistant', content: partial, createdAt: Date.now(), finishReason: 'stopped' });
        } catch { /* store failure must not mask the abort */ }
      }
      throw err;
    }

    const { calls, errors } = detectCalls(result, mode, manager, opts.builtinResolver);
    for (const e of errors) activity({ phase: 'note', text: e });

    if (calls.length === 0) {
      if (!String(result.text || '').trim()) {
        throw new Error('The model returned an empty response. Try rephrasing your message or switching models.');
      }
      persist({
        id: crypto.randomUUID(), role: 'assistant', content: result.text,
        createdAt: Date.now(), finishReason: result.finishReason || null
      });
      last = result;
      break;
    }

    // Iteration cap: stop before executing another round. The assistant turn
    // is persisted WITHOUT toolCalls so no dangling tool_call ids are stored.
    if (round > maxIterations) {
      persist({
        id: crypto.randomUUID(), role: 'assistant', content: String(result.text || ''),
        createdAt: Date.now(), finishReason: 'tool_cap'
      });
      activity({ phase: 'note', text: `Tool loop stopped — the iteration cap (${maxIterations} rounds per turn) was reached.` });
      last = result;
      break;
    }

    // Persist the assistant turn (with its calls), then one tool message per
    // call — executed, denied, aborted, repeated or unknown.
    persist({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: String(result.text || ''),
      createdAt: Date.now(),
      finishReason: result.finishReason || (mode === 'native' ? 'tool_calls' : null),
      toolCalls: calls.map((c) => ({ id: c.callId, key: c.key, server: c.server, tool: c.tool, args: c.args }))
    });

    let stop = null; // 'abort' | 'repeated'
    for (const c of calls) {
      const now = Date.now();
      const skip = (status, text) => persist({
        id: crypto.randomUUID(), role: 'tool', toolCallId: c.callId,
        server: c.server, tool: c.tool, key: c.key, args: c.args,
        result: text, status, truncated: false, durationMs: 0, createdAt: Date.now()
      });

      if (signal.aborted) { stop = 'abort'; skip('aborted', '[Aborted before this call was executed.]'); continue; }

      if (c.unresolved) {
        skip('error', `[Tool error] Unknown tool "${c.server}.${c.tool}" — it is not available on any connected MCP server.`);
        activity({ phase: 'done', activityId: c.callId, ok: false, bytes: 0, durationMs: 0, error: `unknown tool ${c.server}.${c.tool}` });
        continue;
      }

      // Built-in tools (builtin-tools.js) run in-process — no MCP server, no
      // callTool round-trip. Same persistence + activity shape as MCP calls.
      if (c.builtin) {
        if (!opts.builtins || typeof opts.builtins.execute !== 'function') {
          skip('error', '[Tool error] Built-in tools are unavailable in this build.');
          continue;
        }
        const activityId = crypto.randomUUID();
        activity({ phase: 'start', activityId, server: c.server, tool: c.tool, args: c.args });
        let bexec;
        try {
          bexec = await opts.builtins.execute(c);
        } catch (err) {
          if (err && err.name === 'AbortError') { stop = 'abort'; skip('aborted', '[Aborted while this call was running.]'); continue; }
          bexec = { ok: false, result: `[Tool error] ${humanError(err)}`, truncated: false, durationMs: 0, error: humanError(err) };
        }
        persist({
          id: crypto.randomUUID(), role: 'tool', toolCallId: c.callId,
          server: c.server, tool: c.tool, key: c.key, args: c.args,
          result: bexec.result, status: bexec.ok ? 'ok' : 'error',
          truncated: Boolean(bexec.truncated), durationMs: bexec.durationMs || 0, createdAt: now
        });
        activity({
          phase: 'done', activityId, ok: Boolean(bexec.ok),
          bytes: String(bexec.result || '').length, durationMs: bexec.durationMs || 0, error: bexec.error || null
        });
        continue;
      }

      const sig = `${c.server}.${c.tool}\n${stableJson(c.args)}`;
      const count = (seen.get(sig) || 0) + 1;
      seen.set(sig, count);
      if (count > 1) {
        stop = 'repeated';
        activity({ phase: 'note', text: `Tool loop stopped — "${c.server}.${c.tool}" was called with identical arguments more than once.` });
        skip('repeated', '[Skipped: the model repeated an identical call. Continue with what you have.]');
        continue; // keep persisting results for the rest of this round
      }

      let approved = true;
      if (typeof requestApproval === 'function') {
        try {
          approved = Boolean(await requestApproval({ requestId: c.callId, server: c.server, tool: c.tool, args: c.args }));
        } catch { approved = false; }
        if (signal.aborted) { stop = 'abort'; skip('aborted', '[Aborted before this call was executed.]'); continue; }
      }
      if (!approved) {
        skip('denied', '[Skipped: the user denied approval for this call.]');
        activity({ phase: 'done', activityId: c.callId, ok: false, bytes: 0, durationMs: 0, error: 'denied by user' });
        continue;
      }

      const activityId = crypto.randomUUID();
      activity({ phase: 'start', activityId, server: c.server, tool: c.tool, args: c.args });
      let exec;
      try {
        exec = await executeTool({ manager, serverId: c.serverId, toolName: c.tool, args: c.args, signal });
      } catch (err) {
        if (err && err.name === 'AbortError') { stop = 'abort'; skip('aborted', '[Aborted while this call was running.]'); continue; }
        exec = { ok: false, result: `[Tool error] ${humanError(err)}`, truncated: false, durationMs: 0, error: humanError(err) };
      }
      persist({
        id: crypto.randomUUID(), role: 'tool', toolCallId: c.callId,
        server: c.server, tool: c.tool, key: c.key, args: c.args,
        result: exec.result, status: exec.ok ? 'ok' : 'error',
        truncated: Boolean(exec.truncated), durationMs: exec.durationMs, createdAt: now
      });
      activity({
        phase: 'done', activityId, ok: exec.ok,
        bytes: exec.result.length, durationMs: exec.durationMs, error: exec.error || null
      });
    }

    if (stop === 'abort') throw abortError();
    if (stop === 'repeated') { last = result; break; }
    // Otherwise: results are persisted — stream again with the updated history.
  }

  return { text: last.text, usage: last.usage || null, finishReason: last.finishReason || null };
}

module.exports = { runToolTurn, detectCalls, stableJson };