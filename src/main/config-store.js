'use strict';
// User configuration persisted atomically to data/config.json.
const crypto = require('node:crypto');
const { CONFIG_FILE } = require('./paths');
const { readJson, writeJsonAtomic } = require('./atomic-json');

const DEFAULT_CONFIG = Object.freeze({
  baseUrl: 'http://127.0.0.1:8080/v1',
  model: 'gemma-4-26b-a4b-ud-q4_k_m',
  apiKey: '',                 // optional — sent as "Authorization: Bearer <key>"
  contextLimit: 65536,
  temperature: 0.7,
  repetitionPenalty: 1.0,     // llama.cpp-style repetition_penalty; 1.0 = off, higher discourages loops
  maxTokens: 0,               // per-response cap in tokens; 0 = no limit (loop backstop)
  thinkingMode: 'default',    // 'default' = send no reasoning params; 'on'/'off' = explicit toggle (see polystrata-client)
  thinkingEffort: 'high',     // reasoning_effort level sent when thinkingMode = 'on' ('low'|'medium'|'high'; 'medium' goes on the wire as 'high' for Qwen4)
  systemPrompt: 'You are a helpful, precise assistant.',
  launcherPath: '',            // path to run-gemma4-ud-q4_k_m.bat (never hardcoded)
  autoStartServer: false,
  autoTitle: true, // AI-polish conversation titles at turn checkpoints (Settings toggle); manual renames lock a thread against this.
  autoCompact: 'summarize', // pre-send context guard when a turn would exceed the context window: 'summarize' (AI recap of the dropped turns; falls back to trim) | 'trim' (drop the oldest turns) | 'off' (error instead of compacting)
  attachmentRetention: 'always', // 'always' | '7d' | '30d'
  theme: 'aurora', // UI color palette: aurora | crystal | champagne | sea-glass | rose-quartz | sunset | borealis (see renderer/styles/theme.css)
  modelProfiles: [],           // [{ id, name, launcherPath, model, settings? }] — sidebar model switcher.
                               // `settings` is an optional full snapshot (baseUrl/apiKey/generation
                               // options) applied to the live config when the profile is switched to.
  mcp: { enabled: false, servers: [] }, // MCP servers (Settings -> MCP). `approvedTools === null` = all allowed.
  activeProfileId: null
});

// Keeps activeProfileId consistent with the profile list.
function normalizeActive(cfg) {
  if (cfg.activeProfileId && cfg.modelProfiles.some((p) => p.id === cfg.activeProfileId)) return;
  // Auto-activate when there is exactly one profile; otherwise nothing is active.
  cfg.activeProfileId = cfg.modelProfiles.length === 1 ? cfg.modelProfiles[0].id : null;
}

// ---- MCP server config normalization -------------------------------------
// Config is user-editable via Settings; every entry is re-validated on read
// (lenient: invalid entries are skipped) and on write (strict: throws).

function cleanStringMap(v) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const [k, val] of Object.entries(v).slice(0, 50)) {
    if (typeof k === 'string' && k && typeof val === 'string') out[k.slice(0, 200)] = val.slice(0, 4000);
  }
  return out;
}

function cleanMcpServer(s, usedIds) {
  if (!s || typeof s !== 'object') throw new Error('Invalid MCP server entry');
  let id = (typeof s.id === 'string' && s.id.length > 0 && s.id.length <= 64 && !usedIds.has(s.id)) ? s.id : crypto.randomUUID();
  const name = typeof s.name === 'string' ? s.name.trim().slice(0, 60) : '';
  if (!name) throw new Error('MCP server name must be 1–60 characters');
  const transport = s.transport === 'http' ? 'http' : 'stdio';
  const command = transport === 'stdio'
    ? (typeof s.command === 'string' ? stripPathQuotes(s.command).trim().slice(0, 1000) : '')
    : '';
  if (transport === 'stdio' && !command) throw new Error('MCP server command is required for stdio transport');
  const args = Array.isArray(s.args) ? s.args.slice(0, 100).map((a) => String(a).slice(0, 2000)) : [];
  const env = cleanStringMap(s.env);
  const cwd = transport === 'stdio' && typeof s.cwd === 'string' ? stripPathQuotes(s.cwd).trim().slice(0, 1000) : '';
  const url = transport === 'http' && typeof s.url === 'string' ? s.url.trim().slice(0, 2000) : '';
  if (transport === 'http' && !isHttpUrl(url)) throw new Error('MCP server URL must be a valid http(s) URL');
  const headers = cleanStringMap(s.headers);
  const enabled = s.enabled !== false;
  let approvedTools = null;
  if (Array.isArray(s.approvedTools)) {
    approvedTools = [...new Set(s.approvedTools.filter((t) => typeof t === 'string' && t).map((t) => t.slice(0, 120)))];
  }
  usedIds.add(id);
  return { id, name, transport, command, args, env, cwd, url, headers, enabled, approvedTools };
}

// Lenient normalizer for reads: builds a fresh structure (never mutates the
// input, so the frozen DEFAULT_CONFIG keeps its own pristine copy) and skips
// entries that fail validation instead of throwing.
function normalizeMcp(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled === true;
  const servers = Array.isArray(src.servers) ? src.servers.slice(0, 20) : [];
  const usedIds = new Set();
  const cleaned = [];
  for (const s of servers) {
    try { cleaned.push(cleanMcpServer(s, usedIds)); } catch { /* skip invalid entries on read */ }
  }
  return { enabled, servers: cleaned };
}

// Users sometimes paste Windows paths wrapped in quotes ("C:\a\b.bat").
// fs.existsSync() and spawn() treat those quote characters literally and
// fail, so strip one layer of matching surrounding quotes everywhere a
// launcher path enters (or is read back from) the config.
function stripPathQuotes(v) {
  if (typeof v !== 'string') return v;
  let s = v.trim();
  if (s.length >= 2) {
    const first = s[0];
    if ((first === '"' || first === "'") && s[s.length - 1] === first) s = s.slice(1, -1).trim();
  }
  return s;
}

function cleanProfile(p) {
  if (!p || typeof p !== 'object') throw new Error('Invalid model profile');
  const id = (typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 64) ? p.id : crypto.randomUUID();
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (!name || name.length > 80) throw new Error('Profile name must be 1–80 characters');
  const launcherPath = typeof p.launcherPath === 'string' ? stripPathQuotes(p.launcherPath).slice(0, 1000) : '';
  const model = typeof p.model === 'string' ? p.model.trim().slice(0, 200) : '';
  const settings = cleanSettings(p.settings);
  return settings ? { id, name, launcherPath, model, settings } : { id, name, launcherPath, model };
}

// The full per-profile settings snapshot. Switching a profile applies these
// keys to the live config, so each model can carry its own URL, API key and
// generation options instead of every profile sharing one global set.
const PROFILE_SETTINGS_KEYS = [
  'baseUrl', 'apiKey', 'model', 'contextLimit', 'temperature',
  'repetitionPenalty', 'maxTokens', 'systemPrompt', 'launcherPath',
  'thinkingMode', 'thinkingEffort'
];

function cleanSettings(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const out = {};
  for (const key of PROFILE_SETTINGS_KEYS) {
    const v = snap[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') out[key] = key === 'launcherPath' ? stripPathQuotes(v) : v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

// Snapshot of the current config as it would be stored inside a profile.
function settingsSnapshot(cfg) {
  const out = {};
  for (const key of PROFILE_SETTINGS_KEYS) out[key] = cfg[key];
  return cleanSettings(out);
}

function getConfig() {
  const stored = readJson(CONFIG_FILE, {});
  const merged = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (stored[key] !== undefined && stored[key] !== null) merged[key] = stored[key];
  }
  if (!Array.isArray(merged.modelProfiles)) merged.modelProfiles = [];
  // Lazy repair of legacy data: strip wrapping quotes from stored launcher
  // paths so existing configs heal on read (persisted on the next write).
  merged.launcherPath = stripPathQuotes(merged.launcherPath);
  for (const p of merged.modelProfiles) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.launcherPath === 'string') p.launcherPath = stripPathQuotes(p.launcherPath);
    if (p.settings && typeof p.settings.launcherPath === 'string') p.settings.launcherPath = stripPathQuotes(p.settings.launcherPath);
  }
  // Lazy migration: seed one profile from the legacy single launcherPath/model
  // so existing installs keep a profile without losing their settings.
  if (stored.modelProfiles === undefined && merged.launcherPath) {
    merged.modelProfiles = [{ id: crypto.randomUUID(), name: 'Default model', launcherPath: merged.launcherPath, model: merged.model }];
  }
  normalizeActive(merged);
  merged.mcp = normalizeMcp(merged.mcp);
  return merged;
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function setConfig(patch) {
  const current = getConfig();
  const next = { ...current };
  if (patch === null || typeof patch !== 'object') throw new Error('Invalid config patch');

  if (patch.baseUrl !== undefined) {
    if (typeof patch.baseUrl !== 'string' || !isHttpUrl(patch.baseUrl)) throw new Error('baseUrl must be a valid http(s) URL');
    next.baseUrl = patch.baseUrl.replace(/\/+$/, '');
  }
  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string' || patch.model.trim() === '' || patch.model.length > 200) throw new Error('model must be a non-empty string');
    next.model = patch.model.trim();
  }
  if (patch.apiKey !== undefined) {
    next.apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim().slice(0, 500) : '';
  }
  if (patch.contextLimit !== undefined) {
    if (!Number.isInteger(patch.contextLimit) || patch.contextLimit < 1024 || patch.contextLimit > 4194304) throw new Error('contextLimit must be a positive integer');
    next.contextLimit = patch.contextLimit;
  }
  if (patch.temperature !== undefined) {
    if (typeof patch.temperature !== 'number' || !Number.isFinite(patch.temperature) || patch.temperature < 0 || patch.temperature > 2) throw new Error('temperature must be between 0 and 2');
    next.temperature = patch.temperature;
  }
  if (patch.repetitionPenalty !== undefined) {
    if (typeof patch.repetitionPenalty !== 'number' || !Number.isFinite(patch.repetitionPenalty) || patch.repetitionPenalty < 1 || patch.repetitionPenalty > 2) throw new Error('repetitionPenalty must be between 1 and 2');
    next.repetitionPenalty = patch.repetitionPenalty;
  }
  if (patch.maxTokens !== undefined) {
    if (!Number.isInteger(patch.maxTokens) || patch.maxTokens < 0 || patch.maxTokens > 131072) throw new Error('maxTokens must be a whole number between 0 and 131072');
    next.maxTokens = patch.maxTokens;
  }
  if (patch.thinkingMode !== undefined) {
    if (!['default', 'on', 'off'].includes(patch.thinkingMode)) throw new Error('thinkingMode must be default, on, or off');
    next.thinkingMode = patch.thinkingMode;
  }
  if (patch.thinkingEffort !== undefined) {
    if (!['low', 'medium', 'high'].includes(patch.thinkingEffort)) throw new Error('thinkingEffort must be low, medium, or high');
    next.thinkingEffort = patch.thinkingEffort;
  }
  if (patch.systemPrompt !== undefined) {
    if (typeof patch.systemPrompt !== 'string' || patch.systemPrompt.length > 20000) throw new Error('systemPrompt too long (max 20000 chars)');
    next.systemPrompt = patch.systemPrompt;
  }
  if (patch.launcherPath !== undefined) {
    if (typeof patch.launcherPath !== 'string' || patch.launcherPath.length > 1000) throw new Error('launcherPath invalid');
    next.launcherPath = stripPathQuotes(patch.launcherPath);
  }
  if (patch.autoStartServer !== undefined) {
    next.autoStartServer = Boolean(patch.autoStartServer);
  }
  if (patch.autoTitle !== undefined) {
    next.autoTitle = Boolean(patch.autoTitle);
  }
  if (patch.autoCompact !== undefined) {
    if (!['summarize', 'trim', 'off'].includes(patch.autoCompact)) {
      throw new Error('autoCompact must be one of: summarize, trim, off');
    }
    next.autoCompact = patch.autoCompact;
  }
  if (patch.attachmentRetention !== undefined) {
    if (!['always', '7d', '30d'].includes(patch.attachmentRetention)) throw new Error('attachmentRetention must be always, 7d, or 30d');
    next.attachmentRetention = patch.attachmentRetention;
  }
  if (patch.theme !== undefined) {
    const validThemes = ['aurora', 'crystal', 'champagne', 'sea-glass', 'rose-quartz', 'sunset', 'borealis'];
    if (!validThemes.includes(patch.theme)) throw new Error('theme must be one of: ' + validThemes.join(', '));
    next.theme = patch.theme;
  }
  // Model profiles (sidebar switcher). Direct array replacement is validated
  // entry-by-entry; `profileName` is the Settings-form sugar that creates or
  // renames the profile the user is currently editing.
  if (patch.modelProfiles !== undefined) {
    if (!Array.isArray(patch.modelProfiles) || patch.modelProfiles.length > 10) {
      throw new Error('modelProfiles must be an array of at most 10 profiles');
    }
    const seen = new Set();
    const cleaned = patch.modelProfiles.map(cleanProfile);
    for (const p of cleaned) {
      if (seen.has(p.id)) throw new Error('Duplicate model profile id');
      seen.add(p.id);
    }
    next.modelProfiles = cleaned;
    normalizeActive(next);
  }
  // Active profile id (sidebar model switcher). process-manager.switchTo()
  // persists this alongside the profile's settings snapshot — without this
  // branch the patch value was silently dropped, so the sidebar label and
  // the Settings form kept showing the previous profile after a switch.
  if (patch.activeProfileId !== undefined) {
    if (patch.activeProfileId === null) {
      next.activeProfileId = null;
    } else if (typeof patch.activeProfileId === 'string' && next.modelProfiles.some((p) => p.id === patch.activeProfileId)) {
      next.activeProfileId = patch.activeProfileId;
    } else {
      throw new Error('activeProfileId does not match any model profile');
    }
  }
  if (patch.profileName !== undefined) {
    const name = typeof patch.profileName === 'string' ? patch.profileName.trim() : '';
    if (name.length > 80) throw new Error('Profile name must be 1–80 characters');
    if (name) {
      let prof = next.modelProfiles.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (!prof && next.activeProfileId) {
        const active = next.modelProfiles.find((p) => p.id === next.activeProfileId);
        // Same launcher => treat as a rename of the active profile, so e.g.
        // the migrated "Default model" doesn't linger as a duplicate.
        if (active && active.launcherPath === next.launcherPath) prof = active;
      }
      if (!prof) {
        if (next.modelProfiles.length >= 10) throw new Error('At most 10 model profiles');
        prof = { id: crypto.randomUUID(), name, launcherPath: next.launcherPath, model: next.model };
        next.modelProfiles = [...next.modelProfiles, prof];
      }
      prof.name = name;
      prof.launcherPath = next.launcherPath;
      prof.model = next.model;
      // Store the whole form as the profile's settings snapshot, so switching
      // to this profile later restores URL, key and generation options too.
      const snap = settingsSnapshot(next);
      if (snap) prof.settings = snap;
      next.activeProfileId = prof.id;
    } else if (next.activeProfileId) {
      // Empty name: keep the active profile, just sync it with the form values.
      const prof = next.modelProfiles.find((p) => p.id === next.activeProfileId);
      if (prof) {
        prof.launcherPath = next.launcherPath;
        prof.model = next.model;
        const snap = settingsSnapshot(next);
        if (snap) prof.settings = snap;
      }
    }
  }
  // MCP servers (Settings -> MCP). Strict on write: every entry must validate
  // or the whole patch is rejected. The manager reconciles live connections
  // from this saved config via syncWithConfig().
  if (patch.mcp !== undefined) {
    if (!patch.mcp || typeof patch.mcp !== 'object') throw new Error('Invalid mcp config');
    const servers = Array.isArray(patch.mcp.servers) ? patch.mcp.servers : [];
    if (servers.length > 20) throw new Error('At most 20 MCP servers');
    const usedIds = new Set();
    next.mcp = {
      enabled: patch.mcp.enabled === true,
      servers: servers.map((s) => cleanMcpServer(s, usedIds))
    };
  }
  writeJsonAtomic(CONFIG_FILE, next);
  return next;
}

module.exports = { DEFAULT_CONFIG, getConfig, setConfig, stripPathQuotes };