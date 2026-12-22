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
    els.retention.value = cfg.attachmentRetention || 'always';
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
      refreshModelsQuietly(savedConfig.baseUrl);
    } catch (err) {
      window.PinglyUi.toast(`Could not load settings: ${err.message}`, 'error');
    }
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
    els.retention = $('set-retention');
    els.serverMsg = $('server-action-msg');
    els.btnConnect = $('btn-connect');
    els.connectMsg = $('connect-msg');

    if (els.btnConnect) els.btnConnect.addEventListener('click', connectToServer);
    if (els.repetitionPenalty) els.repetitionPenalty.addEventListener('input', updateRepPenaltyLabel);
    if (els.maxTokens) els.maxTokens.addEventListener('input', updateMaxTokensLabel);

    $('btn-save-settings').addEventListener('click', save);
    $('btn-reset-settings').addEventListener('click', () => {
      if (savedConfig) fillForm(savedConfig);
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
  }

  window.SettingsView = { init, refresh };
})();