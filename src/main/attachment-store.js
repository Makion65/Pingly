'use strict';
// Disk-backed attachment storage: data/attachments/<thread-id>/<uuid>-<name>.
// Thread JSON only ever stores relative paths + metadata (never base64 blobs).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ATTACHMENTS_DIR, THREADS_DIR } = require('./paths');

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_TEXT_BYTES = 1 * 1024 * 1024;   // 1 MB
const TEXT_EXT = new Set(['.txt', '.md', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.css', '.html', '.py', '.rb', '.go', '.rs', '.c', '.h', '.cpp', '.cs', '.java', '.sh',
  '.bat', '.ps1', '.yml', '.yaml', '.toml', '.xml', '.sql', '.log', '.ini', '.cfg']);

function safeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ]/g, '_').slice(0, 120);
  return base || 'file';
}

function isTextMime(mime, name) {
  if (mime && (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/javascript')) return true;
  const ext = path.extname(String(name || '')).toLowerCase();
  return TEXT_EXT.has(ext) || ext === '';
}

function threadAttachmentsDir(threadId) {
  return path.join(ATTACHMENTS_DIR, threadId);
}

// Pending (not yet sent) attachment registry, keyed per thread. Populated by
// attachments:save / dialog:pick, consumed by chat:send.
const pending = new Map(); // threadId -> Map(attachmentId -> meta)

function registerPending(threadId, meta) {
  let m = pending.get(threadId);
  if (!m) { m = new Map(); pending.set(threadId, m); }
  m.set(meta.id, meta);
  return meta;
}

function takePending(threadId, ids) {
  const m = pending.get(threadId);
  const out = [];
  if (!m) return out;
  for (const id of ids) {
    const meta = m.get(id);
    if (!meta) continue;
    out.push(meta);
    // Sent attachments leave the tray: keeping them in the map forever grew
    // the registry for the whole session and made the "no longer available"
    // guard in chat:send unreachable.
    m.delete(id);
  }
  if (m.size === 0) pending.delete(threadId);
  return out;
}

// Drop a thread's whole pending registry (used when the thread is deleted,
// so no metas outlive their files).
function clearPendingForThread(threadId) {
  pending.delete(threadId);
}

function saveAttachment(threadId, { name, mime, data }) {
  if (!fs.existsSync(THREADS_DIR)) throw new Error('Unknown thread');
  const buf = Buffer.from(data);
  const ext = path.extname(safeName(name)).toLowerCase();
  const imageByExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
  const kind = (IMAGE_MIMES.has(mime) || (imageByExt && !isTextMime(mime, name))) ? 'image' : 'text';
  if (kind === 'image' && buf.length > MAX_IMAGE_BYTES) throw new Error('Image exceeds 20 MB limit');
  if (kind === 'text' && buf.length > MAX_TEXT_BYTES) throw new Error('Text file exceeds 1 MB limit');
  const dir = threadAttachmentsDir(threadId);
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  const fileName = `${id}-${safeName(name)}`;
  fs.writeFileSync(path.join(dir, fileName), buf);
  return registerPending(threadId, {
    id,
    name: safeName(name),
    mime: kind === 'image' ? (IMAGE_MIMES.has(mime) ? mime : `image/${ext === '.jpg' ? 'jpeg' : ext.slice(1)}`) : (mime && mime.startsWith('text/') ? mime : 'text/plain'),
    size: buf.length,
    kind,
    relPath: fileName,
    includeInContext: true,
    createdAt: Date.now()
  });
}

// Resolve relPath strictly inside the thread's attachment dir (no traversal).
function resolveAttachmentPath(threadId, relPath) {
  const dir = threadAttachmentsDir(threadId);
  const full = path.resolve(dir, String(relPath || ''));
  if (!full.startsWith(path.resolve(dir) + path.sep)) throw new Error('Invalid attachment path');
  return full;
}

function readAttachment(threadId, relPath) {
  const full = resolveAttachmentPath(threadId, relPath);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full);
}

function attachmentDataUrl(mime, buf) {
  return `data:${mime};base64,${buf.toString('base64')}`;
}

// Small bounded cache for image data URLs. buildOutgoingMessages re-read and
// re-base64-encodes every included image on every turn, which blocked the
// main process on image-heavy threads. Keyed by thread + relPath and
// validated against the file size (pruning or a re-save can't serve stale
// bytes); evicted oldest-first once total encoded size exceeds the cap.
const DATA_URL_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const dataUrlCache = new Map(); // key -> { size, url }
let dataUrlCacheBytes = 0;

function dataUrlCacheRemove(key) {
  const entry = dataUrlCache.get(key);
  if (entry) {
    dataUrlCacheBytes += entry.url.length;
    dataUrlCache.delete(key);
  }
}

function attachmentDataUrlCached(threadId, att) {
  const key = `${threadId}\u0000${att.relPath}`;
  let full;
  try { full = resolveAttachmentPath(threadId, att.relPath); }
  catch { return null; }
  let st;
  try { st = fs.statSync(full); }
  catch { dataUrlCacheRemove(key); return null; } // pruned by retention or missing
  const hit = dataUrlCache.get(key);
  if (hit && hit.size === st.size) {
    dataUrlCache.delete(key); // LRU refresh
    dataUrlCache.set(key, hit);
    return hit.url;
  }
  const buf = fs.readFileSync(full);
  const url = attachmentDataUrl(att.mime || 'application/octet-stream', buf);
  dataUrlCacheRemove(key); // replace any stale-size entry for this key
  dataUrlCache.set(key, { size: st.size, url });
  dataUrlCacheBytes += url.length;
  while (dataUrlCacheBytes > DATA_URL_CACHE_MAX_BYTES && dataUrlCache.size > 1) {
    const oldest = dataUrlCache.keys().next();
    if (oldest.done) break;
    dataUrlCacheRemove(oldest.value);
  }
  return url;
}

function deleteThreadAttachments(threadId) {
  fs.rmSync(threadAttachmentsDir(threadId), { recursive: true, force: true });
  const prefix = `${threadId}\u0000`;
  for (const key of [...dataUrlCache.keys()]) {
    if (key.startsWith(prefix)) dataUrlCacheRemove(key);
  }
}

// Retention policy: remove attachment FILES older than the cutoff (metadata in
// thread JSON stays; missing files render as "expired" in the UI).
function pruneAttachments(days) {
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(ATTACHMENTS_DIR, { withFileTypes: true }); } catch { return 0; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(ATTACHMENTS_DIR, ent.name);
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) { fs.rmSync(full, { force: true }); removed++; }
      } catch { /* ignore */ }
    }
  }
  return removed;
}

module.exports = {
  IMAGE_MIMES, MAX_TEXT_BYTES,
  saveAttachment, readAttachment, attachmentDataUrl, attachmentDataUrlCached, resolveAttachmentPath,
  deleteThreadAttachments, pruneAttachments, registerPending, takePending, clearPendingForThread
};