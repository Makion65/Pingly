'use strict';
// Central location for all on-disk paths. Everything lives under a single
// `data/` directory (per guidelines: atomic JSON files, no native addons,
// no database).
// - Dev:       data/ at the project root.
// - Packaged:  data/ next to the executable — app.getAppPath() would be the
//   read-only app.asar, so it is unusable for writes in a packaged build.
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

const DATA_DIR = app.isPackaged
  ? path.join(path.dirname(app.getPath('exe')), 'data')
  : path.join(app.getAppPath(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const THREADS_DIR = path.join(DATA_DIR, 'threads');
const ATTACHMENTS_DIR = path.join(DATA_DIR, 'attachments');
// Tavily web-search API key (data/ is gitignored — the key never ships).
const TAVILY_KEY_FILE = path.join(DATA_DIR, 'tavily-key.txt');

function ensureDataDirs() {
  fs.mkdirSync(THREADS_DIR, { recursive: true });
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
}

module.exports = { DATA_DIR, CONFIG_FILE, INDEX_FILE, THREADS_DIR, ATTACHMENTS_DIR, TAVILY_KEY_FILE, ensureDataDirs };