'use strict';
// Renderer bootstrap: the ONLY file that knows about app-level chrome.
// Views (sidebar/chat/settings) self-wire to window.PinglyIpc; this file
// orchestrates them: view switching, thread select/create/rename/delete, and
// the server status pill. Every DOM lookup and payload field is guarded — a
// missing element or an unexpected server-state shape degrades gracefully
// instead of throwing.
//
// Ownership map (do not duplicate elsewhere):
//   thread-sidebar.js -> #btn-new-chat, #thread-search, #thread-list
//   settings-view.js  -> #btn-save-settings, #btn-server-start, #btn-server-stop
//   chat-view.js      -> composer, messages, lightbox
//   app.js (this)     -> #view-chat/#view-settings switching, #btn-settings,
//                        #btn-back-chat, #btn-rename, #btn-delete, #server-pill
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  let currentThreadId = null;

  // ---------------- inline dialogs ----------------
  // Electron does not support window.prompt(), and window.confirm() is
  // unreliable here, so rename/confirm use small Promise-based overlays
  // built entirely in JS (no stylesheet dependency).

  function mkDialogButton(label, kind) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText =
      'padding:8px 18px;border-radius:10px;cursor:pointer;font-size:13px;' +
      (kind === 'primary'
        ? 'border:none;color:#fff;background:linear-gradient(135deg,#7c3aed,#db2777);'
        : kind === 'danger'
          ? 'border:none;color:#fff;background:linear-gradient(135deg,#f43f5e,#e11d48);'
          : 'border:1px solid rgba(255,255,255,.18);background:transparent;color:inherit;');
    return b;
  }

  function dialogShell() {
    const overlay = document.createElement('div');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:80;display:grid;place-items:center;' +
      'background:rgba(5,3,10,.7);';
    const card = document.createElement('div');
    card.style.cssText =
      'min-width:320px;max-width:90vw;padding:22px 24px;border-radius:16px;' +
      'background:#171025;border:1px solid rgba(255,255,255,.14);color:#e9e4f5;' +
      'font:14px/1.5 system-ui,sans-serif;box-shadow:0 18px 60px rgba(0,0,0,.6);' +
      'display:flex;flex-direction:column;gap:14px;';
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    return { overlay, card };
  }

  // Resolves to null on cancel/Escape, otherwise the trimmed input
  // (possibly an empty string).
  function askText(title, defaultValue) {
    return new Promise((resolve) => {
      const { overlay, card } = dialogShell();
      const heading = document.createElement('div');
      heading.textContent = title;
      heading.style.fontWeight = '600';
      const input = document.createElement('input');
      input.type = 'text';
      input.value = defaultValue || '';
      input.style.cssText =
        'padding:9px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.18);' +
        'background:rgba(0,0,0,.3);color:inherit;font-size:13.5px;outline:none;';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
      const cancel = mkDialogButton('Cancel', 'ghost');
      const ok = mkDialogButton('OK', 'primary');
      const done = (value) => { overlay.remove(); resolve(value); };
      cancel.addEventListener('click', () => done(null));
      ok.addEventListener('click', () => done(input.value.trim()));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); done(input.value.trim()); }
        else if (e.key === 'Escape') { e.preventDefault(); done(null); }
      });
      row.append(cancel, ok);
      card.append(heading, input, row);
      input.focus();
      input.select();
    });
  }

  // Resolves true when confirmed, false on cancel/Escape.
  function askConfirm(title, confirmLabel) {
    return new Promise((resolve) => {
      const { overlay, card } = dialogShell();
      const message = document.createElement('div');
      message.textContent = title;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;';
      const cancel = mkDialogButton('Cancel', 'ghost');
      const ok = mkDialogButton(confirmLabel || 'OK', 'danger');
      const done = (value) => { overlay.remove(); resolve(value); };
      cancel.addEventListener('click', () => done(false));
      ok.addEventListener('click', () => done(true));
      overlay.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); done(false); }
      });
      row.append(cancel, ok);
      card.append(message, row);
      ok.focus();
    });
  }

  // ---------------- view switching ----------------

  function showView(name) {
    const chat = $('view-chat');
    const settings = $('view-settings');
    if (chat) chat.classList.toggle('hidden', name !== 'chat');
    if (settings) settings.classList.toggle('hidden', name !== 'settings');
    // The split-screen preview only makes sense next to the chat.
    if (name !== 'chat' && window.ChatView && window.ChatView.closePreview) {
      window.ChatView.closePreview();
    }
    // Pull the freshest config each time Settings becomes visible.
    if (name === 'settings' && window.SettingsView && window.SettingsView.refresh) {
      window.SettingsView.refresh();
    }
  }

  // ---------------- threads ----------------

  async function selectThread(id) {
    if (!id) return;
    try {
      const thread = await window.PinglyIpc.getThread(id);
      if (!thread) {
        window.PinglyUi.toast('That conversation no longer exists', 'error');
        currentThreadId = null;
        if (window.ChatView) window.ChatView.clearCurrentThread();
        if (window.ThreadSidebar) window.ThreadSidebar.setCurrent(null);
        return;
      }
      currentThreadId = thread.id || id;
      if (window.ThreadSidebar) window.ThreadSidebar.setCurrent(currentThreadId);
      if (window.ChatView) window.ChatView.openThread(thread);
      showView('chat');
      refreshWebSearchButton();
    } catch (err) {
      window.PinglyUi.toast(`Could not open conversation: ${err.message}`, 'error');
    }
  }

  async function createThread() {
    // No title prompt: the thread starts as "New conversation", the first
    // user message derives an instant local title (thread-store), and the
    // main-process auto-namer refines it at turn checkpoints (auto-title.js).
    try {
      const created = await window.PinglyIpc.createThread('New conversation');
      if (window.ThreadSidebar && window.ThreadSidebar.refresh) {
        await window.ThreadSidebar.refresh();
      }
      if (created && created.id) {
        await selectThread(created.id);
        return;
      }
      // Fallback if create() doesn't return an id: open the newest thread.
      const list = await window.PinglyIpc.listThreads();
      if (list && list.length) await selectThread(list[0].id);
    } catch (err) {
      window.PinglyUi.toast(`Could not create conversation: ${err.message}`, 'error');
    }
  }

  // Rename by id — used by the header button AND the sidebar right-click
  // menu. A manual rename sets titleLocked in the main process, so the AI
  // auto-namer (src/main/auto-title.js) never touches this title again:
  // this is also the permanent "stop polishing" switch for a thread.
  async function renameThreadById(id, currentTitle) {
    const next = await askText('Rename conversation', currentTitle || 'New chat');
    if (next === null) return; // user cancelled
    if (!next) {
      window.PinglyUi.toast('Give the conversation a name', 'error');
      return;
    }
    try {
      await window.PinglyIpc.renameThread(id, next);
      if (id === currentThreadId) {
        const titleEl = $('chat-title');
        if (titleEl) titleEl.textContent = next;
      }
      if (window.ThreadSidebar && window.ThreadSidebar.refresh) {
        await window.ThreadSidebar.refresh();
      }
      window.PinglyUi.toast('Conversation renamed');
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  async function renameCurrentThread() {
    if (!currentThreadId) {
      window.PinglyUi.toast('No conversation selected');
      return;
    }
    const titleEl = $('chat-title');
    const current = titleEl ? titleEl.textContent.trim() : '';
    await renameThreadById(currentThreadId, current);
  }

  // Delete by id — header button and sidebar right-click menu. Deleting the
  // open conversation also clears the chat view and the header toggles.
  async function deleteThreadById(id) {
    const ok = await askConfirm(
      'Delete this conversation and its attachments? This cannot be undone.',
      'Delete'
    );
    if (!ok) return;
    try {
      await window.PinglyIpc.deleteThread(id);
      if (id === currentThreadId) {
        currentThreadId = null;
        refreshWebSearchButton();
        if (window.ChatView) window.ChatView.clearCurrentThread();
        if (window.ThreadSidebar) window.ThreadSidebar.setCurrent(null);
      }
      if (window.ThreadSidebar) await window.ThreadSidebar.refresh();
      window.PinglyUi.toast('Conversation deleted');
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  async function deleteCurrentThread() {
    if (!currentThreadId) {
      window.PinglyUi.toast('No conversation selected');
      return;
    }
    await deleteThreadById(currentThreadId);
  }

  // Additively applies tools that became available after this conversation was
  // created (a new MCP server, the built-in preview tool). Old messages keep
  // working untouched; the new tools kick in from the next message. One-time
  // cost: this conversation's prompt prefix changes, so its next message is
  // re-processed once (prefix-cache miss) — usually free for older threads.
  async function upgradeCurrentThreadTools() {
    if (!currentThreadId) {
      window.PinglyUi.toast('No conversation selected');
      return;
    }
    try {
      const res = await window.PinglyIpc.upgradeThreadTools(currentThreadId);
      const added = res && Array.isArray(res.added) ? res.added : [];
      refreshWebSearchButton(); // 🧰 may have just added web_search to this thread
      if (added.length) {
        window.PinglyUi.toast(`Added ${added.length} tool${added.length === 1 ? '' : 's'} — they work from your next message`);
      } else {
        window.PinglyUi.toast('This conversation already has every available tool');
      }
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  // Manually compact the open conversation: drop the oldest turns (summarized
  // when possible) so the thread fits its context window again. Same machinery
  // the automatic pre-send guard uses; the 🧹 button is the explicit trigger.
  async function compactCurrentThread() {
    if (!currentThreadId) {
      window.PinglyUi.toast('No conversation selected');
      return;
    }
    const ok = await askConfirm(
      'Compact this conversation? The oldest messages will be summarized and replaced, so they are no longer available to the model. Recent messages are kept. This cannot be undone.',
      'Compact'
    );
    if (!ok) return;
    try {
      let res = await window.PinglyIpc.compactThread(currentThreadId);
      if (window.ChatView && window.ChatView.reloadCurrent) await window.ChatView.reloadCurrent();
      if (!res || !res.dropped) {
        // The estimator says everything fits — but the server's own counter can
        // still disagree (tokenizer variance on JSON-heavy threads). Offer the
        // force bypass instead of a dead end.
        const est = res && res.tokens
          ? ` (~${res.tokens.toLocaleString()} of ~${Number(res.budget || 0).toLocaleString()} prompt tokens)`
          : '';
        const forced = await askConfirm(
          `Pingly's estimate says this conversation fits its context window${est}, but if you keep hitting context-window errors, force-compacting drops the oldest turns with extra headroom. Force compact anyway?`,
          'Force compact'
        );
        if (!forced) return;
        res = await window.PinglyIpc.compactThread(currentThreadId, undefined, true);
        if (window.ChatView && window.ChatView.reloadCurrent) await window.ChatView.reloadCurrent();
        if (!res || !res.dropped) {
          window.PinglyUi.toast('Force compaction found nothing to drop — this conversation is genuinely small');
          return;
        }
      }
      if (res.overflow) {
        window.PinglyUi.toast('Compacted, but the newest messages alone still exceed the context window', 'error');
      } else {
        const n = res.dropped;
        window.PinglyUi.toast(res.summary
          ? `Compacted — summarized ${n} older message${n === 1 ? '' : 's'}`
          : `Compacted — removed ${n} older message${n === 1 ? '' : 's'}`);
      }
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  // 🌐 web-search toggle. The built-in web_search key inside the thread's
  // frozen tool catalog is the single source of truth (wire constant — the
  // renderer cannot import main-process modules), so there is no separate
  // flag to sync or migrate. The button re-reads the thread from main, so
  // its lit/unlit state always mirrors what is stored.
  const WEB_SEARCH_KEY = 'pingly__web_search';

  async function refreshWebSearchButton() {
    const btn = $('btn-web-search');
    if (!btn) return;
    let on = false;
    if (currentThreadId) {
      try {
        const t = await window.PinglyIpc.getThread(currentThreadId);
        const cat = t && t.toolCatalog;
        on = Boolean(cat && Array.isArray(cat.keys) && cat.keys.includes(WEB_SEARCH_KEY));
      } catch { /* thread may have been deleted mid-refresh */ }
    }
    btn.classList.toggle('active', on);
    btn.title = on
      ? 'Web search is ON for this conversation — the model can look things up online (click to turn off)'
      : 'Web search is OFF for this conversation — click to let the model look things up online (Tavily)';
  }

  async function toggleWebSearch() {
    if (!currentThreadId) {
      window.PinglyUi.toast('No conversation selected');
      return;
    }
    const btn = $('btn-web-search');
    const turningOn = !(btn && btn.classList.contains('active'));
    try {
      const res = await window.PinglyIpc.setWebSearch(currentThreadId, turningOn);
      await refreshWebSearchButton();
      window.PinglyUi.toast(res && res.enabled
        ? 'Web search ON — the model can look things up online from your next message'
        : 'Web search OFF for this conversation');
    } catch (err) {
      window.PinglyUi.toast(err.message, 'error');
    }
  }

  // The rename/delete/upgrade/web-search affordances already exist in
  // index.html (#btn-rename / #btn-delete / #btn-upgrade-tools /
  // #btn-web-search / #btn-compact inside .chat-header-actions) — just wire.
  function initThreadActions() {
    const btnRename = $('btn-rename');
    if (btnRename) btnRename.addEventListener('click', renameCurrentThread);
    const btnDelete = $('btn-delete');
    if (btnDelete) btnDelete.addEventListener('click', deleteCurrentThread);
    const btnUpgrade = $('btn-upgrade-tools');
    if (btnUpgrade) btnUpgrade.addEventListener('click', upgradeCurrentThreadTools);
    const btnCompact = $('btn-compact');
    if (btnCompact) btnCompact.addEventListener('click', compactCurrentThread);
    const btnWeb = $('btn-web-search');
    if (btnWeb) btnWeb.addEventListener('click', toggleWebSearch);
    refreshWebSearchButton();
  }

  // Live title updates from the main-process AI auto-namer
  // (src/main/auto-title.js): refresh the sidebar row and, when the renamed
  // conversation is the open one, the header title. Never re-renders messages.
  function initThreadTitleUpdates() {
    if (!window.PinglyIpc || !window.PinglyIpc.onThreadsUpdated) return;
    window.PinglyIpc.onThreadsUpdated(async (payload) => {
      if (!payload || !payload.id || typeof payload.title !== 'string') return;
      if (payload.id === currentThreadId) {
        const titleEl = $('chat-title');
        if (titleEl) titleEl.textContent = payload.title;
      }
      if (window.ThreadSidebar && window.ThreadSidebar.refresh) {
        await window.ThreadSidebar.refresh();
      }
    });
  }

  // ---------------- server status pill ----------------

  // Maps every server-monitor state (plus tolerances for unknown strings)
  // onto the three pill classes defined in app.css.
  const PILL_STATES = {
    ready:    { cls: 'st-ready',   label: 'Server ready' },
    starting: { cls: 'st-loading', label: 'Starting server…' },
    loading:  { cls: 'st-loading', label: 'Connecting…' },
    stopped:  { cls: 'st-offline', label: 'Server stopped' },
    offline:  { cls: 'st-offline', label: 'Server offline' },
    error:    { cls: 'st-offline', label: 'Server error' }
  };

  // Elapsed-seconds ticker for the loading pill (guidelines: loading states
  // show how long it has been taking). Cleared on any state change.
  let pillLoadingTimer = null;
  let pillLoadingStart = 0;

  function stopPillLoadingTimer() {
    if (pillLoadingTimer) { clearInterval(pillLoadingTimer); pillLoadingTimer = null; }
  }

  function startPillLoadingTimer(startedAt, label) {
    stopPillLoadingTimer();
    pillLoadingStart = Number.isFinite(startedAt) ? startedAt : Date.now();
    const text = $('server-pill-text');
    if (!text) return;
    const tick = () => {
      const secs = Math.max(0, Math.round((Date.now() - pillLoadingStart) / 1000));
      text.textContent = `${label} ${secs}s`;
    };
    tick();
    pillLoadingTimer = setInterval(tick, 1000);
  }

  function renderServerStatus(status) {
    const pill = $('server-pill');
    const text = $('server-pill-text'); // id is set in index.html
    if (!pill) return;
    // Payload may be a bare string, a {state|status} object, or missing.
    const raw = typeof status === 'string'
      ? status
      : (status && (status.state || status.status)) || 'offline';
    const note = (status && typeof status === 'object') ? (status.note || '') : '';
    const info = PILL_STATES[raw] || { cls: 'st-offline', label: `Server: ${raw}` };
    pill.classList.remove('st-ready', 'st-loading', 'st-offline', 'st-error');
    pill.classList.add(info.cls);
    if (raw === 'loading' || raw === 'starting') {
      stopPillLoadingTimer();
      if (note === 'auth') {
        // The server is up but rejects the API key — say so instead of
        // polling "Connecting…" forever with no explanation.
        if (text) text.textContent = 'Server up — API key rejected';
        pill.title = 'The server is running but rejected the configured API key. Fix it in Settings → API key.';
      } else {
        if (text) text.textContent = info.label;
        startPillLoadingTimer(status && status.changedAt, raw === 'starting' ? 'Starting server…' : 'Model loading…');
        pill.title = '';
      }
    } else {
      stopPillLoadingTimer();
      if (text) text.textContent = info.label;
      pill.title = (status && status.message) ? String(status.message) : '';
    }
    // Safety net: whenever the server becomes ready, re-sync the sidebar
    // profile label from the persisted config — covers a switch whose modal
    // was closed before the weights finished loading.
    if (raw === 'ready') refreshModelButton();
    console.log('[app] renderServerStatus ->', raw, '=>', info.label);
  }

  async function refreshServerStatus() {
    try {
      renderServerStatus(await window.PinglyIpc.getServerStatus());
    } catch {
      renderServerStatus('offline');
    }
  }

  function initServerStatusMonitor() {
    // Server start/stop buttons live in settings-view.js (its own ids are
    // #btn-server-start / #btn-server-stop). app.js only keeps the pill in
    // sync: live updates from the server monitor plus one initial fetch.
    // Subscribe never rejects; the callback tolerates any payload shape
    // via renderServerStatus().
    window.PinglyIpc.onServerState((payload) => renderServerStatus(payload));
    refreshServerStatus();
  }

  // ---------------- model switcher ----------------

  function activeProfileOf(cfg) {
    const profiles = (cfg && Array.isArray(cfg.modelProfiles)) ? cfg.modelProfiles : [];
    return profiles.find((p) => p.id === (cfg && cfg.activeProfileId)) || null;
  }

  // Keeps the sidebar "Models" button label in sync with the active profile.
  function updateModelButton(cfg) {
    const label = $('models-active-name');
    if (!label) return;
    const prof = activeProfileOf(cfg);
    label.textContent = prof ? prof.name : 'No profile';
  }

  async function refreshModelButton() {
    try { updateModelButton(await window.PinglyIpc.getConfig()); } catch { /* offline is fine */ }
  }

  function openModelSwitcher() {
    if (document.querySelector('.model-switch-overlay')) return; // already open

    const overlay = document.createElement('div');
    overlay.className = 'model-switch-overlay';
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:rgba(5,3,10,.7);';
    const card = document.createElement('div');
    card.style.cssText =
      'min-width:430px;max-width:560px;max-height:80vh;display:flex;flex-direction:column;gap:12px;' +
      'padding:22px 24px;border-radius:16px;background:#171025;border:1px solid rgba(255,255,255,.14);' +
      'color:#e9e4f5;font:14px/1.5 system-ui,sans-serif;box-shadow:0 18px 60px rgba(0,0,0,.6);';
    overlay.appendChild(card);

    const heading = document.createElement('div');
    heading.textContent = 'Model profiles';
    heading.style.cssText = 'font-weight:600;font-size:16px;';

    const hint = document.createElement('div');
    hint.textContent = 'Profiles are created in Settings → Launcher & Storage. Switching applies the full settings snapshot stored with the profile (URL, API key, model, generation options). If the profile has a launcher script, the current server is stopped and it is started; a profile without a launcher only applies its settings. Press Save in Settings to store the current form into a profile.';
    hint.style.cssText = 'font-size:12.5px;color:rgba(233,228,245,.6);';

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:8px;overflow-y:auto;min-height:0;';

    const status = document.createElement('div');
    status.style.cssText = 'min-height:18px;font-size:13px;color:rgba(233,228,245,.85);';

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;justify-content:flex-end;';
    const closeBtn = mkDialogButton('Close', 'ghost');
    btnRow.appendChild(closeBtn);

    card.append(heading, hint, list, status, btnRow);
    document.body.appendChild(overlay);

    let elapsedTimer = null;
    let unsubServer = null;
    let switching = false;

    function stopWatching() {
      if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
      if (unsubServer) { try { unsubServer(); } catch { /* ignore */ } unsubServer = null; }
    }
    function close() { stopWatching(); overlay.remove(); }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !switching) close(); });

    async function pick(p) {
      if (switching) return;
      const ok = await askConfirm(
        p.launcherPath
          ? `Switch to "${p.name}"? The current server will be stopped, the settings saved with "${p.name}" will be applied, and its launcher started — loading the weights can take a few minutes.`
          : `Switch to "${p.name}"? The settings saved with "${p.name}" will be applied. This profile has no launcher script, so no server will be started or stopped.`,
        'Switch'
      );
      if (!ok) return;
      switching = true;
      const started = Date.now();
      const secs = () => Math.max(0, Math.round((Date.now() - started) / 1000));
      status.textContent = p.launcherPath ? 'Stopping the current server…' : 'Applying the saved settings…';
      if (p.launcherPath) {
        elapsedTimer = setInterval(() => {
          status.textContent = `Warming up "${p.name}"… ${secs()}s elapsed`;
        }, 1000);
      }
      unsubServer = window.PinglyIpc.onServerState((st) => {
        const raw = typeof st === 'string' ? st : (st && (st.state || st.status)) || '';
        if (raw === 'ready') {
          status.textContent = `"${p.name}" is ready (${secs()}s).`;
          window.PinglyUi.toast(`Switched to ${p.name}`);
          refreshModelButton();
          stopWatching();
          switching = false;
          setTimeout(close, 1400);
        } else if (raw === 'loading') {
          status.textContent = `Loading weights for "${p.name}"… ${secs()}s elapsed`;
        }
      });
      try {
        const res = await window.PinglyIpc.switchModel(p.id);
        if (res && res.switched === false) {
          stopWatching();
          switching = false;
          status.textContent = res.message || 'Already using this model.';
          setTimeout(close, 1400);
          return;
        }
        // switchTo() persists the profile + its full settings snapshot BEFORE
        // touching any server, so repaint everything now: the sidebar label,
        // the Settings form (if it is open behind this modal) and the ✓ marker
        // in this list — not just when the weights finish loading minutes later.
        refreshModelButton();
        if (window.SettingsView && window.SettingsView.refresh) window.SettingsView.refresh();
        if (res && res.start && res.start.started === false) {
          // Settings-only switch (the profile has no launcher): nothing to wait for.
          stopWatching();
          switching = false;
          status.textContent = res.start.message || 'Settings applied.';
          window.PinglyUi.toast(`Applied ${p.name}`);
          render();
          setTimeout(close, 1600);
          return;
        }
        status.textContent = `Settings applied — waiting for "${p.name}" to start serving…`;
        render();
      } catch (err) {
        stopWatching();
        switching = false;
        status.textContent = `Switch failed: ${err.message}`;
      }
    }

    async function removeProfile(p) {
      const ok = await askConfirm(`Delete the profile "${p.name}"? The launcher file itself is not touched.`, 'Delete');
      if (!ok) return;
      try {
        const cfg = await window.PinglyIpc.getConfig();
        const remaining = (cfg.modelProfiles || []).filter((x) => x.id !== p.id);
        await window.PinglyIpc.setConfig({ modelProfiles: remaining });
        await render();
        refreshModelButton();
      } catch (err) {
        status.textContent = `Delete failed: ${err.message}`;
      }
    }

    async function render() {
      let cfg;
      try {
        cfg = await window.PinglyIpc.getConfig();
      } catch (err) {
        status.textContent = `Could not load profiles: ${err.message}`;
        return;
      }
      const profiles = Array.isArray(cfg.modelProfiles) ? cfg.modelProfiles : [];
      list.textContent = '';
      if (!profiles.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:8px 2px;color:rgba(233,228,245,.6);';
        empty.textContent = 'No profiles yet — open Settings → Launcher & Storage, type a profile name next to the launcher, and save.';
        list.appendChild(empty);
        return;
      }
      for (const p of profiles) {
        const isActive = p.id === cfg.activeProfileId;
        const item = document.createElement('div');
        item.style.cssText =
          'display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;' +
          'border:1px solid ' + (isActive ? 'rgba(168,85,247,.65)' : 'rgba(255,255,255,.12)') + ';' +
          'background:' + (isActive ? 'rgba(168,85,247,.12)' : 'rgba(255,255,255,.03)') + ';';

        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;text-align:left;background:none;border:none;color:inherit;font:inherit;cursor:pointer;padding:0;';
        const nameEl = document.createElement('span');
        nameEl.style.fontWeight = '600';
        nameEl.textContent = p.name + (isActive ? '  ✓ active' : '');
        const subEl = document.createElement('span');
        subEl.style.cssText = 'font-size:12px;color:rgba(233,228,245,.55);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
        subEl.textContent = [p.model, p.launcherPath].filter(Boolean).join(' · ') || 'No launcher set';
        useBtn.append(nameEl, subEl);
        useBtn.addEventListener('click', () => pick(p));
        item.appendChild(useBtn);

        if (!isActive) {
          const del = document.createElement('button');
          del.type = 'button';
          del.title = 'Delete profile';
          del.textContent = '✕';
          del.style.cssText = 'background:none;border:none;color:rgba(233,228,245,.5);cursor:pointer;font-size:13px;padding:4px 6px;';
          del.addEventListener('click', () => removeProfile(p));
          item.appendChild(del);
        }
        list.appendChild(item);
      }
    }

    render();
  }

  // ---------------- boot ----------------

  let bootFinished = false;
  let bootWatchdog = null;

async function boot() {
    if (!window.pingly) {
      document.body.innerHTML =
        '<div style="padding:2rem;font-family:sans-serif">' +
        '<h2>Pingly failed to start</h2><p>Preload script did not load ' +
        '(window.pingly missing). Check src/preload/preload.js.</p></div>';
      return;
    }

    console.log('[app] boot: start');

    // Apply the saved color theme before anything else renders, to avoid a
    // flash of the default palette. Failure here is non-fatal (falls back
    // to aurora).
    if (window.PinglyTheme) {
      window.PinglyIpc.getConfig()
        .then((cfg) => window.PinglyTheme.apply(cfg && cfg.theme))
        .catch(() => { /* keep default theme */ });
    }

    // Watchdog: if boot() hasn't finished within 8s, force a definitive
    // pill state instead of leaving it stuck on "Checking…".
    bootWatchdog = setTimeout(() => {
      if (!bootFinished) {
        console.log('[app] boot: watchdog fired - startup stalled');
        const pill = $('server-pill');
        if (pill) {
          pill.classList.remove('st-ready', 'st-loading', 'st-offline', 'st-error');
          pill.classList.add('st-error');
          const t = $('server-pill-text');
          if (t) t.textContent = 'Startup stalled';
        }
      }
    }, 8000);

    // Subscribe to server state first so the pill resolves as early as
    // possible, before any potentially slow init steps run.
    try { initServerStatusMonitor(); } catch (err) { console.error('[app] initServerStatusMonitor failed:', err); }

    try { initThreadActions(); } catch (err) { console.error('[app] initThreadActions failed:', err); }

    try { initThreadTitleUpdates(); } catch (err) { console.error('[app] initThreadTitleUpdates failed:', err); }

    // Header navigation: real ids in index.html are #btn-settings (chat →
    // settings) and #btn-back-chat (settings → chat).
    const btnSettings = $('btn-settings');
    const btnBackChat = $('btn-back-chat');
    if (btnSettings) btnSettings.addEventListener('click', () => showView('settings'));
    if (btnBackChat) btnBackChat.addEventListener('click', () => showView('chat'));

    // Sidebar "Models" button: label shows the active profile, click opens
    // the model-switcher modal.
    const btnModels = $('btn-models');
    if (btnModels) btnModels.addEventListener('click', openModelSwitcher);
    refreshModelButton();

    // #btn-new-chat is bound by thread-sidebar.js via the onNew handler
    // below — do not double-bind it here or a click would create two threads.

    try {
      if (window.SettingsView) {
        // NOTE: settings-view.js already toasts 'Settings saved' inside its save();
        // do not pass an onSaved toast here — it produced a duplicate toast.
        // onSaved only refreshes the sidebar Models button label (profile names
        // can be created/renamed from the settings form).
        window.SettingsView.init({ onSaved: (cfg) => updateModelButton(cfg) });
      }
    } catch (err) {
      console.error('SettingsView init failed:', err);
    }

    try {
      if (window.ChatView) {
        window.ChatView.init({
          // A turn finished (title/snippet may have changed) — sync the list.
          onThreadChanged: () => {
            if (window.ThreadSidebar && window.ThreadSidebar.refresh) {
              window.ThreadSidebar.refresh();
            }
          }
        });
      }
    } catch (err) {
      console.error('ChatView init failed:', err);
    }

    try {
      if (window.ThreadSidebar) {
        window.ThreadSidebar.init({
          onSelect: (threadId) => selectThread(threadId),
          onNew: () => createThread(),
          onRename: (threadId, currentTitle) => renameThreadById(threadId, currentTitle),
          onDelete: (threadId) => deleteThreadById(threadId)
        });
        // Guard against a hanging IPC invoke: refresh() must never block
        // boot(), or the server pill stays "Checking…" and showView never
        // runs. Race it against a 5s timeout — whichever settles first wins.
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('ThreadSidebar.refresh timed out after 5s')), 5000)
        );
        await Promise.race([window.ThreadSidebar.refresh(), timeout]);
      }
    } catch (err) {
      console.error('ThreadSidebar init failed:', err && (err.stack || err.message) || err);
    }

    console.log('[app] boot: before showView');
    showView('chat');
    bootFinished = true;
    clearTimeout(bootWatchdog);
    console.log('[app] boot: done (chat view shown)');
  }

  window.PinglyApp = { boot, showView, selectThread, createThread, askConfirm };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();