'use strict';
// Central location for all on-disk paths. Everything lives under a single
// `data/` directory at the project root (per guidelines: atomic JSON files,
// no native addons, no database).
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

const DATA_DIR = path.join(app.getAppPath(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const THREADS_DIR = path.join(DATA_DIR, 'threads');
const ATTACHMENTS_DIR = path.join(DATA_DIR, 'attachments');

function ensureDataDirs() {
  fs.mkdirSync(THREADS_DIR, { recursive: true });
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
}

module.exports = { DATA_DIR, CONFIG_FILE, INDEX_FILE, THREADS_DIR, ATTACHMENTS_DIR, ensureDataDirs };