'use strict';
// Who did what (owner decision 2026-12): the actor is a login session — device + IP — until named logins exist.
const { db } = require('../lib/db');

const KEEP_MS = 365 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY = 500;
const MAX_DETAIL = 600;
const SECRET_KEY = /token|secret|password|passwd|pin|apikey|api_key|authorization|cookie/i;

const insert = db.prepare(`INSERT INTO audit_log (at, session, ip, device, action, target, status, detail)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const prune  = db.prepare('DELETE FROM audit_log WHERE at < ?');
const page   = db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?');
let sincePrune = 0;

// Secrets never reach the table; long values are cut so one paste cannot bloat it.
function redact(value, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 117)}…` : value;
  if (depth > 2) return '…';
  if (Array.isArray(value)) return value.slice(0, 10).map(v => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 30)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

function record({ actor = {}, action, target = null, status = null, detail = null, at = Date.now() }) {
  const text = detail == null ? null : JSON.stringify(redact(detail)).slice(0, MAX_DETAIL);
  insert.run(at, actor.label ?? null, actor.ip ?? null, actor.device ?? null, String(action), target, status, text);
  if (++sincePrune >= PRUNE_EVERY) { sincePrune = 0; prune.run(at - KEEP_MS); }
}

// Newest first, keyset-paged on id so a busy log never skips or repeats a row.
function list({ before = Number.MAX_SAFE_INTEGER, limit = 100 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return page.all(Number(before) || Number.MAX_SAFE_INTEGER, n)
    .map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

// Plain words for the screen; an unknown route still shows its method and path.
const ACTIONS = [
  ['POST', /^\/start$/, 'Started the campaign'], ['POST', /^\/stop$/, 'Stopped the campaign'],
  ['POST', /^\/pause$/, 'Paused the campaign'], ['POST', /^\/resume$/, 'Resumed the campaign'],
  ['POST', /^\/reset$/, 'Reset the campaign screen'], ['POST', /^\/test-send$/, 'Sent a test message'],
  ['POST', /^\/config$/, 'Changed settings'], ['POST', /^\/params$/, 'Changed template values'],
  ['POST', /^\/warmup$/, 'Changed the warm-up'], ['POST', /^\/upload-csv$/, 'Uploaded a contact list'],
  ['POST', /^\/stage-contacts$/, 'Staged contacts from the directory'],
  ['POST', /^\/contacts\/directory$/, 'Added or changed a contact'],
  ['DELETE', /^\/contacts\/directory\//, 'Deleted a contact'],
  ['GET', /^\/contacts\/directory\/(export\.csv|download)$/, 'Downloaded the contact list'],
  ['GET', /^\/campaign\/skips/, 'Downloaded a campaign report'],
  ['POST', /^\/template\/create$/, 'Created a template'], ['DELETE', /^\/template\//, 'Deleted a template'],
  ['POST', /^\/media\/upload$/, 'Uploaded a file'], ['DELETE', /^\/media\/inbound\//, 'Discarded a customer file'],
  ['DELETE', /^\/media\//, 'Deleted a file'], ['POST', /^\/media\/storage\/remove$/, 'Removed stored files'],
  ['POST', /^\/media\/storage\/sweep$/, 'Ran the retention sweep early'],
  ['POST', /^\/media\/inbound\/[^/]+\/preview$/, 'Previewed a customer file'],
  ['POST', /^\/media\/inbound\/[^/]+\/keep$/, 'Kept a customer file'],
  ['POST', /^\/media\/inbound\/[^/]+$/, 'Saved a customer file'],
  ['POST', /^\/inbox\/[^/]+\/reply$/, 'Replied to a customer'], ['POST', /^\/inbox\/[^/]+\/media$/, 'Sent a file to a customer'],
  ['POST', /^\/inbox\/[^/]+\/unread$/, 'Marked a conversation unread'],
  ['POST', /^\/diagnostics\/replay$/, 'Replayed stored webhooks'],
  ['POST', /^\/sessions\/revoke-others$/, 'Signed out every other device'],
];
function describeAction(method, path) {
  const hit = ACTIONS.find(([m, re]) => m === method && re.test(path));
  return hit ? hit[2] : `${method} ${path}`;
}

// Reads are not recorded, except exports: those carry the whole contact list out of the building.
const recordedRead = path => /^\/contacts\/directory\/(export\.csv|download)$/.test(path) || /^\/campaign\/skips/.test(path);

module.exports = { record, list, redact, describeAction, recordedRead };
