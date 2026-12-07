'use strict';
// Forwarding: every inbound message is copied to one person's own WhatsApp
// (the "mirror", Settings › Forwarding), because dealers write to the business
// number and nobody watches the dashboard inbox.
//
// Never a template (owner decision): forwards and the reminder are service messages, sent only inside the window the
// mirror opens by writing in — the first 1,000 delivered a month are free, then about ₹0.115 each (servicecount.js).
//
// The one promise this module keeps above all: a dealer's enquiry is never
// LOST in silence. Every way a forward can fail ends in one of three places —
// still queued (and the Settings card says why), sent as a note naming what
// could not go, or given up on with the sender named on the card.
const fs = require('fs');
const { CFG, LIMITS, MEDIA_DIR, LOCALE } = require('../config');
const { db } = require('../lib/db');
const { S, log, sleep } = require('../state');
const { graphSend } = require('./graph');
const { recordOutbound, heldTagged } = require('./messages');
const { requestNeverSent } = require('../lib/errors');
const { WINDOW_MS, CAPTION_LIMIT, describe } = require('./inbox');
const { saveInbound, inboundPath, uploadMedia, insideDir, discardInbound, MEDIA_KINDS } = require('./media');
const { createLink, dropLink, linkBytesHeld, LINK_BUDGET } = require('./links');
const { serviceHistory } = require('./servicecount');
const { effectiveRisk, bareMime } = require('../lib/filerisk');
const { istDateTime } = require('../lib/schedule');
const { whoLabel } = require('../lib/phone');

// Meta allows roughly one message every six seconds from one business number
// to ONE recipient (131056, the pair rate limit), with short bursts tolerated
// and then penalised. Every send in this module goes to the same person, so a
// held backlog of forty released at once would trip it on the third. An
// object so test.js can shorten it; nothing else may.
const PACE = { gapMs: 6000 };

// A failure about the forward itself is retried with a back-off — 2, 10, then
// 30 minutes, long enough to outlast a virus scanner reloading its signatures
// or a Meta hiccup — and given up on at the fourth. On the last try a file
// that still cannot go is sent as a text note instead, so the enquiry arrives.
const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [2, 10, 30].map(m => m * 60 * 1000);

// A lead of 24 hours or more would remind the moment the mirror replied, and
// every reply to the reminder would trigger the next one. Twelve hours is
// already a reminder at the window's midpoint.
const REMIND_MAX_MINS = 720;

const TICK_MS = 60 * 1000;

// Meta's own type for what the Cloud API cannot relay — view-once media, polls,
// live location. 'unknown' is the older name for the same thing. There is
// nothing to forward but "something arrived", which the owner chose to skip.
const SKIP_TYPES = new Set(['unsupported', 'unknown']);

const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'];
const CAPTIONED = new Set(['image', 'video', 'document']);
const MEDIA_IN = `('${MEDIA_TYPES.join("', '")}')`;

// Files from one sender per rolling hour; past it the rest become one note an hour. An object so test.js can lower it.
const MEDIA_CAP = { perHour: 10 };
const HOUR_MS = 60 * 60 * 1000;

// ── How a failure is treated ───────────────────────────────────────────────────
// STOP: a fault about the mirror, the account or the network, not about the
// message. Every send would fail the same way, so the drain stops WITHOUT
// charging the row — it must still be there, untouched, when the fault
// clears — and the Settings card says "not forwarding — <why>".
//   -1 network · 1/2/4 Meta-wide · 10/33/190/200 token and permission ·
//   368/131031/131042/131045/133010 account · 131048 spam throttle ·
//   131047 window · 131056/130429 rate limits · 131026/131021 the mirror
//   cannot receive (or IS the business number), fixed in Settings.
// Everything else — 131000 "something went wrong", an HTTP 5xx, a refused
// payload — is charged and backed off, so one message Meta always chokes on
// cannot hold every enquiry behind it forever.
const STOP = new Set([
  -1, 1, 2, 4, 10, 33, 190, 200, 368, 80007,
  130429, 131016, 131021, 131026, 131031, 131042, 131045, 131047, 131048, 131056, 133010,
]);
const isStop = code => STOP.has(Number(code));
// Arriving by webhook after an accept, these mean "the mirror cannot take a
// message now" — the window is shut, or the number cannot receive. The window
// is latched shut until the mirror writes again, or re-sending would loop:
// accept, refuse, re-queue, accept… for the rest of the window.
const LATCH = new Set([131047, 131026, 131021]);
// Arriving by webhook, every OTHER stop code — billing, account, the spam or
// rate throttle — pauses the whole queue for a while instead. Nothing latches
// those, so without a pause the next tick would send, Meta would accept and
// refuse again, and the loop would run all window long (and push real
// campaign failures out of the 50-entry failure log).
const RATE = new Set([131056, 130429]);
const pauseFor = code => (RATE.has(Number(code)) ? 2 : 15) * 60 * 1000;

// Out of tries, the "could not be forwarded" notice gets this many tries of its
// own before the row is given up on — a Graph outage that outlasted the four
// tries is likely to fail the first notice too.
const NOTICE_TRIES = 2;

const insertForward = db.prepare('INSERT OR IGNORE INTO forwards (wamid, queued_at) VALUES (?, ?)');
// Oldest first, among those not backing off. A row backing off lets the ones
// behind it go: ordering matters less than nobody being stuck behind one bad
// message.
const nextForwardQ  = db.prepare(`SELECT wamid, attempts FROM forwards
  WHERE sent_at IS NULL AND gave_up_at IS NULL AND (next_try_at IS NULL OR next_try_at <= ?)
  ORDER BY queued_at, rowid LIMIT 1`);
const pendingCountQ = db.prepare('SELECT count(*) AS n FROM forwards WHERE sent_at IS NULL AND gave_up_at IS NULL');
// error is overwritten, not cleared: a note sent in place of a file records why.
const markSent      = db.prepare('UPDATE forwards SET sent_at = ?, sent_wamid = ?, error = ? WHERE wamid = ?');
const noteError     = db.prepare('UPDATE forwards SET error = ? WHERE wamid = ?');
// In SQL, like run_recipients.attempts: read-modify-write in JS would hand the
// row a free attempt on every crash between the read and the write. The CASE
// reads the OLD attempts, so the first failure waits BACKOFF_MS[0].
const BACKOFF_CASE = `? + CASE attempts WHEN 0 THEN ${BACKOFF_MS[0]} WHEN 1 THEN ${BACKOFF_MS[1]} ELSE ${BACKOFF_MS[2]} END`;
const chargeAttempt = db.prepare(`UPDATE forwards SET attempts = attempts + 1, error = ?, next_try_at = ${BACKOFF_CASE}
  WHERE wamid = ?`);
const giveUp        = db.prepare('UPDATE forwards SET gave_up_at = ? WHERE wamid = ?');
const bySentWamid   = db.prepare('SELECT wamid FROM forwards WHERE sent_wamid = ?');
// Both guarded on the wamid the row still carries, so a redelivered or
// replayed failure webhook — or a stale one for an earlier attempt — changes
// nothing.
const repend        = db.prepare('UPDATE forwards SET sent_at = NULL, sent_wamid = NULL, error = ? WHERE sent_wamid = ?');
const rependCharged = db.prepare(`UPDATE forwards SET sent_at = NULL, sent_wamid = NULL, error = ?,
  attempts = attempts + 1, next_try_at = ${BACKOFF_CASE} WHERE sent_wamid = ?`);
// A capped row is settled, not sent: walk idx_forwards_sent_at newest first to the last real send.
const lastSentQ     = db.prepare('SELECT sent_at AS at FROM forwards WHERE sent_at IS NOT NULL AND capped_at IS NULL ORDER BY sent_at DESC LIMIT 1');
const gaveUpSinceQ  = db.prepare(`SELECT f.gave_up_at AS at, f.error, m.wa_id AS waId, m.at AS writtenAt, t.name, t.username
  FROM forwards f LEFT JOIN messages m ON m.wamid = f.wamid LEFT JOIN threads t ON t.wa_id = m.wa_id
  WHERE f.gave_up_at >= ? ORDER BY f.gave_up_at DESC LIMIT 20`);
const headErrorQ    = db.prepare(`SELECT error FROM forwards
  WHERE sent_at IS NULL AND gave_up_at IS NULL AND error IS NOT NULL ORDER BY queued_at, rowid LIMIT 1`);
const getThread     = db.prepare('SELECT name, username, last_inbound_at FROM threads WHERE wa_id = ?');
const getMessage    = db.prepare("SELECT wa_id, type, body, raw, at FROM messages WHERE wamid = ? AND dir = 'in'");
const sentAtQ       = db.prepare('SELECT at FROM messages WHERE wamid = ?');
const claimReminder = db.prepare('INSERT OR IGNORE INTO forward_reminders (window_start, sent_at) VALUES (?, ?)');
const releaseReminder = db.prepare('DELETE FROM forward_reminders WHERE window_start = ?');
const pruneReminders  = db.prepare('DELETE FROM forward_reminders WHERE sent_at < ?');
const reminderForQ    = db.prepare('SELECT sent_at FROM forward_reminders WHERE window_start = ?');
// The flood cap (C12): files this sender had forwarded in the last hour; CROSS JOIN keeps the hour's range seek outermost.
const filesSentQ    = db.prepare(`SELECT count(*) AS n FROM forwards f CROSS JOIN messages m ON m.wamid = f.wamid
  WHERE f.sent_at >= ? AND f.capped_at IS NULL AND m.wa_id = ? AND m.type IN ${MEDIA_IN}`);
// Every pending file from that sender is settled at once without a fetch — the bytes are what the cap protects.
const capPendingQ   = db.prepare(`UPDATE forwards SET sent_at = ?, capped_at = ?, error = 'Over the hourly file limit for this sender — not forwarded'
  WHERE sent_at IS NULL AND gave_up_at IS NULL
    AND wamid IN (SELECT wamid FROM messages WHERE wa_id = ? AND dir = 'in' AND type IN ${MEDIA_IN})`);
const unnotedQ      = db.prepare(`SELECT m.wa_id AS waId, count(*) AS n FROM forwards f CROSS JOIN messages m ON m.wamid = f.wamid
  WHERE f.capped_at IS NOT NULL AND f.noted_at IS NULL GROUP BY m.wa_id`);
const cappedTodayQ  = db.prepare('SELECT count(*) AS n FROM forwards WHERE sent_at >= ? AND capped_at IS NOT NULL');
// Taken only when the sender's last note is an hour old (or there is none), so one sender gets one note an hour.
const claimCapNote  = db.prepare(`INSERT INTO forward_cap_notes (wa_id, noted_at) VALUES (?, ?)
  ON CONFLICT(wa_id) DO UPDATE SET noted_at = excluded.noted_at WHERE forward_cap_notes.noted_at <= ?`);
const capNoteQ      = db.prepare('SELECT noted_at FROM forward_cap_notes WHERE wa_id = ?');
const restoreCapNote = db.prepare('UPDATE forward_cap_notes SET noted_at = ? WHERE wa_id = ?');
const dropCapNote   = db.prepare('DELETE FROM forward_cap_notes WHERE wa_id = ?');
const markNoted     = db.prepare(`UPDATE forwards SET noted_at = ?
  WHERE capped_at IS NOT NULL AND noted_at IS NULL AND capped_at <= ?
    AND wamid IN (SELECT wamid FROM messages WHERE wa_id = ? AND dir = 'in')`);
const setNoteWamid  = db.prepare('UPDATE forward_cap_notes SET note_wamid = ? WHERE wa_id = ?');
const noteByWamidQ  = db.prepare('SELECT wa_id, noted_at FROM forward_cap_notes WHERE note_wamid = ?');
// A refused note: its files are unannounced again; a fault about the mirror also hands the hour back.
const unnoteQ       = db.prepare(`UPDATE forwards SET noted_at = NULL
  WHERE noted_at = ? AND capped_at IS NOT NULL AND wamid IN (SELECT wamid FROM messages WHERE wa_id = ? AND dir = 'in')`);
const releaseNoteQ  = db.prepare('UPDATE forward_cap_notes SET note_wamid = NULL, noted_at = CASE WHEN ? THEN 0 ELSE noted_at END WHERE wa_id = ?');

// Whole minutes 0–720. Same rule as parseRetryCount: a JS integer or a string
// of digits, never a coercion — '' and 1.5 are refusals, not 0 and 1.
function parseRemindMins(raw) {
  const ok = n => Number.isInteger(n) && n >= 0 && n <= REMIND_MAX_MINS;
  if (typeof raw === 'number') return ok(raw) ? raw : null;
  if (typeof raw === 'string' && /^\d{1,4}$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return ok(n) ? n : null;
  }
  return null;
}

// ── In-memory state, all of it recoverable ─────────────────────────────────────
// The latch: Meta said this window is shut (or the mirror cannot receive).
// Keyed on the number AND the window start, so a newer message from the
// mirror, or a different number in Settings, lifts it. Lost on restart, which
// costs at most one more refusal.
let refusedWindow = null;      // { to, at }
// Why the drain last stopped without sending, for the Settings card. Cleared
// by the next accepted send or a settings change.
let stopped = null;            // { error, at, pause } — pause: set by a timed pause, cleared when it ends
// A queue-wide pause set by a late refusal that is about the account or a rate
// limit (see RATE above). Until it passes, nothing is sent.
let pausedUntil = 0;
// Sends Meta did not answer, each within 30 minutes of the last; each pauses the queue longer (1, 2, 4, 8, then 15 minutes).
let noAnswer = 0;
let lastNoAnswerAt = 0;
// Audio/sticker forwards whose "From …" header already went: a retry after a
// STOP sends only the file. In memory — a restart costs one repeated header.
const headerSent = new Set();
// Inbound files THIS module downloaded. Their bytes exist only to be passed on,
// so they are discarded the moment the forward is settled — not left for the
// preview sweep's 24 hours, which a burst of videos would turn into gigabytes
// on a small shared server. Kept while a retry may still need them. A restart
// forgets the set, and the preview sweep is the fallback.
const fetchedHere = new Set();

// Settled = sent, or sent as a note: the bytes are no longer needed.
// discardInbound refuses a file an operator chose to Keep, and keeps shared
// bytes another message points at (dropBytes' sibling guard).
function releaseBytes(mediaId) {
  if (!mediaId || !fetchedHere.delete(mediaId)) return;
  const r = discardInbound(mediaId);
  if (!r.ok && !/kept on purpose/.test(r.error || '')) log('warn', `Forwarding: could not remove a forwarded file — ${r.error}`);
}
let reminderError = null;
// Sends Meta accepted whose markSent failed (disk full). Never re-sent by this
// process; re-marked on the next pass.
const acceptedUnmarked = new Map();   // forwards.wamid → { at, wamid, note }

function windowState(now = Date.now()) {
  const to = S.config.forwardTo;
  const t = to ? getThread.get(to) : null;
  const lastInboundAt = t?.last_inbound_at || 0;
  const closesAt = lastInboundAt ? lastInboundAt + WINDOW_MS : null;
  const refused = !!lastInboundAt && refusedWindow?.to === to && refusedWindow.at === lastInboundAt;
  return { open: !!lastInboundAt && now < closesAt && !refused, closesAt, lastInboundAt, refused };
}

// `sentAt` is when the refused message was sent. A refusal about a send made
// BEFORE the mirror's latest message is about a window that has already been
// replaced — latching would shut the new, open one.
function latchRefused(sentAt = Date.now()) {
  const to = S.config.forwardTo;
  const t = to ? getThread.get(to) : null;
  if (t?.last_inbound_at && t.last_inbound_at <= sentAt) refusedWindow = { to, at: t.last_inbound_at };
}

// ── Enqueue ────────────────────────────────────────────────────────────────────
// Called by services/ingest.js for EVERY inbound message in an envelope, new
// or redelivered: the INSERT is OR IGNORE on the wamid, so a redelivery or a
// replay cannot queue twice, and a message whose first enqueue a crash
// interrupted is queued by its replay. Only messages written after forwarding
// was switched on — turning it on must not forward history.
function enqueue(m, waId) {
  if (!S.config.forwardEnabled || !S.config.forwardTo) return false;
  if (!m?.id || SKIP_TYPES.has(m.type)) return false;
  // The mirror's own messages are what keeps the window open — "ok", a thumbs
  // up — and forwarding them back to the mirror is an echo, not an enquiry.
  if (waId === S.config.forwardTo) return false;
  // A reaction with no emoji is the customer REMOVING a reaction.
  if (m.type === 'reaction' && !m.reaction?.emoji) return false;
  // Meta stamps whole seconds; the +1 s keeps a message from the second the
  // switch was flipped.
  const at = Number(m.timestamp) ? Number(m.timestamp) * 1000 : Date.now();
  if (at + 1000 < (S.config.forwardEnabledAt || 0)) return false;
  return insertForward.run(m.id, Date.now()).changes > 0;
}

// ── Sending ────────────────────────────────────────────────────────────────────
let lastSendAt = 0;

async function pace() {
  const wait = lastSendAt + PACE.gapMs - Date.now();
  if (wait > 0) await sleep(wait);
}

const clamp = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// One message to the mirror. Every send to that number goes through here, so
// the pacing above cannot be bypassed, and every accepted send gets its row in
// `messages` — the status webhooks Meta sends for it then find a row instead
// of filling the held-status map. Recorded as text/image/…, run_id NULL: never
// 'template', so the daily cap (sentSince) and the campaign counts ignore it.
// Never throws. `failure` is a status that beat this bookkeeping; the CALLER
// hands it to onDeliveryFailure once the forward row carries this wamid —
// before that, nothing could match it.
// The forward being sent, echoed by Meta on its statuses, so a try that got no answer can be recognised before a second one.
let sendTag = null;
const fwdTag = rowWamid => `fwd:${rowWamid}`;

async function sendToMirror(msg, { type, body }) {
  await pace();
  const to = S.config.forwardTo;
  let res, data;
  try {
    ({ res, data } = await graphSend('POST', `${CFG.phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...msg,
        ...(sendTag ? { biz_opaque_callback_data: sendTag } : {}) }));
  } catch (e) {
    lastSendAt = Date.now();
    // A request that may have reached Meta is not repeated at once: charged and backed off, and Meta's report is asked first.
    if (!requestNeverSent(e)) {
      return { ok: false, code: -2, stop: false, error: `No answer from Meta (${e.message}) — it may already have arrived, so it is checked before any second try` };
    }
    return { ok: false, code: -1, stop: true, error: `Could not reach graph.facebook.com: ${e.message}` };
  }
  lastSendAt = Date.now();
  const wamid = data?.messages?.[0]?.id;
  if (!res.ok || !wamid) {
    const code = data?.error?.code ?? 0;
    if (Number(code) === 131047) latchRefused();
    return { ok: false, code, stop: isStop(code),
             error: `${data?.error?.message || `Send failed (HTTP ${res.status})`}${code ? ` [${code}]` : ''}` };
  }
  // Meta has the message: whatever happens to our bookkeeping now, this is a
  // send, and reporting it as a failure would send it again.
  let failure = null;
  try { failure = recordOutbound({ wamid, waId: to, name: getThread.get(to)?.name, type, body }); }
  catch (e) { log('error', `Forwarding: sent ${wamid} but could not record it — ${e.message}`); }
  return { ok: true, wamid, failure };
}

const sendText = (body, record = body) =>
  sendToMirror({ type: 'text', text: { body: clamp(body, LIMITS.textMessage) } },
               { type: 'text', body: clamp(record, LIMITS.textMessage) });

function senderOf(waId) {
  const t = getThread.get(waId);
  return whoLabel(waId, t?.name, t?.username);
}

// The time it was WRITTEN, not forwarded: a held message can arrive hours
// late, and the mirror needs to know how long the dealer has been waiting.
const header = msg => `From ${senderOf(msg.wa_id)} · ${istDateTime(msg.at)}`;

const LABEL = { image: 'Photo', video: 'Video', document: 'Document', audio: 'Audio', sticker: 'Sticker' };

// saveInbound answers in sentences, not codes. These say the file itself can
// never be fetched; anything else — a network blip, a 5xx, a scanner that is
// restarting, a full disk, a truncated download — may well work later, so it
// is backed off and retried, and only the LAST try turns it into a note.
const FILE_GONE = /malware|no longer has this file|over this server|carried no media id/i;

// A media forward: fetched through saveInbound — size cap, free-space floor,
// checksum, ClamAV, classify, every check an operator's Preview runs, and as
// a PROVISIONAL fetch, so the bytes fall under the preview sweep rather than
// the 90-day retention — then uploaded to this number's /media and sent.
async function forwardMedia(m, msg, head, lastTry) {
  const r = await forwardMediaNow(m, msg, head, lastTry);
  // A stop or a charged failure will be retried and can reuse the bytes; a link's bytes stay until the link expires.
  if (r.ok && !r.linked) releaseBytes(m[msg.type]?.id);
  return r;
}

const UPLOADABLE = new Set(Object.values(MEDIA_KINDS).flatMap(k => k.types));
const refusesFile = up => Number(up.code) === 131053 || (up.code !== -1 && /\b(type|mime|format|unsupported)\b/i.test(up.error || ''));

const sizeText = n => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

// One text carrying a private 24-hour link (services/links.js). The transcript copy masks the token: it is a credential.
async function linkInstead({ desc, msg, row, file, head, caption, label, note, why }) {
  if (!CFG.publicUrl) return note(`${why}; set PUBLIC_URL in .env to enable download links`);
  const filename = desc.filename || row.filename || 'document';
  const size = fs.statSync(file).size;
  const own = fetchedHere.has(desc.id);
  if (own && linkBytesHeld() + size > LINK_BUDGET.bytes) {
    return note(`${why}, and files waiting behind download links already hold ${sizeText(linkBytesHeld())} of this server's disk`);
  }
  const l = createLink({ mediaId: desc.id, wamid: msg.wamid, filename, size, ownBytes: own });
  // The owner is told when the scanner did not read it: too large for clamd, or no scanner configured.
  const scan = row.scan_status === 'clean' ? '' : `\n⚠ Not virus-scanned${row.scan_status === 'oversize' ? ' (too large for the scanner)' : ''} — open it only if you expected it.`;
  const line = `${head}\n\n[${label}: ${filename}, ${sizeText(size)}]${scan}\nDownload (expires ${istDateTime(l.expiresAt)}): `;
  const tail = caption ? `\n\n${caption}` : '';
  const r = await sendText(`${line}${l.url}${tail}`, `${line}${CFG.publicUrl}/f/…${tail}`);
  if (!r.ok) {
    // No answer: the text may already be in the mirror's chat, so its link stays live and owns the bytes from now on.
    if (r.code === -2) fetchedHere.delete(desc.id); else dropLink(l.hash);
    return r;
  }
  // The link now owns the bytes; the hourly sweep removes them with it (sweepLinks).
  fetchedHere.delete(desc.id);
  log('info', `Forwarding: message ${msg.wamid} went as a download link, expiring ${istDateTime(l.expiresAt)} — ${why}`);
  return { ...r, linked: true };
}

async function forwardMediaNow(m, msg, head, lastTry) {
  const type = msg.type;
  const desc = m[type] || {};
  const label = type === 'audio' && desc.voice ? 'Voice note' : LABEL[type];
  const caption = String(desc.caption || '').trim();
  const note = async why => {
    const r = await sendText(`${head}\n\n[${label}${desc.filename ? `: ${desc.filename}` : ''}] not forwarded — ${why}. `
      + `Open the dashboard inbox to see it.${caption ? `\n\n${caption}` : ''}`);
    return r.ok ? { ...r, note: `${label} sent as a note — ${why}` } : r;
  };

  if (!desc.id) return note('WhatsApp sent no file with it');

  const got = await saveInbound(desc.id, { provisional: true });
  // Not `already` or `restored`: bytes an operator's Preview or Save put on disk are theirs, even re-fetched.
  if (got.ok && !got.already && !got.promoted && !got.restored) fetchedHere.add(desc.id);
  if (!got.ok) {
    if (/not configured/i.test(got.error || '')) return { ok: false, stop: true, error: got.error };
    if (FILE_GONE.test(got.error || '') || lastTry) return note(String(got.error).replace(/\.$/, ''));
    return { ok: false, error: `Could not fetch the ${label.toLowerCase()} — ${got.error}` };
  }
  const row = got.media;
  if (effectiveRisk(row.risk, row.scan_status) === 'block') {
    return note('the file type is one this app blocks as unsafe');
  }
  const file = inboundPath(row);
  if (!insideDir(MEDIA_DIR, file) || !fs.existsSync(file)) return note('the downloaded file is missing on the server');

  const mime = bareMime(row.mime_type || desc.mime_type) || 'application/octet-stream';
  // Meta's /media takes only its listed types — never an archive — so a document of any other type goes as a private link.
  if (type === 'document' && !UPLOADABLE.has(mime)) {
    return linkInstead({ desc, msg, row, file, head, caption, label, note, why: `WhatsApp cannot send this type of file (${mime})` });
  }
  // A file-backed Blob streams from disk: a 100 MB document is never held in memory whole.
  const up = await uploadMedia(await fs.openAsBlob(file, { type: mime }), mime, desc.filename || `whatsapp-${type}`);
  if (!up.ok) {
    // -1 is uploadMedia's catch-all, which a local fault reaches too, so it is
    // backed off rather than allowed to stop the whole queue.
    if (up.code !== -1 && isStop(up.code)) return { ok: false, stop: true, code: up.code, error: up.error };
    // A refusal of the file itself (131053, a type Meta will not take) never improves on a retry; a link does.
    if (type === 'document' && refusesFile(up)) {
      return linkInstead({ desc, msg, row, file, head, caption, label, note, why: `WhatsApp would not take the file (${up.error})` });
    }
    return lastTry ? note(`WhatsApp would not take the file back (${up.error})`)
                   : { ok: false, code: up.code, error: `Could not re-upload the ${label.toLowerCase()} — ${up.error}` };
  }

  const recordBody = `${head}\n[${label}] ${caption || desc.filename || ''}`.trim();
  const send = async () => {
    if (CAPTIONED.has(type)) {
      const media = { id: up.mediaId, caption: clamp(caption ? `${head}\n\n${caption}` : head, CAPTION_LIMIT) };
      if (type === 'document') media.filename = desc.filename || 'document';
      return sendToMirror({ type, [type]: media }, { type, body: recordBody });
    }
    // Audio and stickers carry no caption, so who sent it goes first as text.
    // ponytail: a failure between the two sends repeats the header on the
    // retry. Worth a two-phase row only if it is ever seen.
    if (!headerSent.has(msg.wamid)) {
      // Tagged apart from the file, so a header that arrived never reads as the forward itself arriving.
      const keep = sendTag;
      sendTag = keep && `${keep}:head`;
      let h;
      try { h = await sendText(`${head}\n\n${label} ↓`); } finally { sendTag = keep; }
      if (!h.ok) return h;
      headerSent.add(msg.wamid);
      // Matches no forward row (only the file's wamid is kept), but a held
      // 131047 for it must still latch the window.
      if (h.failure) onDeliveryFailure(h.failure);
    }
    return sendToMirror({ type, [type]: { id: up.mediaId } }, { type, body: recordBody });
  };
  const r = await send();
  // Not on no answer: the file may have arrived, and a note saying it was refused would be false.
  if (!r.ok && !r.stop && r.code !== -2 && lastTry) return note(`WhatsApp refused to send the file (${r.error})`);
  return r;
}

async function forwardOne(row) {
  const msg = getMessage.get(row.wamid);
  if (!msg) return { ok: false, fatal: true, error: 'the original message is no longer in the database' };
  let m = {};
  try { m = JSON.parse(msg.raw || '{}') || {}; } catch { /* body still carries the text */ }
  const head = header(msg);
  const lastTry = row.attempts + 1 >= MAX_ATTEMPTS;

  if (MEDIA_TYPES.includes(msg.type)) return forwardMedia(m, { ...msg, wamid: row.wamid }, head, lastTry);

  if (msg.type === 'location' && m.location) {
    const l = m.location;
    const place = [l.name, l.address].filter(Boolean).join(', ');
    return sendText(`${head}\n\n📍 Location${place ? `: ${place}` : ''}\nhttps://maps.google.com/?q=${l.latitude},${l.longitude}`);
  }
  if (msg.type === 'contacts' && Array.isArray(m.contacts)) {
    const cards = m.contacts.map(c => [c.name?.formatted_name || 'Contact',
      ...(c.phones || []).map(p => p.phone || p.wa_id).filter(Boolean)].join(' — '));
    return sendText(`${head}\n\n👤 Shared contact:\n${cards.join('\n')}`);
  }
  return sendText(`${head}\n\n${msg.body || describe(m)}`);
}

// ── The reminder ───────────────────────────────────────────────────────────────
// A service message inside the window like any forward; claimed before the send and released on failure, so once per window.
async function maybeRemind(now = Date.now()) {
  const mins = S.config.forwardRemindMins;
  if (!mins) return;
  const w = windowState(now);
  if (!w.open || now < w.closesAt - mins * 60 * 1000) return;
  if (!claimReminder.run(w.lastInboundAt, now).changes) return;
  pruneReminders.run(now - 30 * 24 * 60 * 60 * 1000);

  const waiting = pendingCountQ.get().n;
  const text = `⏰ Dealer-message forwarding pauses at ${istDateTime(w.closesAt)} (${LOCALE.tzLabel}).\n`
    + 'Reply anything — even "ok" — to keep it on for another 24 hours.'
    + (waiting ? `\n${waiting} message${waiting === 1 ? '' : 's'} waiting to be forwarded.` : '');
  const r = await sendText(text);
  if (r.ok) {
    reminderError = null;
    log('info', `Forwarding: reminder sent to +${S.config.forwardTo} — window closes ${istDateTime(w.closesAt)}`);
    if (r.failure) onDeliveryFailure(r.failure);
  } else if (r.code === -2) {
    // It may have arrived, so the claim is kept: one reminder a window, never one a minute into the silence.
    reminderError = r.error;
    pauseNoAnswer(r.error);
  } else {
    releaseReminder.run(w.lastInboundAt);
    if (reminderError !== r.error) log('warn', `Forwarding: reminder to +${S.config.forwardTo} failed — ${r.error}`);
    reminderError = r.error;
  }
}

// ── The flood cap (C12) ────────────────────────────────────────────────────────
// A file from a sender already at the hourly cap settles every pending file of theirs without a fetch; texts are never capped.
function capIfFlooding(row, now = Date.now()) {
  const msg = getMessage.get(row.wamid);
  if (!msg || !MEDIA_TYPES.includes(msg.type)) return false;
  if (filesSentQ.get(now - HOUR_MS, msg.wa_id).n < MEDIA_CAP.perHour) return false;
  const n = capPendingQ.run(now, now, msg.wa_id).changes;
  log('warn', `Forwarding: ${senderOf(msg.wa_id)} sent more than ${MEDIA_CAP.perHour} files in an hour — ${n} not forwarded; the mirror gets one note`);
  return true;
}

// One note per sender per hour for what the cap held back. false = a stop code, so the drain must end.
async function announceCapped(now = Date.now()) {
  for (const { waId, n } of unnotedQ.all()) {
    const prev = capNoteQ.get(waId)?.noted_at ?? null;
    if (!claimCapNote.run(waId, now, now - HOUR_MS).changes) continue;
    const r = await sendText(`📎 ${senderOf(waId)} sent ${n} more file${n === 1 ? '' : 's'} — see the inbox.\n`
      + `Forwarding passes on at most ${MEDIA_CAP.perHour} files an hour from one sender.`);
    if (r.ok) {
      // Stamped with the claim's time, so a late refusal can find exactly the files this note announced.
      markNoted.run(now, now, waId);
      setNoteWamid.run(r.wamid, waId);
      if (r.failure) onDeliveryFailure(r.failure);
      continue;
    }
    // No answer: the claim is kept (the note may have arrived) and the pass ends, like a forward that got none.
    if (r.code === -2) { pauseNoAnswer(r.error); return false; }
    // A fault about the mirror hands the claim back; any other keeps it, so a note Meta refuses is retried hourly, not per tick.
    if (r.stop) {
      if (prev == null) dropCapNote.run(waId); else restoreCapNote.run(prev, waId);
      if (stopped?.error !== r.error) log('warn', `Forwarding paused — ${r.error}. Trying again every minute.`);
      stopped = { error: r.error, at: Date.now() };
      return false;
    }
    log('warn', `Forwarding: the note about files held back from ${senderOf(waId)} failed — ${r.error}. Trying again in an hour.`);
  }
  return true;
}

// ── The worker ─────────────────────────────────────────────────────────────────
// One at a time. A kick while it runs asks for one more pass instead of
// starting a second worker — two would both read the same head row and the
// mirror would get it twice.
let running = null;
let again = false;

function kick() {
  if (running) { again = true; return running; }
  running = (async () => {
    do { again = false; await work(); } while (again);
  })()
    .catch(e => log('error', `Forwarding pass failed — ${e.stack || e.message}. Retrying within a minute.`))
    .finally(() => {
      running = null;
      // A kick landing between the loop's last check and this line would
      // otherwise wait for the next timer tick.
      if (again) kick();
    });
  return running;
}

const live = () => S.config.forwardEnabled && S.config.forwardTo && CFG.accessToken && CFG.phoneNumberId;

// Recorded after Meta accepted. If even this fails (disk full) the row is
// remembered, so this process never sends it again, and re-marked next pass.
// A held status tagged for this forward means an unanswered try arrived: recorded as sent, and its failure (if any) handled.
function settleIfLanded(row) {
  const wamid = heldTagged(fwdTag(row.wamid));
  if (!wamid) return false;
  const msg = getMessage.get(row.wamid);
  const to = S.config.forwardTo;
  let failure = null;
  try { failure = recordOutbound({ wamid, waId: to, name: getThread.get(to)?.name, type: 'text',
                                   body: `[forward of a ${(LABEL[msg?.type] || 'message').toLowerCase()} — confirmed by Meta's report]` }); }
  catch (e) { log('error', `Forwarding: ${wamid} arrived but could not be recorded — ${e.message}`); }
  if (!recordSent(row.wamid, { wamid, note: 'An earlier try got no answer, but Meta\'s report shows it arrived' })) return true;
  log('info', `Forwarding: a try that got no answer had arrived (Meta's report) — not sending it again`);
  if (failure) onDeliveryFailure(failure);
  return true;
}

function recordSent(rowWamid, r) {
  const at = Date.now();
  headerSent.delete(rowWamid);
  try { markSent.run(at, r.wamid, r.note ?? null, rowWamid); acceptedUnmarked.delete(rowWamid); }
  catch (e) {
    acceptedUnmarked.set(rowWamid, { at, wamid: r.wamid, note: r.note ?? null });
    log('error', `Forwarding: message ${rowWamid} was sent but could not be marked — ${e.message}`);
    return false;
  }
  return true;
}

async function work() {
  if (!live()) return;
  for (const [rowWamid, r] of acceptedUnmarked) {
    try { markSent.run(r.at, r.wamid, r.note, rowWamid); acceptedUnmarked.delete(rowWamid); }
    catch { return; }
  }
  if (pausedUntil && Date.now() < pausedUntil) return;
  // The pause is over; its line on the card names a time already past, and the next send says whether the fault remains.
  if (pausedUntil && stopped?.pause) stopped = null;
  pausedUntil = 0;
  await maybeRemind();
  if (pausedUntil) return;
  if (live() && windowState().open && !(await announceCapped())) return;
  for (;;) {
    // Re-read every row: an operator can switch it off mid-drain. A late
    // refusal may have paused the queue while this pass was sending.
    if (!live() || !windowState().open || pausedUntil) return;
    const row = nextForwardQ.get(Date.now());
    if (!row) return;
    if (capIfFlooding(row)) {
      if (!(await announceCapped())) return;
      continue;
    }

    // An earlier try that got no answer may have arrived after all: its own status, held under its tag, settles it unsent-again.
    if (row.attempts > 0 && settleIfLanded(row)) continue;

    // Out of tries. One plain-text notice still goes, so the mirror learns a
    // dealer wrote even when the message itself would not go: a give-up the
    // mirror never hears about is the silent loss this module exists to stop.
    // The notice has NOTICE_TRIES of its own, charged and backed off like any
    // other try; a late refusal of it is bounded by the same count.
    if (row.attempts >= MAX_ATTEMPTS) {
      const msg = getMessage.get(row.wamid);
      const who = msg ? senderOf(msg.wa_id) : 'an unknown sender';
      if (!msg || row.attempts >= MAX_ATTEMPTS + NOTICE_TRIES) {
        giveUp.run(Date.now(), row.wamid);
        log('error', `Forwarding gave up on a message from ${who} — open the inbox to read it.`);
        continue;
      }
      let n;
      sendTag = fwdTag(row.wamid);
      try {
        n = await sendText(`${header(msg)}\n\n[${LABEL[msg.type] || 'Message'}] could not be forwarded after `
          + `${MAX_ATTEMPTS} tries. Open the dashboard inbox to read it.`);
      } finally { sendTag = null; }
      if (answered(n)) noAnswer = 0;
      if (n.ok) {
        if (!pausedUntil) stopped = null;
        if (!recordSent(row.wamid, { ...n, note: `Sent as a notice after ${MAX_ATTEMPTS} failed tries` })) return;
        log('warn', `Forwarding: a message from ${who} would not go after ${MAX_ATTEMPTS} tries — sent a notice instead`);
        if (n.failure) onDeliveryFailure(n.failure);
        continue;
      }
      if (n.stop) {
        if (stopped?.error !== n.error) log('warn', `Forwarding paused — ${n.error}. Trying again every minute.`);
        stopped = { error: n.error, at: Date.now() };
        return;
      }
      chargeAttempt.run(`Notice failed — ${n.error}`, Date.now(), row.wamid);
      if (n.code === -2) return pauseNoAnswer(n.error);
      continue;
    }

    let r;
    // A throw here is about THIS message (a file vanishing mid-read, a row
    // that will not parse). Charged like any other failure about the message,
    // so it backs off and is eventually given up on — never retried at the
    // head of the queue every minute while everything behind it waits.
    sendTag = fwdTag(row.wamid);
    try { r = await forwardOne(row); }
    catch (e) {
      log('error', `Forwarding message ${row.wamid} threw — ${e.stack || e.message}`);
      r = { ok: false, error: `Unexpected error: ${e.message}` };
    }
    finally { sendTag = null; }

    // Any answer from Meta, a refusal included, shows the line works again.
    if (answered(r)) noAnswer = 0;
    if (r.ok) {
      if (!pausedUntil) stopped = null;
      if (!recordSent(row.wamid, r)) return;
      if (r.note) log('warn', `Forwarding: ${r.note}`);
      if (r.failure) onDeliveryFailure(r.failure);
      continue;
    }
    if (r.stop) {
      noteError.run(r.error, row.wamid);
      // Logged when the reason changes, not every minute it persists: the
      // log keeps 500 lines and a dead token would otherwise fill it.
      if (stopped?.error !== r.error) log('warn', `Forwarding paused — ${r.error}. Trying again every minute.`);
      stopped = { error: r.error, at: Date.now() };
      return;
    }
    if (r.fatal) {
      noteError.run(r.error, row.wamid);
      giveUp.run(Date.now(), row.wamid);
      log('error', `Forwarding skipped message ${row.wamid} — ${r.error}`);
      continue;
    }
    chargeAttempt.run(r.error, Date.now(), row.wamid);
    if (r.code === -2) return pauseNoAnswer(r.error);
    log('warn', `Forwarding: try ${row.attempts + 1} of ${MAX_ATTEMPTS} failed — ${r.error}. Trying again later; the rest of the queue goes on.`);
  }
}

// An HTTP answer, a refusal included (code 0 is one without a Meta code); -1 never left and -2 got nothing back.
const answered = r => r.ok || (typeof r.code === 'number' && r.code >= 0);

// No answer is about the line to Meta, not the message: the pass ends, so the rows behind it are not each sent into the same silence.
function pauseNoAnswer(error, now = Date.now()) {
  if (now - lastNoAnswerAt > 30 * 60 * 1000) noAnswer = 0;
  noAnswer++;
  lastNoAnswerAt = now;
  const until = now + Math.min(15, 2 ** (noAnswer - 1)) * 60 * 1000;
  // A longer pause already in force (a late refusal about the account) is kept, with its own reason on the card.
  if (until <= pausedUntil) return;
  pausedUntil = until;
  stopped = { error: `${error} — forwarding paused until ${istDateTime(pausedUntil)}`, at: now, pause: true };
  log('warn', `Forwarding: ${stopped.error}`);
}

// ── A forward Meta accepted and then refused ───────────────────────────────────
// Handed every outbound failure descriptor by services/ingest.js, and by this
// module for a status that beat its own bookkeeping. The forward goes back in
// the queue in its original place either way — it is never left "sent" when
// it reached nobody:
//   · the window is shut / the mirror cannot receive → latched, uncharged;
//   · a rate limit → uncharged, picked up by the next tick, not re-sent now;
//   · anything else is about the message → charged and backed off, so its
//     last try becomes a note (for a file) or a give-up the card names.
// Never kicks: re-sending into the fault that just refused it is the loop.
function onDeliveryFailure({ wamid, waId, code }) {
  const c = Number(code);
  const toMirror = waId && waId === S.config.forwardTo;
  if (toMirror && LATCH.has(c)) latchRefused(sentAtQ.get(wamid)?.at ?? Date.now());
  // Any other stop code about the mirror pauses the queue, and says so on the
  // card — the window may be open and still nothing will land.
  if (toMirror && isStop(c) && !LATCH.has(c)) {
    // Never shortened: a no-answer pause already longer than this one stays, and the card names the time actually in force.
    pausedUntil = Math.max(pausedUntil, Date.now() + pauseFor(c));
    stopped = { error: `Meta refused a forward after accepting it [${c}] — pausing until ${istDateTime(pausedUntil)}`, at: Date.now(), pause: true };
  }
  // A refused over-limit note: the files it announced wait for the next one, so the mirror is still told.
  const note = wamid ? noteByWamidQ.get(wamid) : null;
  if (note) {
    unnoteQ.run(note.noted_at, note.wa_id);
    releaseNoteQ.run(isStop(c) ? 1 : 0, note.wa_id);
    log('warn', `Forwarding: the note about files held back from ${senderOf(note.wa_id)} was refused after Meta accepted it [${c}] — it goes again ${isStop(c) ? 'when forwarding can send' : 'within the hour'}`);
    return true;
  }
  if (!wamid || !bySentWamid.get(wamid)) return false;
  const why = `Meta accepted it, then refused delivery [${c}]`;
  if (isStop(c)) {
    if (repend.run(`${why} — waiting to send again`, wamid).changes) {
      log('warn', `Forwarding: ${why} — it goes again ${LATCH.has(c) ? 'when the forwarding number next messages in' : `after ${istDateTime(pausedUntil)}`}`);
    }
  } else if (rependCharged.run(`${why} — trying again later`, Date.now(), wamid).changes) {
    log('warn', `Forwarding: ${why} — trying again later`);
  }
  return true;
}

// Called by the settings route after forwarding settings change: a new number
// or a fresh switch-on is a fresh start for the latch and the stop reason.
function settingsChanged() {
  refusedWindow = null;
  stopped = null;
  pausedUntil = 0;
  noAnswer = 0;
  lastNoAnswerAt = 0;
  reminderError = null;
  return kick();
}

// ── What the Settings card shows ───────────────────────────────────────────────
function status(now = Date.now()) {
  const w = windowState(now);
  const mins = S.config.forwardRemindMins;
  const gaveUp = gaveUpSinceQ.all(now - 7 * 24 * 60 * 60 * 1000);
  return {
    enabled: !!S.config.forwardEnabled,
    to: S.config.forwardTo || '',
    remindMins: mins,
    window: w,
    remindAt: w.open && mins ? w.closesAt - mins * 60 * 1000 : null,
    // Read from the claim, not inferred from the clock: "reminder sent" must
    // mean a reminder was sent.
    reminderSentAt: w.lastInboundAt ? reminderForQ.get(w.lastInboundAt)?.sent_at ?? null : null,
    reminderError,
    // Set while the drain is stopped on a fault about the mirror, the account
    // or the network: the window may be open and still nothing is going out.
    blocked: stopped?.error ?? null,
    pausedUntil: pausedUntil > now ? pausedUntil : null,
    pending: pendingCountQ.get().n,
    headError: headErrorQ.get()?.error ?? null,
    lastSentAt: lastSentQ.get()?.at ?? null,
    gaveUp,
    // Files the flood cap held back in the last day, and the cap itself, for the card.
    capped: cappedTodayQ.get(now - 24 * HOUR_MS).n,
    capPerHour: MEDIA_CAP.perHour,
    // Service messages delivered per IST month, newest first — the Settings card's twelve-month record.
    service: serviceHistory(now),
    configured: !!(CFG.accessToken && CFG.phoneNumberId),
  };
}

// The timer: the reminder has to fire with nobody writing in, and a drain a
// fault stopped has to be retried. unref'd, like the retention sweep.
function startForwarding() {
  const t = setInterval(() => { kick(); }, TICK_MS);
  t.unref();
  kick();
  return t;
}

module.exports = {
  enqueue, kick, windowState, status, onDeliveryFailure, settingsChanged, startForwarding, parseRemindMins,
  PACE, MAX_ATTEMPTS, NOTICE_TRIES, BACKOFF_MS, REMIND_MAX_MINS, SKIP_TYPES, MEDIA_CAP,
};
