'use strict';
// Fixture MCP server + headless end-to-end test harness for the MCP layer.
//
//   node src/main/mcp/dev-test-server.js          -> serve over stdio
//   node src/main/mcp/dev-test-server.js --test   -> run the harness
//   npm run mcp:test                              -> same as --test
//
// Tools: echo (round-trip), sleep (timing), fail (isError), large (truncation).
// The harness drives McpManager + executeTool directly — no Electron needed.

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the text back, unchanged.',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Text to echo' } }, required: ['text'] }
  },
  {
    name: 'sleep',
    description: 'Sleep for a number of milliseconds.',
    inputSchema: { type: 'object', properties: { ms: { type: 'number', description: 'Milliseconds to sleep' } }, required: ['ms'] }
  },
  {
    name: 'fail',
    description: 'Always fails with the given message.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } } }
  },
  {
    name: 'large',
    description: 'Return a long text payload (truncation testing).',
    inputSchema: { type: 'object', properties: { bytes: { type: 'number', description: 'Payload size' } } }
  }
];

async function serve() {
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name: 'pingly-dev-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const params = req.params || {};
    const args = params.arguments || {};
    switch (params.name) {
      case 'echo':
        return { content: [{ type: 'text', text: String(args.text ?? '') }] };
      case 'sleep': {
        const ms = Math.max(0, Math.min(Number(args.ms) || 0, 10000));
        await new Promise((r) => setTimeout(r, ms));
        return { content: [{ type: 'text', text: `slept ${ms}ms` }] };
      }
      case 'fail':
        return { content: [{ type: 'text', text: String(args.message || 'boom') }], isError: true };
      case 'large': {
        const n = Math.max(0, Math.min(Number(args.bytes) || 100000, 500000));
        return { content: [{ type: 'text', text: 'x'.repeat(n) }] };
      }
      default: {
        const err = new Error(`Unknown tool: ${params.name}`);
        throw err;
      }
    }
  });

  await server.connect(new StdioServerTransport());
}

// ---------------- headless harness ----------------

let failures = 0;
function check(label, cond, extra) {
  if (cond) { console.log(`  PASS  ${label}`); }
  else { failures++; console.log(`  FAIL  ${label}${extra ? ` — ${extra}` : ''}`); }
}

async function runTest() {
  const crypto = require('node:crypto');
  const { McpManager } = require('./mcp-manager');
  const { executeTool } = require('./tool-executor');
  const { parseToolCallBlocks } = require('./tool-call-parser');
  const { detectCalls } = require('./tool-loop');
  const builtin = require('./builtin-tools');

  console.log('== Pingly MCP headless test ==');

  // 1) Parser unit checks (no server needed).
  const parsed = parseToolCallBlocks(
    'prefix ```tool-call\n{"server":"fixture","tool":"echo","args":{"text":"hi"}}\n``` middle ```tool-call\n{"server":"fixture","tool":"sleep","args":{"ms":5}}'
  );
  check('parser finds 1 closed + 1 unclosed valid block', parsed.calls.length === 2 && parsed.errors.length === 0, JSON.stringify(parsed));
  const bad = parseToolCallBlocks('```tool-call\n{"server":oops}\n```');
  check('parser flags malformed JSON as error', bad.calls.length === 0 && bad.errors.length === 1, JSON.stringify(bad));

  // 2) Connect the fixture server over stdio through the real manager.
  const serverCfg = {
    id: crypto.randomUUID(),
    name: 'fixture',
    transport: 'stdio',
    command: process.execPath,
    args: [__filename],
    env: {},
    url: null,
    headers: {},
    enabled: true,
    approvedTools: null
  };
  const states = [];
  const manager = new McpManager({
    getConfig: () => ({ mcp: { enabled: true, servers: [serverCfg] } }),
    onChange: (s) => states.push(s)
  });

  const conn = await manager.connect(serverCfg);
  check('connect -> ready', conn.status === 'ready', conn.error || '');
  check('lists 4 tools', conn.tools.length === 4, `got ${conn.tools.length}`);
  check('child pid captured', typeof conn.pid === 'number' && conn.pid > 0, String(conn.pid));
  check('namespaced keys', conn.tools.every((t) => t.key === `fixture__${t.name}`));
  check('catalog keys sorted + namespaced', JSON.stringify(manager.buildCatalog().keys) === JSON.stringify(['fixture__echo', 'fixture__fail', 'fixture__large', 'fixture__sleep']));
  check('catalog text mentions every tool', ['echo', 'sleep', 'fail', 'large'].every((n) => manager.buildCatalogText().includes(n)));
  const schemas = manager.getToolSchemas(['fixture__echo', 'fixture__sleep']);
  check('getToolSchemas filters by key', schemas.length === 2 && schemas[0].function.name === 'fixture__echo');
  check('resolveKey round-trips', manager.resolveKey('fixture__echo').tool === 'echo');
  check('findTool (mode B) resolves', manager.findTool('fixture', 'echo').key === 'fixture__echo');

  // 3) Execute tools through the production executor.
  const echo = await executeTool({ manager, serverId: serverCfg.id, toolName: 'echo', args: { text: 'hello mcp' } });
  check('echo round-trip', echo.ok && echo.result === 'hello mcp', echo.result);

  const t0 = Date.now();
  const sleepRes = await executeTool({ manager, serverId: serverCfg.id, toolName: 'sleep', args: { ms: 300 } });
  check('sleep completes', sleepRes.ok && sleepRes.durationMs >= 250, `${sleepRes.durationMs}ms`);
  void t0;

  const failRes = await executeTool({ manager, serverId: serverCfg.id, toolName: 'fail', args: { message: 'kaboom' } });
  check('fail -> ok:false with error text', !failRes.ok && failRes.result.includes('kaboom'), failRes.result);

  const big = await executeTool({ manager, serverId: serverCfg.id, toolName: 'large', args: { bytes: 100000 }, maxChars: 1000 });
  check('large result truncated at cap', big.truncated && big.result.length < 1200 && big.result.includes('[truncated'), `len=${big.result.length}`);

  const unknown = await executeTool({ manager, serverId: serverCfg.id, toolName: 'nope', args: {} });
  check('unknown tool -> ok:false (no throw)', !unknown.ok);

  // 4) listStatus shape for the UI.
  const status = manager.listStatus();
  check('listStatus reports ready + 4 tools', status.length === 1 && status[0].status === 'ready' && status[0].toolCount === 4);

  // 4b) Built-in tools (pingly.preview_file / pingly.web_search) — predicates,
  //     schemas, catalog text, file read.
  check('builtin key predicate', builtin.isBuiltinKey('pingly__preview_file') && builtin.isBuiltinKey('pingly__web_search') && !builtin.isBuiltinKey('fixture__echo'));
  check('builtin call predicate', builtin.isBuiltinCall('pingly', 'preview_file') && builtin.isBuiltinCall('pingly', 'web_search') && !builtin.isBuiltinCall('filesystem', 'read_file'));
  const bSchemas = builtin.builtinToolSchemas(['fixture__echo', 'pingly__preview_file']);
  check('builtin schema shape', bSchemas.length === 1 && bSchemas[0].function.name === 'pingly__preview_file' &&
    Array.isArray(bSchemas[0].function.parameters.required));
  check('web schema only when keyed', builtin.builtinToolSchemas(['pingly__web_search']).some((s) => s.function.name === 'pingly__web_search') &&
    bSchemas.every((s) => s.function.name !== 'pingly__web_search'));
  check('builtin schemas respect frozen keys', builtin.builtinToolSchemas(['fixture__echo']).length === 0);
  check('builtin catalog text lists the tool', builtin.builtinCatalogText().includes('preview_file(path: string)'));
  check('catalog text lists web search only when enabled', builtin.builtinCatalogText({ web: true }).includes('web_search(query: string') &&
    !builtin.builtinCatalogText().includes('web_search'));
  check('lang mapping', builtin.langForPath('a\\b.MD') === 'md' && builtin.langForPath('a\\b.html') === 'html' && builtin.langForPath('a\\b.bin') === 'txt');
  const selfRead = builtin.readPreviewFile(__filename);
  check('readPreviewFile reads a text file', selfRead.ok && selfRead.lang === 'js' && selfRead.title === 'dev-test-server.js' && selfRead.code.length > 0);
  check('readPreviewFile rejects relative path', !builtin.readPreviewFile('relative/path.md').ok);
  check('readPreviewFile rejects missing file', !builtin.readPreviewFile(`${__dirname}\\no-such-file-42.md`).ok);
  // Mirrors ipc.js's builtinResolver: identify the SPECIFIC built-in before
  // the generic preview fallback (isBuiltinKey now covers both tools).
  const resolver = (key, server, tool) => {
    if (key === builtin.BUILTIN_WEB_KEY ||
        (String(server || '').toLowerCase() === 'pingly' && tool === builtin.BUILTIN_WEB_TOOL)) {
      return { server: 'pingly', tool: builtin.BUILTIN_WEB_TOOL };
    }
    return (builtin.isBuiltinKey(key) || builtin.isBuiltinCall(server, tool)) ? { server: 'pingly', tool: 'preview_file' } : null;
  };
  const detNative = detectCalls({ toolCalls: [{ id: 'x1', name: 'pingly__preview_file', arguments: { path: 'a.md' } }] }, 'native', manager, resolver);
  check('detectCalls (native) marks builtin resolved', detNative.calls.length === 1 && detNative.calls[0].builtin === true && detNative.calls[0].unresolved === false);
  const detPrompted = detectCalls({ text: '```tool-call\n{"server":"pingly","tool":"preview_file","args":{"path":"a.md"}}\n```' }, 'prompted', manager, resolver);
  check('detectCalls (prompted) marks builtin resolved', detPrompted.calls.length === 1 && detPrompted.calls[0].builtin === true && detPrompted.calls[0].key === 'pingly__preview_file');
  const detWeb = detectCalls({ toolCalls: [{ id: 'w1', name: 'pingly__web_search', arguments: { query: 'x' } }] }, 'native', manager, resolver);
  check('detectCalls (native) resolves web_search builtin', detWeb.calls.length === 1 && detWeb.calls[0].builtin === true && detWeb.calls[0].tool === 'web_search');
  const detUnknown = detectCalls({ toolCalls: [{ id: 'x2', name: 'pingly__nope', arguments: {} }] }, 'native', manager, resolver);
  check('detectCalls leaves unknown pingly keys unresolved', detUnknown.calls.length === 1 && detUnknown.calls[0].unresolved === true);

  // 5) Disconnect kills the child; manager reports no tools.
  await manager.disconnect(serverCfg.id);
  check('disconnect -> not connected', !manager.hasReadyTools());
  check('onChange emitted states', states.length >= 2);

  console.log(failures === 0 ? '== ALL PASS ==' : `== ${failures} FAILURE(S) ==`);
  process.exitCode = failures === 0 ? 0 : 1;
}

if (require.main === module) {
  if (process.argv.includes('--test')) {
    runTest().catch((err) => { console.error(err); process.exitCode = 1; });
  } else {
    serve().catch((err) => { console.error('[fixture] fatal:', err); process.exitCode = 1; });
  }
}

module.exports = { serve, runTest, TOOLS };