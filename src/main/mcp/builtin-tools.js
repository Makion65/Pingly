'use strict';
// Built-in (in-process) tools the assistant can call alongside MCP server
// tools. Unlike MCP tools these run inside the main process — no server, no
// stdio child. Two tools: preview_file (opens a text file from the user's
// disk in the app's split-screen preview pane) and web_search (a Tavily
// HTTPS lookup; the key file is wired in by ipc.js — see web-search.js).
//
// Pure module (no Electron imports), like the rest of src/main/mcp/: file
// validation + reading happens here; the caller (ipc.js) owns pushing the
// payload to the renderer and persistence.
const fs = require('node:fs');
const path = require('node:path');

const BUILTIN_SERVER_NAME = 'pingly';
const BUILTIN_PREVIEW_TOOL = 'preview_file';
// Matches the <server>__<tool> namespacing McpManager uses on the wire.
const BUILTIN_PREVIEW_KEY = `${BUILTIN_SERVER_NAME}__${BUILTIN_PREVIEW_TOOL}`;
const BUILTIN_WEB_TOOL = 'web_search';
const BUILTIN_WEB_KEY = `${BUILTIN_SERVER_NAME}__${BUILTIN_WEB_TOOL}`;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024; // the pane is for text, not binaries

// File extension -> preview language, using the same keys the renderer's
// preview pane understands (md renders formatted; html/js/css/svg render live;
// everything else falls back to a plain code view).
const LANG_BY_EXT = {
  md: 'md', markdown: 'md',
  html: 'html', htm: 'html', xhtml: 'xhtml',
  svg: 'svg', xml: 'xml',
  js: 'js', mjs: 'js', cjs: 'js', ts: 'ts', jsx: 'jsx', tsx: 'tsx',
  css: 'css', scss: 'css',
  json: 'json', csv: 'csv', yml: 'yml', yaml: 'yml',
  py: 'py', sh: 'sh', bat: 'bat', ps1: 'ps1', txt: 'txt'
};

const PREVIEW_TOOL_DEF = {
  name: BUILTIN_PREVIEW_TOOL,
  description:
    "Open a file from the user's disk in Pingly's split-screen Preview pane. " +
    'Markdown files render formatted; HTML/JS/CSS render live; other text files ' +
    'show as code. Use this whenever the user asks to show, open, or preview a ' +
    'file (e.g. "show me that .md file in the preview") instead of pasting its ' +
    'contents into chat. The file appears in the pane automatically; this tool ' +
    'returns only a short confirmation.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Absolute path of the file to preview, e.g. D:\\Gunwitch\\chapters\\05-chapter.md'
      }
    },
    required: ['path']
  }
};

const WEB_TOOL_DEF = {
  name: BUILTIN_WEB_TOOL,
  description:
    'Search the live web (Tavily) and return the direct answer plus results with ' +
    'titles, URLs, and text snippets. Use this whenever the user asks about current ' +
    'events, prices, documentation, release notes, or any fact you are not fully ' +
    'sure about, instead of guessing from training data. Cite the URLs you ' +
    'actually used in your reply.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'The web search query, e.g. "gemma 3 context window length"'
      },
      max_results: {
        type: 'integer',
        description: 'Optional: how many results to return (1-10, default 5)'
      }
    },
    required: ['query']
  }
};

/** Namespaced-key predicate (native mode / prompted replay keys). */
function isBuiltinKey(key) {
  return key === BUILTIN_PREVIEW_KEY || key === BUILTIN_WEB_KEY;
}

/** Server+tool-name predicate (prompted mode blocks). */
function isBuiltinCall(serverName, toolName) {
  return String(serverName || '').toLowerCase() === BUILTIN_SERVER_NAME &&
    (toolName === BUILTIN_PREVIEW_TOOL || toolName === BUILTIN_WEB_TOOL);
}

/** OpenAI-style schemas for the built-in tools whose keys are in the catalog.
 *  No keys array = every built-in. The web_search schema is only emitted when
 *  its key is in the catalog (or "all"), so threads without web search never
 *  pay for its schema. */
function builtinToolSchemas(keys) {
  const wanted = Array.isArray(keys) && keys.length ? new Set(keys) : null;
  const out = [];
  if (!wanted || wanted.has(BUILTIN_PREVIEW_KEY)) {
    out.push({
      type: 'function',
      function: {
        name: BUILTIN_PREVIEW_KEY,
        description: PREVIEW_TOOL_DEF.description,
        parameters: PREVIEW_TOOL_DEF.inputSchema
      }
    });
  }
  if (!wanted || wanted.has(BUILTIN_WEB_KEY)) {
    out.push({
      type: 'function',
      function: {
        name: BUILTIN_WEB_KEY,
        description: WEB_TOOL_DEF.description,
        parameters: WEB_TOOL_DEF.inputSchema
      }
    });
  }
  return out;
}

/** Prompted-mode catalog lines for the built-ins (same shape as McpManager's
 *  server list, so they can simply be appended to buildCatalogText()).
 *  opts.web adds the web_search line (only for threads that have the tool). */
function builtinCatalogText(opts) {
  const params = Object.entries(PREVIEW_TOOL_DEF.inputSchema.properties)
    .map(([k, v]) => `${k}: ${v.type}`)
    .join(', ');
  const lines = [
    `- ${BUILTIN_SERVER_NAME}`,
    `  - ${PREVIEW_TOOL_DEF.name}(${params}) — open a file from the user's disk in the app's preview pane`
  ];
  if (opts && opts.web) {
    const wparams = Object.entries(WEB_TOOL_DEF.inputSchema.properties)
      .map(([k, v]) => `${k}: ${v.type}`)
      .join(', ');
    lines.push(`  - ${WEB_TOOL_DEF.name}(${wparams}) — search the live web and return answers, titles, URLs, and snippets`);
  }
  return lines.join('\n');
}

function langForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase().slice(1);
  return LANG_BY_EXT[ext] || 'txt';
}

/**
 * Validate + read a file for preview. Never throws.
 * @returns {{ok: true, lang: string, code: string, title: string, bytes: number}
 *          | {ok: false, error: string}}
 */
function readPreviewFile(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p) return { ok: false, error: 'no path given' };
  if (!path.isAbsolute(p)) return { ok: false, error: `path is not absolute: ${p}` };
  let st;
  try { st = fs.statSync(p); } catch (err) { return { ok: false, error: `cannot stat: ${err.message}` }; }
  if (!st.isFile()) return { ok: false, error: 'not a regular file' };
  if (st.size > MAX_PREVIEW_BYTES) {
    return { ok: false, error: `file is too large to preview (${st.size} bytes; limit is ${MAX_PREVIEW_BYTES})` };
  }
  let buf;
  try { buf = fs.readFileSync(p); } catch (err) { return { ok: false, error: `cannot read: ${err.message}` }; }
  if (buf.includes(0)) return { ok: false, error: 'file looks binary — the preview pane only shows text files' };
  return { ok: true, lang: langForPath(p), code: buf.toString('utf8'), title: path.basename(p), bytes: buf.length };
}

module.exports = {
  BUILTIN_SERVER_NAME,
  BUILTIN_PREVIEW_TOOL,
  BUILTIN_PREVIEW_KEY,
  BUILTIN_WEB_TOOL,
  BUILTIN_WEB_KEY,
  MAX_PREVIEW_BYTES,
  isBuiltinKey,
  isBuiltinCall,
  builtinToolSchemas,
  builtinCatalogText,
  langForPath,
  readPreviewFile
};