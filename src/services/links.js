'use strict';
// Private download links for forwarded files Meta's /media will not carry (zip and the like): unguessable, 24 hours, hash-only.
const fs = require('fs');
const crypto = require('node:crypto');
const { CFG, MEDIA_DIR } = require('../config');
const { db } = require('../lib/db');
const { log } = require('../state');
const { getInbound, inboundPath, insideDir, discardInbound } = require('./media');
const { effectiveRisk, downloadName } = require('../lib/filerisk');

const LINK_TTL_MS = 24 * 60 * 60 * 1000;
// Bytes held on disk only for live links; past it a file goes as a note, so one sender's archives cannot fill the disk for a day. Mutable for a test.
const LINK_BUDGET = { bytes: 1024 * 1024 * 1024 };
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;   // 32 random bytes, base64url, unpadded

const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex');
// Compared even when nothing matched, so a miss and a near-miss cost the same.
const DUMMY = hashToken('no such link');

const insertLink = db.prepare(`INSERT INTO forward_links (token_hash, media_id, wamid, filename, size, own_bytes, created_at, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const byHash   = db.prepare('SELECT * FROM forward_links WHERE token_hash = ?');
const dropQ    = db.prepare('DELETE FROM forward_links WHERE token_hash = ?');
const countQ   = db.prepare('UPDATE forward_links SET downloads = downloads + 1 WHERE token_hash = ?');
const expiredQ = db.prepare('SELECT token_hash, media_id, own_bytes FROM forward_links WHERE expires_at <= ?');
const liveForQ = db.prepare('SELECT 1 AS ok FROM forward_links WHERE media_id = ? AND expires_at > ? LIMIT 1');
const heldBytesQ = db.prepare('SELECT coalesce(sum(size), 0) AS n FROM forward_links WHERE own_bytes = 1 AND expires_at > ?');
const linkBytesHeld = (now = Date.now()) => heldBytesQ.get(now).n;

// The token leaves this function once, in the returned url; only its SHA-256 is written.
function createLink({ mediaId, wamid, filename, size, ownBytes = false }, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = hashToken(token);
  const expiresAt = now + LINK_TTL_MS;
  insertLink.run(hash, String(mediaId), String(wamid), filename ?? null, size ?? null, ownBytes ? 1 : 0, now, expiresAt);
  return { token, hash, expiresAt, url: CFG.publicUrl ? `${CFG.publicUrl}/f/${token}` : null };
}

const dropLink = hash => dropQ.run(hash).changes > 0;

// What GET /f/:token may stream, or null — unknown, malformed, expired, unsafe or missing all answer the same.
function openLink(token, { now = Date.now(), count = true } = {}) {
  const ok = TOKEN_RE.test(String(token || ''));
  const hash = hashToken(ok ? token : '');
  const row = ok ? byHash.get(hash) : null;
  const match = crypto.timingSafeEqual(Buffer.from(row?.token_hash || DUMMY, 'hex'), Buffer.from(hash, 'hex'));
  if (!row || !match || row.expires_at <= now) return null;
  const media = getInbound(row.media_id);
  if (!media?.path || media.scan_status === 'infected' || effectiveRisk(media.risk, media.scan_status) === 'block') return null;
  const file = inboundPath(media);
  if (!insideDir(MEDIA_DIR, file) || !fs.existsSync(file)) return null;
  if (count) countQ.run(hash);
  const name = downloadName({ filename: row.filename || media.filename, mime: media.mime_type, type: 'document', at: media.message_at });
  return { file, filename: name.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 200) };
}

// Hourly, from the retention sweep: an expired link goes, and so do the bytes its forward fetched, through discardInbound's guards.
function sweepLinks({ now = Date.now() } = {}) {
  let removed = 0, freed = 0;
  for (const l of expiredQ.all(now)) {
    dropQ.run(l.token_hash);
    removed++;
    if (!l.own_bytes || liveForQ.get(l.media_id, now)) continue;
    // A kept file is refused here by discardInbound itself: a forward's link never deletes what an operator kept.
    const r = discardInbound(l.media_id);
    if (r.ok) freed += r.freed || 0;
    else if (!/kept on purpose/.test(r.error || '')) log('warn', `Could not remove a linked file after its link expired — ${r.error}`);
  }
  if (removed) log('info', `Removed ${removed} expired download link${removed === 1 ? '' : 's'}`);
  return { removed, freed };
}

module.exports = { createLink, dropLink, openLink, sweepLinks, hashToken, linkBytesHeld, LINK_TTL_MS, LINK_BUDGET };
