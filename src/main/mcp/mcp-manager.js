'use strict';
// MCP connection lifecycle: one live SDK Client per configured server (stdio
// child process or streamable-HTTP), an aggregated tool registry, and the
// per-thread tool-catalog snapshot builder. Pure main-process module — no
// Electron imports (console logging only), so `npm run mcp:test` can drive it
// headlessly and the fixture server can reuse it.
//
// Tool names on the wire are NAMESPACED (`<server>__<tool>`) because OpenAI
// tool names must match [a-zA-Z0-9_-]{1,64} and the same tool name may exist
// on several servers. resolveKey()/findTool() map back to server + tool.
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const CONNECT_TIMEOUT_MS = 20000;
const TOOL_KEY_SEP = '__';

function log(...parts) {
  try { console.error('[mcp]', ...parts); } catch { /* never break the app */ }
}

function humanError(err) {
  if (!err) return 'Unknown error';
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

// OpenAI-safe name: lowercase, non [a-z0-9_-] -> '_', trimmed, bounded.
function sanitizeName(name) {
  const s = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return s || 'server';
}

// Stable fingerprint of a server config entry — used by syncWithConfig() to
// detect which servers changed and need a reconnect.
function specHash(s) {
  return JSON.stringify({
    name: s.name, transport: s.transport, command: s.command, args: s.args,
    env: s.env, url: s.url, headers: s.headers, enabled: s.enabled !== false,
    approvedTools: Array.isArray(s.approvedTools) ? [...s.approvedTools].sort() : null
  });
}

class McpManager {
  /**
   * @param {object} opts
   * @param {() => object} opts.getConfig — returns the live config (needs .mcp)
   * @param {(status: Array) => void} [opts.onChange] — broadcast hook for UI
   */
  constructor({ getConfig, onChange }) {
    this.getConfig = getConfig;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    // serverId -> conn { id, name, keyPrefix, transport, status, error,
    //   stderrTail, tools[], client, stdio, pid, spec }
    this.connections = new Map();
  }

  // ---------------- helpers ----------------

  _emit() {
    if (this.onChange) {
      try { this.onChange(this.listStatus()); } catch (err) { log('onChange failed:', humanError(err)); }
    }
  }

  _mcpConfig() {
    const cfg = this.getConfig();
    const mcp = (cfg && cfg.mcp) || {};
    return {
      enabled: mcp.enabled !== false,
      servers: Array.isArray(mcp.servers) ? mcp.servers : []
    };
  }

  // Unique key prefix for a server name: collisions with OTHER live servers
  // get a numeric suffix so `a__tool` never silently means the wrong server.
  _keyPrefix(name, selfId) {
    const base = sanitizeName(name);
    let prefix = base;
    let n = 2;
    for (const conn of this.connections.values()) {
      if (conn.id === selfId) continue;
      if (conn.keyPrefix === prefix) {
        prefix = `${base}_${n++}`;
      }
    }
    return prefix;
  }

  // ---------------- lifecycle ----------------

  _createTransport(server) {
    if (server.transport === 'http') {
      const url = new URL(server.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Server URL must be http(s): ${server.url}`);
      const headers = (server.headers && typeof server.headers === 'object') ? server.headers : undefined;
      const transport = new StreamableHTTPClientTransport(url, headers ? { requestInit: { headers } } : undefined);
      return { transport, stdio: false };
    }
    // stdio
    if (!server.command || !String(server.command).trim()) throw new Error('stdio server has no command');
    const env = { ...process.env };
    if (server.env && typeof server.env === 'object') {
      for (const [k, v] of Object.entries(server.env)) env[k] = String(v);
    }
    const transport = new StdioClientTransport({
      command: String(server.command),
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      env,
      stderr: 'pipe',
      cwd: server.cwd ? String(server.cwd) : undefined
    });
    return { transport, stdio: true };
  }

  async _teardown(id) {
    const conn = this.connections.get(id);
    if (!conn) return;
    this.connections.delete(id); // drop the record FIRST so a slow close can't resurrect it
    try { if (conn.client) await conn.client.close(); } catch { /* already gone */ }
    // Windows belt-and-braces: `npx …` spawns through a cmd shim, so closing
    // the stdio pipes can leave the real node process alive. Kill the tree.
    if (conn.pid) {
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill.exe', ['/PID', String(conn.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
        }
      } catch { /* already exited */ }
    }
  }

  /** Connect (or reconnect) one configured server. Never throws. */
  async connect(server) {
    const id = server.id;
    await this._teardown(id);
    const conn = {
      id,
      name: server.name,
      keyPrefix: this._keyPrefix(server.name, id),
      transport: server.transport,
      status: 'connecting',
      error: null,
      stderrTail: '',
      tools: [],
      client: null,
      stdio: null,
      pid: null,
      spec: specHash(server)
    };
    this.connections.set(id, conn);
    this._emit();
    try {
      const { transport, stdio } = this._createTransport(server);
      conn.stdio = stdio;
      const client = new Client({ name: 'pingly', version: '0.1.0' });
      const connectPromise = client.connect(transport);
      const timer = setTimeout(() => {
        try { transport.close(); } catch { /* ignore */ }
      }, CONNECT_TIMEOUT_MS);
      try { await connectPromise; } finally { clearTimeout(timer); }
      conn.client = client;
      conn.transportObj = transport;
      if (stdio && typeof transport.pid === 'number') conn.pid = transport.pid;
      if (stdio) {
        // Keep the last bit of server stderr for the UI error detail.
        transport.stderr?.on?.('data', (buf) => {
          conn.stderrTail = (conn.stderrTail + buf.toString('utf8')).slice(-2000);
        });
      }
      const listed = await client.listTools();
      const allow = Array.isArray(server.approvedTools) ? new Set(server.approvedTools) : null;
      conn.tools = (Array.isArray(listed.tools) ? listed.tools : [])
        .filter((t) => t && typeof t.name === 'string' && t.name)
        .filter((t) => !allow || allow.has(t.name))
        .map((t) => ({
          name: t.name,
          key: `${conn.keyPrefix}${TOOL_KEY_SEP}${t.name}`,
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: (t.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : { type: 'object', properties: {} }
        }));
      conn.status = 'ready';
      conn.error = null;
      log(`"${conn.name}" ready — ${conn.tools.length} tool(s)`);
    } catch (err) {
      conn.status = 'error';
      conn.error = humanError(err);
      if (conn.stderrTail) conn.error += ` — stderr: ${conn.stderrTail.trim().slice(-400)}`;
      try { if (conn.client) await conn.client.close(); } catch { /* ignore */ }
      conn.client = null;
      log(`"${conn.name}" failed:`, conn.error);
    }
    this._emit();
    return conn;
  }

  async disconnect(id) {
    await this._teardown(id);
    this._emit();
    return true;
  }

  /** Connect every enabled server from config. One bad server never blocks
   *  the others or plain chat (each connect is independently caught). */
  async init() {
    const { enabled, servers } = this._mcpConfig();
    if (!enabled) return;
    const targets = servers.filter((s) => s && s.enabled !== false);
    await Promise.allSettled(targets.map((s) => this.connect(s).catch((err) => { log('connect failed:', humanError(err)); })));
  }

  /** Reconcile live connections with config after an mcp:save. */
  async syncWithConfig() {
    const { enabled, servers } = this._mcpConfig();
    const byId = new Map(servers.map((s) => [s.id, s]));
    // Remove / disable / changed servers.
    for (const [id, conn] of [...this.connections]) {
      const cfg = byId.get(id);
      if (!cfg || cfg.enabled === false) { await this.disconnect(id); continue; }
      if (specHash(cfg) !== conn.spec) await this.connect(cfg);
    }
    // New servers.
    for (const s of servers) {
      if (s.enabled === false) continue;
      if (!this.connections.has(s.id)) await this.connect(s);
    }
    if (!enabled) {
      for (const [id] of [...this.connections]) await this.disconnect(id);
    }
    return this.listStatus();
  }

  /** Quit-time shutdown: close every client and kill any stdio tree.
   *  Synchronous best-effort — runs inside before-quit. */
  shutdownAll() {
    for (const [id] of [...this.connections]) {
      const conn = this.connections.get(id);
      try { if (conn.client) conn.client.close(); } catch { /* ignore */ }
      this.connections.delete(id);
      if (conn.pid) {
        try {
          if (process.platform === 'win32') {
            execFileSync('taskkill.exe', ['/PID', String(conn.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
          } else {
            try { process.kill(-conn.pid, 'SIGKILL'); } catch { try { process.kill(conn.pid, 'SIGKILL'); } catch { /* ignore */ } }
          }
        } catch { /* already exited */ }
      }
    }
  }

  // ---------------- registry / queries ----------------

  hasReadyTools() {
    for (const conn of this.connections.values()) {
      if (conn.status === 'ready' && conn.tools.length > 0) return true;
    }
    return false;
  }

  /** Flat list of every ready tool across servers, sorted by namespaced key. */
  allTools() {
    const out = [];
    for (const conn of this.connections.values()) {
      if (conn.status !== 'ready') continue;
      for (const t of conn.tools) {
        out.push({ key: t.key, serverId: conn.id, serverName: conn.name, name: t.name, description: t.description, inputSchema: t.inputSchema });
      }
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  /** Namespaced key -> { serverId, serverName, tool } or null. */
  resolveKey(key) {
    for (const conn of this.connections.values()) {
      if (conn.status !== 'ready') continue;
      const t = conn.tools.find((x) => x.key === key);
      if (t) return { serverId: conn.id, serverName: conn.name, tool: t.name };
    }
    return null;
  }

  /** Mode B lookup by human-readable server + tool name (case-insensitive). */
  findTool(serverName, toolName) {
    const sn = String(serverName || '').toLowerCase();
    const tn = String(toolName || '');
    for (const conn of this.connections.values()) {
      if (conn.status !== 'ready') continue;
      const nameMatches = sn
        ? conn.name.toLowerCase() === sn
        : true;
      if (!nameMatches) continue;
      const t = conn.tools.find((x) => x.name === tn) ||
        (sn ? conn.tools.find((x) => x.name.toLowerCase() === tn.toLowerCase()) : null);
      if (t) return { serverId: conn.id, serverName: conn.name, tool: t.name, key: t.key };
    }
    return null;
  }

  /** Deterministic OpenAI-style schemas for the given catalog keys (sorted by
   *  key; keys with no live tool are dropped). Byte-stable across turns as
   *  long as the server set is unchanged — prefix-cache safety. */
  getToolSchemas(keys) {
    const wanted = Array.isArray(keys) && keys.length ? new Set(keys) : null;
    return this.allTools()
      .filter((t) => !wanted || wanted.has(t.key))
      .map((t) => ({
        type: 'function',
        function: {
          name: t.key,
          description: t.description.slice(0, 500),
          parameters: t.inputSchema || { type: 'object', properties: {} }
        }
      }));
  }

  /** Snapshot source for new threads: which servers/tools exist right now. */
  buildCatalog() {
    const servers = [];
    const keys = [];
    for (const conn of this.connections.values()) {
      if (conn.status !== 'ready' || conn.tools.length === 0) continue;
      servers.push({
        name: conn.name,
        tools: conn.tools.map((t) => ({ name: t.name, key: t.key, description: t.description, inputSchema: t.inputSchema }))
      });
      for (const t of conn.tools) keys.push(t.key);
    }
    servers.sort((a, b) => (a.name < b.name ? -1 : 1));
    keys.sort();
    return { servers, keys };
  }

  /** Mode B prompt block — deterministic given buildCatalog(). Compact on
   *  purpose: 65K of context is precious. */
  buildCatalogText() {
    const { servers } = this.buildCatalog();
    if (servers.length === 0) return '';
    const lines = [
      '## Available tools',
      '',
      'You can call tools exposed by local MCP servers. To call a tool, reply with',
      'exactly one fenced block per call:',
      '',
      '```tool-call',
      '{"server":"<server name>","tool":"<tool name>","args":{...}}',
      '```',
      '',
      'Rules:',
      '- One call per block; several blocks = several calls in one reply.',
      '- Each result comes back in the next message as "[Tool result: <server>.<tool>]".',
      '- Use the results to continue your answer — never invent results.',
      '- Call a tool only when you actually need one; answer directly otherwise.',
      '',
      'Servers and tools:',
      ''
    ];
    for (const s of servers) {
      lines.push(`- ${s.name}`);
      for (const t of s.tools) {
        const params = Object.entries((t.inputSchema && t.inputSchema.properties) || {})
          .map(([k, v]) => `${k}: ${(v && v.type) || 'any'}`)
          .join(', ');
        const desc = String(t.description || '').split('\n')[0].slice(0, 120);
        lines.push(`  - ${t.name}(${params})${desc ? ` — ${desc}` : ''}`);
      }
    }
    return lines.join('\n');
  }

  /** Live status for the Settings UI + mcp:state broadcasts. */
  listStatus() {
    const { servers } = this._mcpConfig();
    const out = [];
    for (const s of servers) {
      const conn = this.connections.get(s.id);
      out.push({
        id: s.id,
        name: s.name,
        transport: s.transport,
        command: s.transport === 'stdio' ? `${s.command} ${(Array.isArray(s.args) ? s.args : []).join(' ')}`.trim() : (s.url || ''),
        enabled: s.enabled !== false,
        approvedTools: Array.isArray(s.approvedTools) ? s.approvedTools : null,
        status: conn ? conn.status : 'offline',
        error: conn ? conn.error : null,
        toolCount: conn && conn.status === 'ready' ? conn.tools.length : 0,
        tools: conn && conn.status === 'ready'
          ? conn.tools.map((t) => ({ name: t.name, key: t.key, description: t.description }))
          : []
      });
    }
    return out;
  }

  /** Raw SDK callTool — the executor adds timeout/size caps around this. */
  async callTool(serverId, toolName, args) {
    const conn = this.connections.get(serverId);
    if (!conn || conn.status !== 'ready' || !conn.client) {
      throw new Error(`MCP server "${(conn && conn.name) || serverId}" is not connected`);
    }
    return conn.client.callTool({ name: toolName, arguments: args && typeof args === 'object' ? args : {} });
  }
}

module.exports = { McpManager, sanitizeName, specHash, TOOL_KEY_SEP };