'use strict';
// One MCP callTool behind production guards: per-call timeout, abort wiring,
// result serialization (content parts -> text) and a size cap (~24 KB chars)
// with an explicit truncation marker. Used by the tool loop AND the Settings
// "Test" button, so both paths behave identically.
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_CHARS = 24000;

function humanError(err) {
  if (!err) return 'Unknown error';
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

// MCP call results are content arrays: {type:'text',text}, {type:'image',…},
// {type:'resource',resource:{…}}. Flatten to text; anything else is JSON.
function stringifyContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : JSON.stringify(content);
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') { parts.push(String(part)); continue; }
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    } else if (part.type === 'image') {
      parts.push(`[image${part.name ? `: ${part.name}` : ''}${part.mimeType ? ` (${part.mimeType})` : ''}]`);
    } else if (part.type === 'resource') {
      const res = part.resource;
      if (res && typeof res.text === 'string') parts.push(res.text);
      else if (res && typeof res.uri === 'string') parts.push(`[resource: ${res.uri}]`);
      else parts.push('[resource]');
    } else {
      parts.push(JSON.stringify(part));
    }
  }
  return parts.join('\n');
}

/**
 * Execute one tool call with timeout + abort + size cap.
 * Resolves with { ok, result, truncated, durationMs, error? } — never throws
 * (errors come back as ok:false with a human-readable result string).
 */
async function executeTool({ manager, serverId, toolName, args, signal, timeoutMs, maxChars }) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
  const start = Date.now();

  // Race the real call against a timeout/abort guard.
  let guardTimer = null;
  let onAbort = null;
  const guard = new Promise((_, reject) => {
    guardTimer = setTimeout(
      () => reject(new Error(`Tool "${toolName}" timed out after ${Math.round(timeout / 1000)}s`)),
      timeout
    );
    if (signal) {
      onAbort = () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    const raw = await Promise.race([manager.callTool(serverId, toolName, args), guard]);
    let result = stringifyContent(raw && raw.content !== undefined ? raw.content : raw);
    let truncated = false;
    if (result.length > cap) {
      result = `${result.slice(0, cap)}\n\n...[truncated: result capped at ${cap} characters]`;
      truncated = true;
    }
    const isError = Boolean(raw && raw.isError);
    return {
      ok: !isError,
      result: isError ? `[Tool error] ${result}` : result,
      truncated,
      durationMs: Date.now() - start,
      error: isError ? result.slice(0, 300) : null
    };
  } catch (err) {
    if (err && err.name === 'AbortError') throw err; // loop-level cancellation wins
    return {
      ok: false,
      result: `[Tool error] ${humanError(err)}`,
      truncated: false,
      durationMs: Date.now() - start,
      error: humanError(err)
    };
  } finally {
    clearTimeout(guardTimer);
    if (signal && onAbort) {
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    }
  }
}

module.exports = { executeTool, stringifyContent, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_CHARS };