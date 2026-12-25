'use strict';
// Preload bridge: exposes ONLY a narrow, explicitly whitelisted API on
// window.pingly. Runs sandboxed (no Node APIs); contextIsolation is on.
const { contextBridge, ipcRenderer } = require('electron');

const INVOKE_CHANNELS = new Set([
  'config:get', 'config:set',
  'threads:list', 'threads:get', 'threads:create', 'threads:rename', 'threads:delete', 'threads:search', 'threads:upgradeTools', 'threads:setWebSearch', 'threads:compact',
  'messages:delete', 'messages:resend',
  'attachments:save', 'attachments:getDataUrl', 'attachments:setInclude',
  'dialog:pick', 'dialog:pickLauncher',
  'chat:send', 'chat:cancel',
  'server:status', 'server:start', 'server:stop', 'server:listModels',
  'models:switch',
  'mcp:list', 'mcp:save', 'mcp:test-tool', 'mcp:probe', 'mcp:listDrives',
  'app:openExternal',
  'clipboard:readText', 'clipboard:writeText', 'files:saveAs'
]);

const EVENT_CHANNELS = {
  onDelta: 'chat:delta',
  onMetrics: 'chat:metrics',
  onDone: 'chat:done',
  onToolActivity: 'chat:toolActivity',
  onPreviewFile: 'preview:openFile',
  onServerState: 'server:state',
  onMcpState: 'mcp:state',
  onThreadsUpdated: 'threads:updated'
};

function invoke(channel, payload) {
  if (!INVOKE_CHANNELS.has(channel)) {
    return Promise.resolve({ ok: false, error: `Blocked IPC channel: ${channel}` });
  }
  return ipcRenderer.invoke(channel, payload);
}

function subscribe(eventKey, callback) {
  const channel = EVENT_CHANNELS[eventKey];
  if (!channel || typeof callback !== 'function') {
    throw new Error('Invalid subscription');
  }
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('pingly', {
  config: {
    get: () => invoke('config:get'),
    set: (patch) => invoke('config:set', patch)
  },
  threads: {
    list: () => invoke('threads:list'),
    get: (id) => invoke('threads:get', { id }),
    create: (title) => invoke('threads:create', { title }),
    rename: (id, title) => invoke('threads:rename', { id, title }),
    remove: (id) => invoke('threads:delete', { id }),
    search: (query) => invoke('threads:search', { query }),
    // Additively adds tools that became available after the thread was created.
    upgradeTools: (id) => invoke('threads:upgradeTools', { id }),
    // Per-conversation web-search toggle (🌐): adds/removes the built-in
    // web_search tool in this thread's frozen catalog.
    setWebSearch: (id, enabled) => invoke('threads:setWebSearch', { id, enabled }),
    // Drops/summarizes the oldest turns so the thread fits its context window.
    // force=true is the bypass: compact with extra headroom even when the
    // estimator says everything fits (the server's counter may disagree).
    compact: (id, mode, force) => invoke('threads:compact', { id, mode, force }),
    onUpdated: (cb) => subscribe('onThreadsUpdated', cb)
  },
  messages: {
    remove: (threadId, messageId) => invoke('messages:delete', { threadId, messageId }),
    resend: (threadId, messageId) => invoke('messages:resend', { threadId, messageId })
  },
  attachments: {
    // file: { name, mime, data: ArrayBuffer }
    save: (threadId, file) => invoke('attachments:save', {
      threadId, name: file.name, mime: file.mime, data: file.data
    }),
    getDataUrl: (threadId, relPath, mime) => invoke('attachments:getDataUrl', { threadId, relPath, mime }),
    setInclude: (threadId, messageId, attachmentId, include) =>
      invoke('attachments:setInclude', { threadId, messageId, attachmentId, include })
  },
  dialog: {
    pick: (threadId) => invoke('dialog:pick', { threadId }),
    pickLauncher: () => invoke('dialog:pickLauncher')
  },
  chat: {
    send: (payload) => invoke('chat:send', payload),
    cancel: (threadId) => invoke('chat:cancel', { threadId }),
    onDelta: (cb) => subscribe('onDelta', cb),
    onMetrics: (cb) => subscribe('onMetrics', cb),
    onDone: (cb) => subscribe('onDone', cb),
    onToolActivity: (cb) => subscribe('onToolActivity', cb),
    // The assistant opened a file in the preview pane via pingly.preview_file.
    onPreviewFile: (cb) => subscribe('onPreviewFile', cb)
  },
  mcp: {
    list: () => invoke('mcp:list'),
    save: (mcpConfig) => invoke('mcp:save', { mcp: mcpConfig }),
    testTool: (serverId, toolName, args) => invoke('mcp:test-tool', { serverId, toolName, args }),
    probe: () => invoke('mcp:probe'),
    listDrives: () => invoke('mcp:listDrives'),
    onState: (cb) => subscribe('onMcpState', cb)
  },
  server: {
    status: () => invoke('server:status'),
    start: () => invoke('server:start'),
    stop: () => invoke('server:stop'),
    listModels: (baseUrl, apiKey) => invoke('server:listModels', { baseUrl, apiKey }),
    onState: (cb) => subscribe('onServerState', cb)
  },
  models: {
    switchTo: (profileId) => invoke('models:switch', { profileId })
  },
  app: {
    openExternal: (url) => invoke('app:openExternal', { url })
  },
  clipboard: {
    readText: () => invoke('clipboard:readText'),
    writeText: (text) => invoke('clipboard:writeText', { text })
  },
  files: {
    saveAs: (name, text) => invoke('files:saveAs', { name, text })
  }
});