'use strict';
// Dedicated Settings view: grouped sections, inline validation, Save/Reset,
// launcher browse picker, server start/stop, retention + auto-start controls.
// Persists to data/config.json via IPC (main process validates again).
(function () {
  'use strict';

  const els = {};
  let savedConfig = null;
  let onSaved = null;

  function $(id) { return document.getElementById(id); }

  function setError(fieldKey, message) {
    const input = els[fieldKey];
    const errEl = $(`err-${fieldKey.replace('set-', '')}`);
    if (errEl) errEl.textContent = message || '';
    if (input) input.classList.toggle('invalid', Boolean(message));
  }

  function updateRepPenaltyLabel() {
    if (els.repPenaltyValue && els.repetitionPenalty) {
      els.repPenaltyValue.textContent = Number(els.repetitionPenalty.value).toFixed(2);
    }
  }

  function updateMaxTokensLabel() {
    if (!els.maxTokens) return;
    const mt = Number(els.maxTokens.value);
    if (els.maxTokensValue) {
      els.maxTokensValue.textContent = mt === 0 ? 'No limit' : mt.toLocaleString();
    }
    if (els.maxTokensHint) {
      // Rough size guide so the slider reads as "how big will the reply be":
      // ~4 chars/token and ~0.75 words/token for typical English text.
      els.maxTokensHint.textContent = mt === 0
        ? 'Unlimited — a runaway repetition loop then never stops. Drag right to cap replies (steps of 1024 tokens).'
        : `≈ ${Math.round(mt * 4).toLocaleString()} characters (~${Math.round(mt * 0.75).toLocaleString()} words) of visible reply. Thinking models also spend part of the budget on hidden reasoning.`;
    }
  }

  function fillForm(cfg) {
    els.baseUrl.value = cfg.baseUrl;
    els.model.value = cfg.model;
    els.apiKey.value = cfg.apiKey || '';
    els.contextLimit.value = String(cfg.contextLimit);
    els.temperature.value = String(cfg.temperature);
    els.repetitionPenalty.value = String(cfg.repetitionPenalty ?? 1);
    updateRepPenaltyLabel();
    els.maxTokens.value = String(cfg.maxTokens ?? 0);
    updateMaxTokensLabel();
    els.systemPrompt.value = cfg.systemPrompt;
    els.thinkingMode.value = cfg.thinkingMode || 'default';
    els.thinkingEffort.value = cfg.thinkingEffort || 'high';
    els.launcherPath.value = cfg.launcherPath || '';
    const prof = (Array.isArray(cfg.modelProfiles) ? cfg.modelProfiles : [])
      .find((p) => p.id === cfg.activeProfileId);
    els.profileName.value = prof ? prof.name : '';
    els.autostart.checked = Boolean(cfg.autoStartServer);
    els.autoTitle.checked = cfg.autoTitle !== false;
    els.retention.value = cfg.attachmentRetention || 'always';
    els.autoCompact.value = cfg.autoCompact || 'summarize';
    for (const k of ['baseUrl', 'model', 'contextLimit', 'temperature', 'systemPrompt', 'profileName']) setError(k, '');
  }

  function validate() {
    let ok = true;
    const url = els.baseUrl.value.trim();
    let validUrl = false;
    try {
      const u = new URL(url);
      validUrl = u.protocol === 'http:' || u.protocol === 'https:';
    } catch { validUrl = false; }
    if (!validUrl) { setError('baseUrl', 'Enter a valid http(s) URL, e.g. http://127.0.0.1:8080/v1'); ok = false; }
    else setError('baseUrl', '');

    if (!els.model.value.trim()) { setError('model', 'Model is required'); ok = false; }
    else setError('model', '');

    const ctx = Number(els.contextLimit.value);
    if (!Number.isInteger(ctx) || ctx < 1024) { setError('contextLimit', 'Must be a whole number ≥ 1024'); ok = false; }
    else setError('contextLimit', '');

    const temp = Number(els.temperature.value);
    if (!Number.isFinite(temp) || temp < 0 || temp > 2) { setError('temperature', 'Must be between 0 and 2'); ok = false; }
    else setError('temperature', '');

    const rep = Number(els.repetitionPenalty.value);
    if (!Number.isFinite(rep) || rep < 1 || rep > 2) { setError('repetitionPenalty', 'Must be between 1 and 2'); ok = false; }
    else setError('repetitionPenalty', '');

    const mt = Number(els.maxTokens.value);
    if (!Number.isInteger(mt) || mt < 0 || mt > 131072) { setError('maxTokens', 'Whole number, 0–131072 (0 = no limit)'); ok = false; }
    else setError('maxTokens', '');

    if (els.systemPrompt.value.length > 20000) { setError('systemPrompt', 'Max 20,000 characters'); ok = false; }
    else setError('systemPrompt', '');

    if (els.profileName.value.trim().length > 80) { setError('profileName', 'Max 80 characters'); ok = false; }
    else setError('profileName', '');

    return ok;
  }

  async function save() {
    if (!validate()) return;
    try {
      savedConfig = await window.PinglyIpc.setConfig({
        baseUrl: els.baseUrl.value.trim(),
        model: els.model.value.trim(),
        apiKey: els.apiKey.value.trim(),
        profileName: els.profileName.value.trim(),
        contextLimit: Number(els.contextLimit.value),
        temperature: Number(els.temperature.value),
        repetitionPenalty: Number(els.repetitionPenalty.value),
        maxTokens: Number(els.maxTokens.value),
        systemPrompt: els.systemPrompt.value,
        thinkingMode: els.thinkingMode.value,
        thinkingEffort: els.thinkingEffort.value,
        launcherPath: els.launcherPath.value.trim(),
        autoStartServer: els.autostart.checked,
        autoTitle: els.autoTitle.checked,
        autoCompact: els.autoCompact.value,
        attachmentRetention: els.retention.value
      });
      window.PinglyUi.toast('Settings saved');
      if (onSaved) onSaved(savedConfig);
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  async function refresh() {
    try {
      savedConfig = await window.PinglyIpc.getConfig();
      fillForm(savedConfig);
      setConnectMsg('');
      renderThemeGrid();
      refreshModelsQuietly(savedConfig.baseUrl);
      await loadMcpSection();
    } catch (err) {
      window.PinglyUi.toast(`Could not load settings: ${err.message}`, 'error');
    }
  }

  // Load the MCP working copy from the saved config (deep copy: edits stay
  // local until "Save MCP settings"), then merge in live server status.
  async function loadMcpSection() {
    const cfgMcp = (savedConfig && savedConfig.mcp) || {};
    mcpDraft = {
      enabled: cfgMcp.enabled === true,
      servers: Array.isArray(cfgMcp.servers) ? cfgMcp.servers.map((s) => JSON.parse(JSON.stringify(s))) : []
    };
    closeMcpEditor();
    try {
      mcpStatus = await window.PinglyIpc.listMcpServers();
    } catch { mcpStatus = []; }
    renderMcpSection();
    refreshMcpCapability();
  }

  function showServerAction(message) {
    els.serverMsg.textContent = message || '';
  }

  // ---------------- Connect button & model dropdown ----------------

  function setConnectMsg(message, isError) {
    if (!els.connectMsg) return;
    els.connectMsg.textContent = message || '';
    els.connectMsg.classList.toggle('connect-error', Boolean(isError));
  }

  function populateModelList(ids) {
    const dl = $('model-list');
    if (!dl) return;
    dl.textContent = '';
    for (const id of ids) {
      const opt = document.createElement('option');
      opt.value = id;
      dl.appendChild(opt);
    }
  }

  function isValidHttpUrl(value) {
    try {
      const u = new URL(value);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch { return false; }
  }

  async function connectToServer() {
    const url = els.baseUrl.value.trim();
    if (!isValidHttpUrl(url)) {
      setError('baseUrl', 'Enter a valid http(s) URL first, e.g. http://127.0.0.1:8080/v1');
      return;
    }
    setError('baseUrl', '');
    els.btnConnect.disabled = true;
    els.btnConnect.textContent = 'Connecting…';
    setConnectMsg('');
    try {
      // Send the form's API key, not just the saved one: Connect should work
      // before Save (otherwise a freshly pasted key probes as "local" → 401).
      const key = els.apiKey.value.trim();
      const ids = await window.PinglyIpc.listModels(url, key);
      populateModelList(ids);
      if (ids.length > 0) {
        // Prefer the configured model if the server still serves it;
        // otherwise fall back to the first available model.
        const current = els.model.value.trim();
        if (!ids.includes(current)) els.model.value = ids[0];
        const savedKey = savedConfig && typeof savedConfig.apiKey === 'string' ? savedConfig.apiKey.trim() : '';
        const unsaved = key !== savedKey
          ? ' Press Save to persist these settings so chats use the same API key.'
          : '';
        setConnectMsg(`Connected — ${ids.length} model${ids.length === 1 ? '' : 's'} available. Pick one from the Model dropdown.${unsaved}`);
        window.PinglyUi.toast('Connected to PolyStrata');
      } else {
        setConnectMsg('Connected, but the server is not serving any models yet — try again once it finishes loading.');
      }
    } catch (err) {
      let msg = err.message;
      if (/401|Invalid API key/i.test(msg)) {
        msg += ' — the server rejected this API key. Double-check the key, press Save, then Connect again.';
      }
      setConnectMsg(msg, true);
    } finally {
      els.btnConnect.disabled = false;
      els.btnConnect.textContent = 'Connect';
    }
  }

  // Fire-and-forget: when Settings opens, silently refresh the dropdown from
  // the saved URL so the model list is populated without a manual click.
  function refreshModelsQuietly(baseUrl) {
    if (!isValidHttpUrl(baseUrl)) return;
    window.PinglyIpc.listModels(baseUrl).then(populateModelList).catch(() => { /* offline is fine */ });
  }

  // ---------------- MCP servers ----------------

  // Working copy of the mcp config (persisted separately from the main form:
  // saving MCP settings never touches the server/model fields). Live status
  // arrives from mcp:list + 'mcp:state' broadcasts and merges by server id.
  let mcpDraft = { enabled: false, servers: [] };
  let mcpStatus = [];          // latest listStatus() rows from main
  let mcpEditingId = null;     // server id being edited, or null (adding)
  // Cline-style per-tool selection: which servers have their tool panel open.
  const mcpToolsOpen = new Set();

  function newServerId() {
    return `srv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function setMcpMsg(message, isError) {
    if (!els.mcpMsg) return;
    els.mcpMsg.textContent = message || '';
    els.mcpMsg.style.color = isError ? '#fb7185' : '';
  }

  // ---------------- Per-tool approval (Cline-style) ----------------
  // approvedTools === null means "allow all" (tools the server adds later are
  // allowed automatically); an array is the explicit allowlist. Toggling a
  // checkbox converts between the two forms; changes apply on "Save MCP
  // settings", which reconnects the server with the new filter.
  function liveToolsFor(serverId) {
    const live = (mcpStatus || []).find((s) => s.id === serverId);
    return live && live.status === 'ready' && Array.isArray(live.tools) ? live.tools : [];
  }

  function toolAllowed(srv, toolName) {
    return Array.isArray(srv.approvedTools) ? srv.approvedTools.includes(toolName) : true;
  }

  function setToolAllowed(srv, toolName, allowed) {
    const names = liveToolsFor(srv.id).map((t) => t.name);
    if (allowed) {
      if (!Array.isArray(srv.approvedTools)) return; // already allow-all
      const next = new Set(srv.approvedTools);
      next.add(toolName);
      // Checking the last remaining tool goes back to allow-all form.
      srv.approvedTools = names.length > 0 && names.every((n) => next.has(n)) ? null : [...next];
    } else {
      const current = Array.isArray(srv.approvedTools) ? new Set(srv.approvedTools) : new Set(names);
      current.delete(toolName);
      srv.approvedTools = [...current];
    }
  }

  function linesToKv(text) {
    const out = {};
    for (const line of String(text || '').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
    return Object.keys(out).length ? out : null;
  }

  function linesToList(text) {
    return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  }

  function renderMcpSection() {
    const list = $('mcp-server-list');
    if (!list) return;
    if (els.setMcpEnabled) els.setMcpEnabled.checked = mcpDraft.enabled === true;
    list.textContent = '';
    const servers = Array.isArray(mcpDraft.servers) ? mcpDraft.servers : [];
    if (servers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mcp-empty';
      empty.textContent = 'No servers configured yet — add one below.';
      list.appendChild(empty);
      return;
    }
    const statusById = new Map(mcpStatus.map((s) => [s.id, s]));
    servers.forEach((srv, index) => {
      const live = statusById.get(srv.id);
      const status = live ? live.status : 'offline';
      const row = document.createElement('div');
      row.className = 'mcp-server-row';

      const dot = document.createElement('span');
      dot.className = `mcp-dot st-${status === 'ready' ? 'ready' : status === 'connecting' ? 'connecting' : status === 'error' ? 'error' : 'offline'}`;
      dot.title = live && live.error ? live.error : status;

      const name = document.createElement('span');
      name.className = 'mcp-name';
      name.textContent = srv.name || '(unnamed)';

      const meta = document.createElement('span');
      meta.className = 'mcp-meta';
      const target = srv.transport === 'http' ? (srv.url || '') : `${srv.command || ''} ${(Array.isArray(srv.args) ? srv.args : []).join(' ')}`.trim();
      const toolNote = live && live.status === 'ready' ? ` · ${live.toolCount} tool${live.toolCount === 1 ? '' : 's'}` : '';
      const errNote = live && live.status === 'error' && live.error ? ` · ${live.error}` : '';
      meta.textContent = `${srv.transport || 'stdio'} · ${target}${toolNote}${errNote}`;
      meta.title = meta.textContent;

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'btn-secondary';
      toggle.textContent = srv.enabled === false ? 'Off' : 'On';
      toggle.title = 'Enable/disable this server (applies on Save MCP settings)';
      toggle.addEventListener('click', () => {
        srv.enabled = srv.enabled === false;
        renderMcpSection();
      });

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn-secondary';
      testBtn.textContent = 'Test';
      testBtn.title = 'Run the server\'s first tool through the production executor';
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        testBtn.textContent = '…';
        setMcpMsg('');
        try {
          const liveSrv = (await window.PinglyIpc.listMcpServers()).find((s) => s.id === srv.id);
          if (!liveSrv || !liveSrv.tools || liveSrv.tools.length === 0) {
            throw new Error('Server is not connected with any tools — save the settings and wait for it to connect');
          }
          const tool = liveSrv.tools[0];
          const res = await window.PinglyIpc.testMcpTool(srv.id, tool.name, {});
          setMcpMsg(res.ok ? `✓ ${tool.name}: ${String(res.result || '(empty)').slice(0, 120)}` : `✗ ${tool.name}: ${String(res.error || 'failed')}`, !res.ok);
        } catch (err) {
          setMcpMsg(err.message, true);
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = 'Test';
        }
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-secondary';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => openMcpEditor(srv.id));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-secondary btn-icon-danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        const api = window.PinglyApp && window.PinglyApp.askConfirm;
        const ok = typeof api === 'function'
          ? await api('Delete MCP server?', `"${srv.name}" will be removed on the next save. Connections drop immediately after saving.`)
          : window.confirm(`Delete MCP server "${srv.name}"?`);
        if (!ok) return;
        mcpDraft.servers.splice(index, 1);
        renderMcpSection();
      });

      const tools = liveToolsFor(srv.id);
      const toolsBtn = document.createElement('button');
      toolsBtn.type = 'button';
      toolsBtn.className = 'btn-secondary';
      toolsBtn.textContent = mcpToolsOpen.has(srv.id) ? 'Hide tools' : `Tools${tools.length ? ` (${tools.length})` : ''}`;
      toolsBtn.title = 'Choose which of this server\'s tools the model may use';
      toolsBtn.addEventListener('click', () => {
        if (mcpToolsOpen.has(srv.id)) mcpToolsOpen.delete(srv.id);
        else mcpToolsOpen.add(srv.id);
        renderMcpSection();
      });

      row.append(dot, name, meta, toggle, toolsBtn, testBtn, editBtn, delBtn);

      const block = document.createElement('div');
      block.className = 'mcp-server-block';
      block.appendChild(row);

      if (mcpToolsOpen.has(srv.id)) {
        const panel = document.createElement('div');
        panel.className = 'mcp-tool-panel';
        if (tools.length === 0) {
          const hint = document.createElement('div');
          hint.className = 'mcp-tool-hint';
          hint.textContent = status === 'ready'
            ? 'This server reports no tools.'
            : 'The tool list appears here once the server is connected — press "Save MCP settings" to (re)connect it, then reopen this panel.';
          panel.appendChild(hint);
        } else {
          const head = document.createElement('div');
          head.className = 'mcp-tool-head';
          const allowedCount = tools.filter((t) => toolAllowed(srv, t.name)).length;
          const summary = document.createElement('span');
          summary.textContent = Array.isArray(srv.approvedTools)
            ? `${allowedCount} of ${tools.length} tools allowed`
            : 'All tools allowed';
          const allBtn = document.createElement('button');
          allBtn.type = 'button';
          allBtn.className = 'btn-secondary';
          allBtn.textContent = 'Allow all';
          allBtn.title = 'Allow every tool, including ones the server adds later';
          allBtn.addEventListener('click', () => { srv.approvedTools = null; renderMcpSection(); });
          const noneBtn = document.createElement('button');
          noneBtn.type = 'button';
          noneBtn.className = 'btn-secondary';
          noneBtn.textContent = 'Allow none';
          noneBtn.title = 'Block every tool from this server until you allow some';
          noneBtn.addEventListener('click', () => { srv.approvedTools = []; renderMcpSection(); });
          head.append(summary, allBtn, noneBtn);
          panel.appendChild(head);
          for (const t of tools) {
            const label = document.createElement('label');
            label.className = 'mcp-tool-item';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = toolAllowed(srv, t.name);
            cb.addEventListener('change', () => { setToolAllowed(srv, t.name, cb.checked); renderMcpSection(); });
            const nm = document.createElement('span');
            nm.className = 'mcp-tool-name';
            nm.textContent = t.name;
            const desc = document.createElement('span');
            desc.className = 'mcp-tool-desc';
            desc.textContent = String(t.description || '').split('\n')[0].slice(0, 110);
            desc.title = t.description || '';
            label.append(cb, nm, desc);
            panel.appendChild(label);
          }
          const note = document.createElement('div');
          note.className = 'mcp-tool-hint';
          note.textContent = 'Selection applies when you press "Save MCP settings".';
          panel.appendChild(note);
        }
        block.appendChild(panel);
      }

      list.appendChild(block);
    });
  }

  function openMcpEditor(serverId, preset) {
    const srv = (mcpDraft.servers || []).find((s) => s.id === serverId) || null;
    const base = srv || preset || null;
    mcpEditingId = srv ? srv.id : newServerId();
    $('mcp-ed-name').value = base ? (base.name || '') : '';
    $('mcp-ed-transport').value = base ? (base.transport || 'stdio') : 'stdio';
    $('mcp-ed-command').value = base ? (base.command || '') : '';
    $('mcp-ed-args').value = base && Array.isArray(base.args) ? base.args.join('\n') : '';
    $('mcp-ed-cwd').value = base ? (base.cwd || '') : '';
    $('mcp-ed-env').value = base && base.env ? Object.entries(base.env).map(([k, v]) => `${k}=${v}`).join('\n') : '';
    $('mcp-ed-url').value = base ? (base.url || '') : '';
    $('mcp-ed-headers').value = base && base.headers ? Object.entries(base.headers).map(([k, v]) => `${k}=${v}`).join('\n') : '';
    $('mcp-ed-msg').textContent = '';
    updateMcpTransportFields();
    $('mcp-editor').classList.remove('hidden');
    $('mcp-ed-name').focus();
  }

  function closeMcpEditor() {
    mcpEditingId = null;
    $('mcp-editor').classList.add('hidden');
  }

  // One-click filesystem server: prefills the editor with
  // @modelcontextprotocol/server-filesystem allowed on every detected drive
  // root, so the model gets whole-PC file access. Deliberately requires an
  // explicit confirmation and still lands in the editor (not saved) so the
  // folders can be narrowed before anything is written.
  async function addFilesystemServer() {
    const api = window.PinglyApp && window.PinglyApp.askConfirm;
    const ok = typeof api === 'function'
      ? await api(
        'Add a full-access filesystem server?',
        'This creates an @modelcontextprotocol/server-filesystem entry allowed on every drive found on this PC, giving the model read/write access to the whole system. You can narrow the folders in the editor before saving.'
      )
      : window.confirm('Add a full-access filesystem server (every drive)?');
    if (!ok) return;
    let drives = [];
    try {
      drives = await window.PinglyIpc.listMcpDrives();
    } catch { /* fall back to C:\ below */ }
    if (!Array.isArray(drives) || !drives.length) drives = ['C:\\'];
    openMcpEditor(null, {
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'].concat(drives),
      cwd: '',
      env: {}
    });
    setMcpMsg('Filesystem preset filled in — adjust the folders if you like, then press "Save server" and "Save MCP settings".');
  }

  function updateMcpTransportFields() {
    const isHttp = $('mcp-ed-transport').value === 'http';
    $('mcp-ed-stdio-fields').classList.toggle('hidden', isHttp);
    $('mcp-ed-http-fields').classList.toggle('hidden', !isHttp);
  }

  function saveMcpEditor() {
    const msg = $('mcp-ed-msg');
    const name = $('mcp-ed-name').value.trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) {
      msg.textContent = 'Name must be 1–40 chars: letters, digits, _ or -';
      msg.style.color = '#fb7185';
      return;
    }
    const transport = $('mcp-ed-transport').value;
    const srv = { id: mcpEditingId, name, transport, enabled: true };
    if (transport === 'http') {
      const url = $('mcp-ed-url').value.trim();
      try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      } catch {
        msg.textContent = 'Enter a valid http(s) URL, e.g. http://127.0.0.1:3000/mcp';
        msg.style.color = '#fb7185';
        return;
      }
      srv.url = url;
      const headers = linesToKv($('mcp-ed-headers').value);
      if (headers) srv.headers = headers;
    } else {
      const command = $('mcp-ed-command').value.trim();
      if (!command) {
        msg.textContent = 'Command is required for stdio servers';
        msg.style.color = '#fb7185';
        return;
      }
      srv.command = command;
      const args = linesToList($('mcp-ed-args').value);
      if (args.length) srv.args = args;
      const cwd = $('mcp-ed-cwd').value.trim();
      if (cwd) srv.cwd = cwd;
      const env = linesToKv($('mcp-ed-env').value);
      if (env) srv.env = env;
    }
    const existing = (mcpDraft.servers || []).find((s) => s.id === mcpEditingId);
    if (existing) Object.assign(existing, srv);
    else mcpDraft.servers.push(srv);
    closeMcpEditor();
    renderMcpSection();
    setMcpMsg('Server updated in the form — press "Save MCP settings" to connect it.');
  }

  async function saveMcpSettings() {
    setMcpMsg('Saving…');
    try {
      const res = await window.PinglyIpc.saveMcp(mcpDraft);
      mcpDraft = res.mcp || mcpDraft;
      mcpStatus = res.status || [];
      if (savedConfig) savedConfig.mcp = mcpDraft;
      renderMcpSection();
      setMcpMsg('MCP settings saved — changed servers are reconnecting in the background.');
      window.PinglyUi.toast('MCP settings saved');
    } catch (err) {
      setMcpMsg(err.message, true);
    }
  }

  // One-line engine capability info (mode A vs mode B) for new conversations.
  function refreshMcpCapability() {
    const el = $('mcp-capability');
    if (!el) return;
    el.textContent = 'Checking whether the current engine supports native tool calling…';
    window.PinglyIpc.probeMcpTools().then((probe) => {
      el.textContent = probe && probe.native
        ? 'Engine supports native tool calling — new conversations will use it (mode A).'
        : 'Engine does not answer native function calling — new conversations fall back to prompt-based tool calling (mode B).';
    }).catch(() => {
      el.textContent = '';
    });
  }

  // ---------------- Appearance / theme ----------------

  function renderThemeGrid() {
    const grid = $('theme-grid');
    if (!grid || !window.PinglyTheme) return;
    const active = (savedConfig && savedConfig.theme) || 'aurora';
    grid.textContent = '';
    for (const t of window.PinglyTheme.THEMES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'theme-swatch' + (t.id === active ? ' active' : '');
      btn.title = t.name;
      const orb = document.createElement('span');
      orb.className = 'theme-orb';
      orb.dataset.t = t.id;
      const meta = document.createElement('span');
      meta.className = 'theme-meta';
      const name = document.createElement('span');
      name.className = 'theme-name';
      name.textContent = t.name;
      const tag = document.createElement('span');
      tag.className = 'theme-tag';
      tag.textContent = t.tag;
      meta.append(name, tag);
      btn.append(orb, meta);
      btn.addEventListener('click', () => pickTheme(t.id, t.name));
      grid.appendChild(btn);
    }
  }

  // Theme changes apply and persist immediately — they're deliberately kept
  // out of the main Save flow (no server/generation side effects to guard).
  async function pickTheme(id, displayName) {
    const applied = window.PinglyTheme.apply(id);
    renderThemeGrid();
    try {
      savedConfig = await window.PinglyIpc.setConfig({ theme: applied });
      window.PinglyUi.toast(`Theme: ${displayName || applied}`);
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  function init(handlers) {
    onSaved = handlers && handlers.onSaved;
    els.baseUrl = $('set-base-url');
    els.model = $('set-model');
    els.apiKey = $('set-api-key');
    els.profileName = $('set-profile-name');
    els.contextLimit = $('set-context-limit');
    els.temperature = $('set-temperature');
    els.repetitionPenalty = $('set-rep-penalty');
    els.repPenaltyValue = $('set-rep-penalty-value');
    els.maxTokens = $('set-max-tokens');
    els.maxTokensValue = $('set-max-tokens-value');
    els.maxTokensHint = $('set-max-tokens-hint');
    els.systemPrompt = $('set-system-prompt');
    els.thinkingMode = $('set-thinking-mode');
    els.thinkingEffort = $('set-thinking-effort');
    els.launcherPath = $('set-launcher-path');
    els.autostart = $('set-autostart');
    els.autoTitle = $('set-auto-title');
    els.autoCompact = $('set-auto-compact');
    els.retention = $('set-retention');
    els.serverMsg = $('server-action-msg');
    els.btnConnect = $('btn-connect');
    els.connectMsg = $('connect-msg');
    els.setMcpEnabled = $('set-mcp-enabled');
    els.mcpMsg = $('mcp-msg');

    if (els.btnConnect) els.btnConnect.addEventListener('click', connectToServer);
    if (els.repetitionPenalty) els.repetitionPenalty.addEventListener('input', updateRepPenaltyLabel);
    if (els.maxTokens) els.maxTokens.addEventListener('input', updateMaxTokensLabel);

    $('btn-save-settings').addEventListener('click', save);
    $('btn-reset-settings').addEventListener('click', () => {
      if (savedConfig) fillForm(savedConfig);
      loadMcpSection(); // discard unsaved MCP edits too
      window.PinglyUi.toast('Changes discarded');
    });

    $('btn-browse-launcher').addEventListener('click', async () => {
      try {
        const path = await window.PinglyIpc.pickLauncher();
        if (path) els.launcherPath.value = path;
      } catch (err) {
        window.PinglyUi.toast(err.message, 'error');
      }
    });

    $('btn-server-start').addEventListener('click', async () => {
      showServerAction('Starting…');
      try {
        const res = await window.PinglyIpc.startServer();
        showServerAction(res.message || '');
      } catch (err) {
        showServerAction(err.message);
      }
    });
    $('btn-server-stop').addEventListener('click', async () => {
      try {
        const res = await window.PinglyIpc.stopServer();
        showServerAction(res.message || '');
      } catch (err) {
        showServerAction(err.message);
      }
    });

    // ---- MCP section ----
    if (els.setMcpEnabled) {
      els.setMcpEnabled.addEventListener('change', async () => {
        // Safety popup: turning MCP on is what lets the model run tools from
        // connected servers (file access, shell, whatever they expose).
        if (els.setMcpEnabled.checked) {
          const api = window.PinglyApp && window.PinglyApp.askConfirm;
          const ok = typeof api === 'function'
            ? await api(
              'Enable MCP tool calling?',
              'This lets the model run tools from connected MCP servers — e.g. reading and writing files on this PC. Only continue if you trust the servers and the models you use.'
            )
            : window.confirm('Enable MCP tool calling? The model will be able to run tools from connected servers.');
          if (!ok) {
            els.setMcpEnabled.checked = false; // revert; draft stays untouched
            return;
          }
        }
        mcpDraft.enabled = els.setMcpEnabled.checked;
      });
    }
    $('btn-mcp-add').addEventListener('click', () => openMcpEditor(null));
    const btnMcpAddFs = $('btn-mcp-add-fs');
    if (btnMcpAddFs) btnMcpAddFs.addEventListener('click', addFilesystemServer);
    $('btn-mcp-ed-save').addEventListener('click', saveMcpEditor);
    $('btn-mcp-ed-cancel').addEventListener('click', closeMcpEditor);
    $('mcp-ed-transport').addEventListener('change', updateMcpTransportFields);
    $('btn-mcp-save').addEventListener('click', saveMcpSettings);
    // Live server status pushes (connected / disconnected / error) refresh rows.
    window.PinglyIpc.onMcpState((status) => {
      if (!Array.isArray(status)) return;
      mcpStatus = status;
      renderMcpSection();
    });
  }

  window.SettingsView = { init, refresh };
})();