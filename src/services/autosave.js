'use strict';
// Every file a customer sends, saved by itself where WA_MEDIA_AUTOSAVE=on: as it arrives, and what could not be saved then again and again,
// until Meta deletes it 7 days after the message. How long a saved file stays is a setting of its own (services/retention.js).
const { MEDIA_LIMITS } = require('../config');
const { db } = require('../lib/db');
const { log, emit } = require('../state');
const { saveInbound, keptForGood, INBOUND_TTL_MS } = require('./media');

const MINUTE_MS = 60 * 1000;
const LONGEST_WAIT = 6 * 60;   // minutes between two tries of one file

// Not what the scanner refused, nor what was deleted here (deleted_at): that would be back within the minute.
const unsavedQ = db.prepare(`
  SELECT md.media_id AS id, m.at FROM media md JOIN messages m ON m.wamid = md.wamid
   WHERE md.path IS NULL AND md.deleted_at IS NULL AND md.scan_status IS NOT 'infected' AND m.at > ?
   ORDER BY m.at, m.rowid`);
const keepPreviews = db.prepare('UPDATE media SET provisional = 0 WHERE provisional = 1 AND path IS NOT NULL');

// media_id → {tries, next, why}. In memory: after a restart each file is simply tried at once.
const failed = new Map();
const tries = id => failed.get(id)?.tries ?? 0;

// The next one to fetch, the least tried first: a file that never works does not hold up the others.
let told = null;
function due(now) {
  const rows = unsavedQ.all(now - INBOUND_TTL_MS), waiting = new Set(rows.map(r => r.id));
  for (const id of failed.keys()) if (!waiting.has(id)) failed.delete(id);
  if (!failed.size) told = null;   // the same reason is news again only once nothing was failing
  return rows.filter(r => !(failed.get(r.id)?.next > now)).sort((a, b) => tries(a.id) - tries(b.id))[0];
}

async function run(now) {
  let saved = 0;
  for (let row; (row = due(now)); ) {
    const r = await saveInbound(row.id);
    if (r.ok) { saved++; continue; }
    if (r.scan === 'infected') continue;
    const n = tries(row.id) + 1, why = r.error.replace(/\.$/, '');
    failed.set(row.id, { tries: n, next: now + Math.min(2 ** n, LONGEST_WAIT) * MINUTE_MS, why });
    if (why !== told) log('warn', `A file a customer sent could not be saved: ${why}. It is tried again by itself until Meta deletes it, 7 days after the message.`);
    told = why;
    break;   // whatever is wrong would most likely meet the next one too; a minute later the others go first
  }
  // Once for all of them: a summary reads every thread.
  if (saved) emit('inbox', require('./inbox').summary());
}

// One look at a time; what arrives during one gets another right after it.
let running = null, again = false;
async function looks(now) {
  try { do { again = false; await run(now); } while (again); } finally { running = null; }
}
function look(now = Date.now()) {
  if (!MEDIA_LIMITS.autosave) return Promise.resolve();
  again = true;
  return (running ??= looks(now));
}
const kick = () => { look().catch(e => log('error', `Saving the files customers sent: ${e.message}`)); };

// At boot, before the first retention sweep: a file that was only looked at until now is kept from now on, and what Meta still has is fetched.
function start() {
  if (!MEDIA_LIMITS.autosave) return null;
  keepPreviews.run();
  log('info', `Every file customers send is saved as it arrives and kept ${keptForGood() ? 'for good' : `${MEDIA_LIMITS.retentionDays} days`}.`);
  kick();
  const timer = setInterval(kick, MINUTE_MS);
  timer.unref();
  return timer;
}

// For the chat: null when nothing is to come, '' when its turn is still to come, else why it is not here, in words.
function whyUnsaved(row, now = Date.now()) {
  if (!MEDIA_LIMITS.autosave || row.deleted_at) return null;
  if (row.scan_status === 'infected') return `It matched a malware signature (${row.scan_signature}), so it is not saved.`;
  if (now - row.at > INBOUND_TTL_MS) return null;
  const why = failed.get(row.media_id)?.why;
  return why ? `Not saved yet: ${why}. It is tried again by itself.` : '';
}

// For the Storage and Diagnostics pages: how many are not here yet, why, and when Meta deletes the first of them. null where files are fetched on request.
function unsaved(now = Date.now()) {
  if (!MEDIA_LIMITS.autosave) return null;
  const rows = unsavedQ.all(now - INBOUND_TTL_MS);
  return { files: rows.length, why: rows.map(r => failed.get(r.id)?.why).find(Boolean) ?? null, until: rows.length ? rows[0].at + INBOUND_TTL_MS : null };
}

module.exports = { look, kick, start, whyUnsaved, unsaved };
