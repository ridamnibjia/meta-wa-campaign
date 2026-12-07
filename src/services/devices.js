'use strict';
// Browsers that signed in before: past the server-wide login limit they skip the queue, so a flood of guesses cannot lock the owner out.
const crypto = require('node:crypto');
const { db } = require('../lib/db');

const DEVICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;   // unused this long, the browser queues with everyone else again
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;            // 32 random bytes, base64url, unpadded

const hashOf = token => crypto.createHash('sha256').update(String(token)).digest('hex');
const insertQ = db.prepare('INSERT OR IGNORE INTO known_devices (token_hash, created_at, last_seen) VALUES (?, ?, ?)');
const touchQ  = db.prepare('UPDATE known_devices SET last_seen = ? WHERE token_hash = ? AND last_seen > ?');
const pruneQ  = db.prepare('DELETE FROM known_devices WHERE last_seen <= ?');

// True for a cookie this server issued and that was used within DEVICE_TTL_MS; never throws, the caller is unauthenticated.
function knownDevice(token, now = Date.now()) {
  if (!TOKEN_RE.test(String(token || ''))) return false;
  try { return touchQ.run(now, hashOf(token), now - DEVICE_TTL_MS).changes > 0; } catch { return false; }
}

// Called after a correct password: the same cookie is kept if it is still known, otherwise a new one is issued.
function rememberDevice(token, now = Date.now()) {
  pruneQ.run(now - DEVICE_TTL_MS);
  if (knownDevice(token, now)) return token;
  const fresh = crypto.randomBytes(32).toString('base64url');
  insertQ.run(hashOf(fresh), now, now);
  return fresh;
}

module.exports = { knownDevice, rememberDevice, DEVICE_TTL_MS };
