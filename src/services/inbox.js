'use strict';
const { CFG, LIMITS, MEDIA_LIMITS } = require('../config');
const { db } = require('../lib/db');
const { log, emit } = require('../state');
const { personKey, isBsuid, canonicalPhone, displayId, addressee } = require('../lib/phone');
const { graphSend } = require('./graph');
const { explainError, explainFor } = require('../lib/errors');
const { INBOUND_TTL_MS, getAsset, ensureMediaId, holdAsset, inboundOnDisk, keptForGood } = require('./media');
const { whyUnsaved } = require('./autosave');
const { recordOutbound } = require('./messages');
const { effectiveRisk } = require('../lib/filerisk');

// An inbound message opens a 24-hour "customer service window" during which the
// business may send free-form text — no template, no approval. Outside it, Meta
// rejects anything that is not an approved template (error 131047).
const WINDOW_MS = 24 * 60 * 60 * 1000;

// The message types that carry a media asset. Meta nests the descriptor under a
// key named after the type, so `m[m.type]` is the descriptor for all of them.
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'];

function isWindowOpen(thread, now = Date.now()) {
  if (!thread || !thread.lastInboundAt) return false;
  return now - thread.lastInboundAt < WINDOW_MS;
}

// Meta's own text for the message types this app does not render. Showing
// "[image]" is honest; showing nothing would look like an empty reply and the
// operator would never know the customer sent something.
// What the customer sent, as searchable text; the full envelope stays in messages.raw (B2).
function describe(m) {
  const core = describeCore(m);
  if (/^\[\w+\]$/.test(core)) return core;   // a bare placeholder stays one: the inbox and the list preview relabel it
  const extra = [];
  if (m.context?.frequently_forwarded) extra.push('(Forwarded many times)');
  else if (m.context?.forwarded) extra.push('(Forwarded)');
  const ad = m.referral;
  if (ad && (ad.headline || ad.source_url || ad.body)) {
    extra.push(`(From an ad${ad.headline ? `: ${ad.headline}` : ''}${ad.source_url ? ` — ${ad.source_url}` : ''})`);
  }
  return [core, ...extra].join('\n');
}

const money = (n, cur) => `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })}${cur ? ` ${cur}` : ''}`;

// A Flow's answers: its JSON minus the token, one "field: value" per line, bounded.
function formAnswers(json) {
  let o;
  try { o = JSON.parse(json || '{}'); } catch { return String(json || '').slice(0, 500); }
  return Object.entries(o || {}).filter(([k]) => k !== 'flow_token')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n').slice(0, 1000);
}

function describeCore(m) {
  const t = m.type;
  if (t === 'text')        return m.text?.body || '';
  if (t === 'button')      return m.button?.text || '[button]';
  if (t === 'reaction')    return m.reaction?.emoji || '[reaction]';
  if (t === 'system')      return describeSystem(m.system || {});
  if (MEDIA_TYPES.includes(t)) return String(m[t]?.caption || '').trim() || `[${t}]`;
  if (t === 'interactive') {
    const i = m.interactive || {};
    if (i.button_reply) return i.button_reply.title || '[interactive]';
    if (i.list_reply)   return [i.list_reply.title, i.list_reply.description].filter(Boolean).join(' — ') || '[interactive]';
    if (i.nfm_reply)    return `Form reply${i.nfm_reply.name && i.nfm_reply.name !== 'flow' ? ` (${i.nfm_reply.name})` : ''}:\n${formAnswers(i.nfm_reply.response_json)}`;
    return '[interactive]';
  }
  if (t === 'location' && m.location) {
    const l = m.location;
    const place = [l.name, l.address].filter(Boolean).join(', ');
    return `Location${place ? `: ${place}` : ''}\nhttps://maps.google.com/?q=${l.latitude},${l.longitude}${l.url ? `\n${l.url}` : ''}`;
  }
  if (t === 'contacts' && Array.isArray(m.contacts)) {
    return m.contacts.map(c => `Shared contact: ${[c.name?.formatted_name || 'Contact',
      ...(c.phones || []).map(p => p.phone || (p.wa_id ? `+${p.wa_id}` : '')).filter(Boolean),
      ...(c.emails || []).map(e => e.email).filter(Boolean)].join(' — ')}`).join('\n');
  }
  if (t === 'order' && m.order) {
    const items = (m.order.product_items || []).map(p =>
      `${p.quantity ?? 1} × ${p.product_retailer_id}${p.item_price != null ? ` at ${money(p.item_price, p.currency)}` : ''}`);
    return [`Order (${items.length} item${items.length === 1 ? '' : 's'}): ${items.join('; ')}`, m.order.text].filter(Boolean).join('\n');
  }
  return `[${t || 'unsupported'}]`;
}

// WhatsApp's own notices about a person; new_wa_id is the older payload's name for the new number.
function describeSystem(sys) {
  if (sys.type === 'user_changed_number') {
    const now = canonicalPhone(sys.wa_id || sys.new_wa_id);
    return now ? `Changed their number to +${now}` : 'Changed their WhatsApp number';
  }
  if (sys.type === 'user_changed_user_id') return 'Their WhatsApp user ID changed';
  return sys.body || '[system]';
}

// The name a person is shown by: their profile name, else their @username, else what they are.
const nameOf = t => (t.name && t.name !== t.wa_id ? t.name
  : isBsuid(t.wa_id) ? (t.username ? `@${t.username}` : 'Username user') : t.wa_id);

// Learn the profile name once Meta sends it, but never overwrite a real name
// with the number — COALESCE(NULLIF(...)) keeps whichever is more informative.
const upsertInboundThread = db.prepare(`
  INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at, username)
  VALUES (?, ?, 1, ?, ?, ?)
  ON CONFLICT(wa_id) DO UPDATE SET
    name            = COALESCE(NULLIF(excluded.name, threads.wa_id), threads.name),
    unread          = threads.unread + 1,
    last_inbound_at = max(threads.last_inbound_at, excluded.last_inbound_at),
    last_at         = max(threads.last_at, excluded.last_at),
    username        = COALESCE(excluded.username, threads.username)
`);

// A notice from WhatsApp is not the customer writing: it neither opens the reply window nor raises the badge.
const upsertSystemThread = db.prepare(`
  INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, ?, 0, 0, ?)
  ON CONFLICT(wa_id) DO UPDATE SET last_at = max(threads.last_at, excluded.last_at)
`);

const insertInbound = db.prepare(`
  INSERT OR IGNORE INTO messages (wamid, wa_id, dir, type, body, raw, at)
  VALUES (?, ?, 'in', ?, ?, ?, ?)
`);

const insertMedia = db.prepare(`
  INSERT OR IGNORE INTO media (media_id, wamid, mime_type, filename, file_size, sha256)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const seenWamid = db.prepare('SELECT 1 AS ok FROM messages WHERE wamid = ?');
const zeroUnread = db.prepare('UPDATE threads SET unread = 0 WHERE wa_id = ?');
const threadExists = db.prepare('SELECT wa_id FROM threads WHERE wa_id = ?');

// Meta redelivers webhooks it did not get a 200 for, so the same wamid can
// arrive more than once. The dedupe is now the messages primary key, checked
// before the thread upsert so a retry cannot re-increment the unread badge.
//
// Emits nothing. The caller announces the new thread list once per envelope
// (services/ingest.js): summary() rebuilds every thread that ever replied, and
// an emit per message was that rebuild once per reply in a batch Meta sent as
// one. Null for a redelivery, which is how the caller knows nothing is new.
function recordInbound(m, profileName, from, username = null) {
  // Meta's identity is already complete: never re-guess a country onto it (B1); a username user is their BSUID.
  const waId = from || personKey(m.from) || personKey(m.from_user_id);
  if (!waId) throw new Error(`inbound ${m?.id || '?'} has no phone number or user ID`);
  if (!m.id) throw new Error('inbound message has no id');
  if (seenWamid.get(m.id)) return null;

  const at   = Number(m.timestamp) ? Number(m.timestamp) * 1000 : Date.now();
  const text = describe(m);
  const name = profileName || waId;

  db.exec('BEGIN');
  try {
    insertInbound.run(m.id, waId, m.type || 'text', text, JSON.stringify(m), at);
    if (m.type === 'system') upsertSystemThread.run(waId, name, at);
    else upsertInboundThread.run(waId, name, at, at, username || null);
    // Recorded, not downloaded. Bytes are fetched on operator request, or right
    // after this by services/autosave.js; this row is what makes both possible.
    const desc = MEDIA_TYPES.includes(m.type) ? m[m.type] : null;
    if (desc?.id) {
      insertMedia.run(desc.id, m.id, desc.mime_type ?? null, desc.filename ?? null,
                      desc.file_size ?? null, desc.sha256 ?? null);
    } else if (desc) {
      log('warn', `inbound ${m.type} ${m.id} carried no media id — nothing to fetch later`);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  // The customer's words go to the inbox only: the log reaches every open dashboard and the server journal (C8).
  const what = m.type === 'system' ? text.slice(0, 60) : `${m.type || 'text'}, ${text.length} characters`;
  log('info', `${m.type === 'system' ? 'notice about' : 'reply from'} ${name} (${displayId(waId)}): ${what}`);
  return { id: m.id, dir: 'in', type: m.type || 'text', text, at };
}

// WhatsApp gave a username user a new ID: their conversation moves with them. Idempotent — a replay finds nothing left to move.
const moveMessages = db.prepare('UPDATE messages SET wa_id = ? WHERE wa_id = ?');
const fullThread   = db.prepare('SELECT * FROM threads WHERE wa_id = ?');
const putThread    = db.prepare(`INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at, username) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(wa_id) DO UPDATE SET name = excluded.name, unread = excluded.unread,
    last_inbound_at = excluded.last_inbound_at, last_at = excluded.last_at, username = excluded.username`);
const dropThread   = db.prepare('DELETE FROM threads WHERE wa_id = ?');

function rekeyThread(from, to) {
  if (!from || !to || from === to) return false;
  db.exec('BEGIN');
  try {
    const moved = moveMessages.run(to, from).changes;
    const old = fullThread.get(from), cur = fullThread.get(to);
    if (old) {
      const real = t => (t?.name && t.name !== t.wa_id ? t.name : null);
      putThread.run(to, real(cur) || real(old) || to, (cur?.unread || 0) + old.unread,
        Math.max(cur?.last_inbound_at || 0, old.last_inbound_at), Math.max(cur?.last_at || 0, old.last_at),
        cur?.username || old.username || null);
      dropThread.run(from);
    }
    db.exec('COMMIT');
    return moved > 0 || !!old;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function markRead(waId) {
  if (!threadExists.get(waId)) return null;
  zeroUnread.run(waId);
  emit('inbox', summary());
  return { waId };
}

// Which threads the inbox lists: ones the customer has written in from.
// Campaign sends give every recipient a thread too (recordOutbound), and those
// are not conversations until somebody answers. ONE fragment, read by the list
// query below and by markUnread: unreadCount() sums EVERY thread, so an unread
// count on a thread the list does not show would put a number on the nav badge
// that no row on the Inbox screen accounts for, and nothing could clear it.
const REPLIED = 'last_inbound_at > 0';

// max(), not = 1: a thread that already has three unread must not be told two
// of them were read. Marking only ever raises the count.
const raiseUnread = db.prepare(`UPDATE threads SET unread = max(unread, 1) WHERE wa_id = ? AND ${REPLIED}`);

// "Mark as unread" — the operator read it and wants it back on the pile. null
// for an unknown number, exactly as markRead, and an UPDATE rather than an
// upsert, so marking a number nobody wrote from cannot invent a conversation.
//
// The caller must not fetch the newest page of this thread afterwards: GET
// /inbox/:waId marks it read again, which is why the open conversation closes
// itself once this succeeds (public/views/inbox.jsx, Thread).
function markUnread(waId) {
  if (!threadExists.get(waId)) return null;
  if (!raiseUnread.run(waId).changes) {
    return { ok: false, error: 'This contact has never written in, so there is no conversation in the inbox to mark unread. It will appear there once they reply.' };
  }
  emit('inbox', summary());
  return { ok: true, waId };
}

// recordOutbound (run_id NULL), like campaign sends and forwards, so a refusal that beat this bookkeeping is claimed (B11).
function recordSent(entry, waId, t, assetId) {
  const failure = recordOutbound({ wamid: entry.id, waId, name: t?.name, type: entry.type, body: entry.text,
                                   at: entry.at, assetId, status: 'sent' });
  emit('inbox', summary());
  if (!failure) return null;
  require('./delivery').deliveryFailed(failure);   // lazily: delivery → campaign/forward → inbox would be a cycle at load
  const hint = explainError(failure.code);
  return { ok: false, error: `WhatsApp accepted this, then refused to deliver it [${failure.code}]${failure.title ? ` ${failure.title}` : ''}. The customer did not receive it.`, hint };
}

// 131062: Meta will not deliver this message to a user ID; the sentence names the way round it.
const BSUID_REFUSED = 'WhatsApp will not deliver this message to a contact known only by their username [131062]. '
  + 'Ask them to share their phone number in the chat, then message that number instead.';

// One answer for a refused reply or file: the code, Meta's words or ours, and the hint.
function refused(what, waId, data) {
  const code = data.error?.code || 0;
  const hint = explainError(code) || explainError(data.error?.error_subcode);
  log('error', `${what} to ${displayId(waId)} failed [${code}] ${data.error?.message || 'unknown'}`);
  return { ok: false, error: code === 131062 ? BSUID_REFUSED : (data.error?.message || 'Send failed'), hint };
}

// Free-form text, only inside the window. The check lives here rather than in
// the route so it cannot be skipped by a caller — and it is re-checked against
// the clock at send time, not against whatever the browser last rendered.
async function sendReply(waId, text) {
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: 'Message is empty' };
  if (body.length > LIMITS.textMessage) {
    return { ok: false, error: `Message is ${body.length} characters — WhatsApp allows ${LIMITS.textMessage}` };
  }
  if (!CFG.accessToken || !CFG.phoneNumberId) return { ok: false, error: 'Credentials not configured' };

  const t = getThread.get(waId);
  if (!isWindowOpen(t && { lastInboundAt: t.last_inbound_at })) {
    return { ok: false, error: 'The 24-hour reply window for this contact has closed. Only an approved template can reopen the conversation.' };
  }

  try {
    const { res, data } = await graphSend('POST', `${CFG.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type:    'individual',
      ...addressee(waId),
      type:              'text',
      text:              { body },
    });
    if (!res.ok || !data.messages?.[0]?.id) return refused('reply', waId, data);
    const entry = { id: data.messages[0].id, dir: 'out', type: 'text', text: body, at: Date.now(), status: 'sent' };
    const late = recordSent(entry, waId, t, null);
    if (late) return late;
    log('success', `replied to ${nameOf(t)} (${displayId(waId)})`);
    return { ok: true, message: entry };
  } catch (e) {
    return { ok: false, error: `Could not reach graph.facebook.com: ${e.message}` };
  }
}

// The same send as sendReply, with a file on it. Kept as its own function
// rather than an optional argument on sendReply: the failure modes genuinely
// differ — an asset can have been deleted, and Meta's media id can have expired
// — and folding them in would make one function's error handling answer for two
// different jobs.
//
// This is also the half of the 131049 answer the retry ladder cannot give. The
// per-user marketing cap does not apply inside the 24-hour service window, so a
// template that invites a reply followed by a free-form send here reaches people
// no amount of retrying a marketing template will.
//
// Meta caps a media caption well below a text message and rejects an over-long
// one with a code that never mentions the caption.
const CAPTION_LIMIT = 1024;

// The hold is a wrapper rather than a try/finally around the body: it has to
// cover the WHOLE send, including the re-upload-and-retry below, and wrapping is
// the version that cannot be defeated by adding an early return later.
// deleteAsset refuses while the hold is out, so a file cannot vanish between the
// media id being minted and the message that carries it being accepted.
const sendMedia = (waId, assetId, caption = '') => {
  const release = holdAsset(assetId);
  return sendMediaNow(waId, assetId, caption).finally(release);
};

async function sendMediaNow(waId, assetId, caption = '') {
  const text = String(caption || '').trim();
  if (text.length > CAPTION_LIMIT) {
    return { ok: false, error: `The caption is ${text.length} characters — WhatsApp allows ${CAPTION_LIMIT}. Shorten it, or send the file first and the rest as a separate message.` };
  }
  if (!CFG.accessToken || !CFG.phoneNumberId) return { ok: false, error: 'Credentials not configured' };

  const asset = getAsset(assetId);
  if (!asset) {
    return { ok: false, error: 'That file is no longer in the library. Upload it again and resend.' };
  }

  // Re-checked against the clock at send time, not against whatever the browser
  // last rendered — the picker may have been open for an hour.
  const t = getThread.get(waId);
  if (!isWindowOpen(t && { lastInboundAt: t.last_inbound_at })) {
    return { ok: false, error: 'The 24-hour reply window for this contact has closed. Only an approved template can reopen the conversation.' };
  }

  // Meta deletes uploaded media at 30 days. ensureMediaId refreshes at 29 and
  // re-uploads from local disk when the id has gone anyway, so sending a
  // six-month-old price list works and the operator never learns it expired.
  const got = await ensureMediaId(assetId);
  if (!got.ok) return got;

  // Meta nests the descriptor under a key named after the type, so `kind` is
  // both the type and the key. `filename` is only meaningful on a document — on
  // an image it is ignored, and on a video it is rejected.
  const payload = { id: got.mediaId };
  if (text) payload.caption = text;
  if (asset.kind === 'document') payload.filename = asset.filename;

  const post = body => graphSend('POST', `${CFG.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type:    'individual',
    ...addressee(waId),
    type:              asset.kind,
    [asset.kind]:      body,
  });

  try {
    let { res, data } = await post(payload);

    // Meta deletes media at 30 days and our 29-day refresh clock is not their
    // clock — they can drop it early, and a media id can also be invalidated by
    // things we never see. The campaign path already re-uploads and retries once
    // for exactly this; without the same here, a price list uploaded five weeks
    // ago fails at the moment a dealer is waiting for it.
    //
    // Keyed on data.error rather than res.ok: Graph answers this class of
    // failure with HTTP 200 carrying an error object.
    if (/media/i.test(data.error?.message || '')) {
      log('warn', `Send rejected over the media id for "${asset.filename}" — re-uploading it and retrying once`);
      const again = await ensureMediaId(assetId, { force: true });
      if (!again.ok) return again;
      ({ res, data } = await post({ ...payload, id: again.mediaId }));
    }

    if (!res.ok || !data.messages?.[0]?.id) return refused('media reply', waId, data);
    // The body is what the transcript, the search index and every thread preview
    // read. A media message with a NULL body is a blank line in all three, so
    // the filename stands in when there is no caption.
    const body  = text || `[${asset.kind}] ${asset.filename}`;
    const entry = { id: data.messages[0].id, dir: 'out', type: asset.kind, text: body,
                    at: Date.now(), status: 'sent' };
    const late = recordSent(entry, waId, t, asset.id);
    if (late) return late;
    log('success', `sent ${asset.filename} to ${nameOf(t)} (${displayId(waId)})`);
    return { ok: true, message: entry };
  } catch (e) {
    return { ok: false, error: `Could not reach graph.facebook.com: ${e.message}` };
  }
}

// ── What is actually part of the conversation ─────────────────────────────────
// A transcript is what the two people said to each other. An outbound message
// Meta refused to deliver reached nobody: the customer has never seen it, has no
// way to answer it, and does not know it exists. Rendering it in the thread —
// even tagged "Not delivered" — puts words in our mouth that were never spoken,
// and an operator skimming a thread before replying reads it as context the
// customer shares. They do not.
//
// It is worse than cosmetic once the retry ladder runs. A contact Meta refuses
// and we later reach has TWO rows for one message: the refused attempt and the
// delivered one. The thread showed the same campaign copy twice, which reads as
// the business having spammed them.
//
// The rows are NOT deleted, and must not be. services/messages.js counts them
// (countsForRun), the funnel joins on them to decide the `gaveUp` bucket,
// applyStatus needs the row to exist so a redelivered webhook is recognised
// rather than logged as unknown, and the skip report is the audit trail. The
// campaign screens are where "we tried and Meta refused" is answered; the inbox
// is where "what did we say to each other" is answered. Two questions, two
// surfaces, one set of rows.
//
// ONE fragment, interpolated into every query that renders a transcript — the
// list preview, the page, the count and the search. A second hand-written copy
// is how the preview starts showing a message the thread below it does not.
//
// `IS`, not `=`, and this is not a style choice. status is NULL on an inbound
// row and on an outbound one Meta has not reported on yet, and in SQL
// `NULL = 'failed'` is NULL rather than false — so `NOT (dir = 'out' AND NULL)`
// is `NOT NULL`, which is NULL, which a WHERE clause treats as not-true. The `=`
// version therefore hid every outbound message that had no status yet: the whole
// transcript from the moment you sent it until the delivery receipt arrived.
// SQLite's IS is null-safe equality and yields a real false. There is a test.
const VISIBLE = `NOT (m.dir = 'out' AND m.status IS 'failed')`;

// ponytail: two correlated subqueries for the preview instead of a join with a
// window function — 0ms at this scale on the (wa_id, at DESC) index, and it
// reads like what it does. Revisit if a deployment ever measures otherwise.
const PREVIEW = `
         (SELECT m.body FROM messages m WHERE m.wa_id = t.wa_id AND ${VISIBLE} ORDER BY m.at DESC, m.rowid DESC LIMIT 1) AS preview,
         (SELECT m.dir  FROM messages m WHERE m.wa_id = t.wa_id AND ${VISIBLE} ORDER BY m.at DESC, m.rowid DESC LIMIT 1) AS last_dir`;
const listThreads = db.prepare(`
  SELECT t.wa_id, t.name, t.username, t.unread, t.last_at, t.last_inbound_at,${PREVIEW}
    FROM threads t
   WHERE (? = 1 OR ${REPLIED})
   ORDER BY t.last_at DESC
`);

// Everyone there is a message with, one page: by the newest message of any kind, as threads.last_at leaves out a refused one and is 0 for who got nothing else.
const EVERYONE_SQL = `
  WITH everybody AS MATERIALIZED (
         SELECT wa_id, name, username, unread, last_inbound_at, (SELECT max(m.at) FROM messages m WHERE m.wa_id = threads.wa_id) AS last_at FROM threads),
       t AS MATERIALIZED (
         SELECT *, count(*) OVER () AS from_here FROM everybody
          WHERE last_at IS NOT NULL AND (:at IS NULL OR last_at < :at OR (last_at = :at AND wa_id > :id))
          ORDER BY last_at DESC, wa_id LIMIT :n)
  SELECT t.*,${PREVIEW}, o.at AS out_at, o.status, o.status_at, o.delivered_at, o.error_code, o.error_title
    FROM t LEFT JOIN messages o ON o.rowid =
         (SELECT m.rowid FROM messages m WHERE m.wa_id = t.wa_id AND m.dir = 'out' ORDER BY m.at DESC, m.rowid DESC LIMIT 1)
   ORDER BY t.last_at DESC, t.wa_id
`;
const listEveryone = db.prepare(EVERYONE_SQL);
const PEOPLE_PAGE = 50;

const getThread = db.prepare('SELECT wa_id, name, username, last_inbound_at FROM threads WHERE wa_id = ?');

// The one integer buildState needs. It used to read summary().unread, which
// runs listThreads — a full scan-and-sort of `threads` with two correlated
// preview subqueries per row — once per broadcast, i.e. after every send and
// every webhook envelope, to sum a column and throw the list away. Threads
// grow with the contact directory (recordOutbound upserts one per recipient),
// so that scan grew with the business on the hottest path in the app.
// unread is only ever raised on a thread the customer has written in from —
// by an inbound row, or by markUnread, which refuses anything else (REPLIED) —
// so a plain sum is the same number summary() computes.
const sumUnreadQ = db.prepare('SELECT COALESCE(sum(unread), 0) AS n FROM threads');
const unreadCount = () => sumUnreadQ.get().n;

// A page of transcript, newest first, walked backwards from a cursor. Served by
// idx_messages_thread (wa_id, at DESC) — the index has existed since P1 and this
// is the query it was built for.
//
// The cursor is (at, rowid), not `at` alone: timestamps come from Meta in whole
// seconds, so several messages in one conversation routinely share one. A cursor
// on `at` by itself would skip every message that ties with the page boundary,
// and the gap would be invisible — the transcript would simply be missing lines.
const PAGE_SIZE = 30;

const PAGE_SQL = `
  SELECT m.wamid, m.dir, m.type, m.body, m.at, m.rowid AS rid, m.status, m.status_at, m.delivered_at,
         md.media_id, md.mime_type, md.filename, md.file_size, md.path,
         md.risk, md.risk_reason, md.scan_status, md.scan_signature, md.provisional, md.deleted_at,
         ma.id AS asset_id, ma.filename AS asset_filename,
         ma.mime_type AS asset_mime, ma.file_size AS asset_size, ma.kind AS asset_kind
    FROM messages m
    LEFT JOIN media md        ON md.wamid = m.wamid
    LEFT JOIN media_assets ma ON ma.id = m.asset_id
   WHERE m.wa_id = ? AND ${VISIBLE}
     AND (? IS NULL OR m.at < ? OR (m.at = ? AND m.rowid < ?))
   ORDER BY m.at DESC, m.rowid DESC
   LIMIT ?
`;
const pageOfMessages = db.prepare(PAGE_SQL);

const countMessages = db.prepare(`SELECT count(*) AS n FROM messages m WHERE m.wa_id = ? AND ${VISIBLE}`);

// The ones deliberately left out, so the thread can say so in one line rather
// than leave the operator wondering whether a campaign reached this contact at
// all. Stating the number is the honest middle: the messages are not in the
// conversation, and the fact that we tried is not hidden either.
const countUndelivered = db.prepare(
  `SELECT count(*) AS n FROM messages m WHERE m.wa_id = ? AND m.dir = 'out' AND m.status = 'failed'`);

// What was refused, for the thread to show apart from the conversation: the newest, as a retry ladder can leave many.
const refusedQ = db.prepare(`
  SELECT m.wamid, m.body, m.at, m.status_at, m.error_code, m.error_title FROM messages m
   WHERE m.wa_id = ? AND m.dir = 'out' AND m.status = 'failed' ORDER BY m.at DESC, m.rowid DESC LIMIT 20`);
const whyRefused = (r, waId) => ({ code: r.error_code, title: r.error_title, hint: explainFor(r.error_code, waId) });

// "1712345678901:4821" — opaque to the client, which only ever echoes it back.
const encodeCursor = r => `${r.at}:${r.rid}`;
const decodeCursor = c => {
  const m = /^(\d+):(\d+)$/.exec(String(c || ''));
  return m ? { at: Number(m[1]), rid: Number(m[2]) } : null;
};

// An add-on may know a file that went with a message of ours: (wamid) → {name, href} or nothing. A fault in it costs the link, never the chat.
const fileLookups = [];
const addFileLookup = look => { fileLookups.push(look); };
let fileFault = null;
function fileOf(wamid) {
  for (const look of fileLookups) {
    try {
      const file = look(wamid);
      if (file) return file;
    } catch (e) {
      if (e.message !== fileFault) log('error', `an add-on could not look up the file of a message: ${e.message}`);
      fileFault = e.message;   // told once, not with every message of every open chat
    }
  }
  return null;
}

// status_at is the time of the last step only, so it is when a message was read once it was.
const readAtOf = r => (r.status === 'read' ? r.status_at ?? null : null);

// wamid → id and body → text: public/views/inbox.jsx renders those two keys and
// this is the only place that knows the column names differ.
//
// `expired` is computed here rather than stored. Meta deletes inbound media 7
// days after the message, so the deadline is a property of a timestamp we
// already have — the UI needs it to render "gone" instead of a Save button that
// can only fail.
const toEntry = (r, now = Date.now()) => entryOf(r, now, r.media_id ? inboundOnDisk(r) : false);
const entryOf = (r, now, onDisk) => ({
  id: r.wamid, dir: r.dir, type: r.type, text: r.body ?? '', at: r.at, status: r.status,
  deliveredAt: r.delivered_at ?? null, readAt: readAtOf(r),
  file: r.dir === 'out' ? fileOf(r.wamid) : null,
  // No `error` key on purpose: a refused message is not in the transcript (VISIBLE), so thread() lists it, with its code, under `refused`.
  // Outbound media the operator sent. A separate key from `media` above, which
  // is inbound: that one carries a risk verdict, a 7-day expiry and a
  // Keep/Discard decision, and not one of those means anything for a file the
  // operator uploaded themselves.
  outMedia: r.asset_id ? {
    assetId:  r.asset_id,
    filename: r.asset_filename,
    mime:     r.asset_mime,
    size:     r.asset_size,
    kind:     r.asset_kind,
  } : null,
  media: r.media_id ? {
    mediaId:  r.media_id,
    mime:     r.mime_type,
    filename: r.filename,
    size:     r.file_size,
    saved:    onDisk,
    // Here to be looked at, not to be kept. The UI needs the difference so it
    // can offer Keep and Discard instead of pretending the decision is made.
    provisional: onDisk && !!r.provisional,
    expired:  !onDisk && (now - r.at) > INBOUND_TTL_MS,
    // When it was deleted here, and for a file that is to be saved by itself why it is not here yet (services/autosave.js).
    deletedAt: onDisk ? null : r.deleted_at ?? null,
    unsaved:   onDisk ? null : whyUnsaved(r, now),
    // A verdict is only meaningful once there are bytes to have a verdict
    // about. Reporting a tier for an unsaved row would put a red warning on a
    // file nothing has looked at.
    //
    // effectiveRisk, not the raw column: it is the same function the serve
    // route decides with, so the UI never renders an <img> for something the
    // server has already decided to hand back as a download.
    risk:          onDisk ? effectiveRisk(r.risk, r.scan_status) : null,
    riskReason:    onDisk ? r.risk_reason : null,
    scanStatus:    onDisk ? (r.scan_status || 'skipped') : null,
    scanSignature: r.scan_signature || null,
  } : null,
});

// Thread list without message bodies — the nav badge and the inbox list poll
// this, and neither needs the transcript. Campaign sends give every recipient a
// thread, so the default view is "people who actually replied"; last_inbound_at
// already separates the two, and `all` shows everything.
function summary({ all = false, now = Date.now() } = {}) {
  const threads = listThreads.all(all ? 1 : 0).map(t => rowOf(t, now));
  return { threads, unread: threads.reduce((n, t) => n + t.unread, 0) };
}

const rowOf = (t, now) => ({
  waId:   t.wa_id,
  name:   nameOf(t),
  username: t.username || null,
  unread: t.unread,
  lastAt: t.last_at,
  windowOpen: isWindowOpen({ lastInboundAt: t.last_inbound_at }, now),
  windowClosesAt: t.last_inbound_at ? t.last_inbound_at + WINDOW_MS : null,
  preview: (t.preview || '').slice(0, 90),
  lastDir: t.last_dir,
});

// A page of everyone, also who never replied, each with how our last message to them stands (out, null when there is none). Never part of a push: it grows with every campaign.
function everyone({ before = null, limit = PEOPLE_PAGE, now = Date.now() } = {}) {
  const [, at, id] = /^(\d+):(.+)$/.exec(String(before || '')) || [];
  const n = Math.min(Math.max(Number(limit) || PEOPLE_PAGE, 1), 200);
  const rows = listEveryone.all({ at: at ? Number(at) : null, id: id ?? '', n });
  const left = rows.length ? rows[0].from_here - rows.length : 0, last = rows.at(-1);
  return {
    people: rows.map(r => ({
      ...rowOf(r, now),
      out: r.out_at == null ? null : {
        // 'accepted' and no status yet are Meta having taken it: sent, to a reader.
        status: ['delivered', 'read', 'failed'].includes(r.status) ? r.status : 'sent',
        at: r.out_at, deliveredAt: r.delivered_at, readAt: readAtOf(r),
        refused: r.status === 'failed' ? { at: r.status_at, ...whyRefused(r, r.wa_id) } : null,
      },
    })),
    left, nextBefore: left ? `${last.last_at}:${last.wa_id}` : null,
  };
}

// `before` is the cursor from a previous page; omit it for the newest page.
// Messages come back oldest-first because that is the order a transcript reads,
// even though the query walks backwards to find them.
function thread(waId, { now = Date.now(), before = null, limit = PAGE_SIZE } = {}) {
  const t = getThread.get(waId);
  if (!t) return null;

  const cur = decodeCursor(before);
  const size = Math.min(Math.max(Number(limit) || PAGE_SIZE, 1), 200);
  // One extra row, then dropped: asking for 31 to show 30 is how "is there more"
  // is answered without a second COUNT over the whole thread.
  const at = cur ? cur.at : null, rid = cur ? cur.rid : 0;
  // node:sqlite binds anonymous ? placeholders strictly by position, so the
  // cursor is repeated rather than written as ?2 three times.
  const rows = pageOfMessages.all(waId, at, at, at, rid, size + 1);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);

  return {
    waId: t.wa_id,
    name: nameOf(t),
    username: t.username || null,
    messages: page.slice().reverse().map(r => toEntry(r, now)),
    total: countMessages.get(waId).n,
    // Not in the transcript, and not hidden either: the thread states the count, and lists the newest of them with Meta's reason.
    undelivered: countUndelivered.get(waId).n,
    refused: cur ? [] : refusedQ.all(waId).map(r => ({ id: r.wamid, text: r.body ?? '', at: r.at, refusedAt: r.status_at, ...whyRefused(r, waId) })),
    hasMore,
    // The cursor for the NEXT page back — the oldest row on this one.
    nextBefore: hasMore && page.length ? encodeCursor(page[page.length - 1]) : null,
    windowOpen: isWindowOpen({ lastInboundAt: t.last_inbound_at }, now),
    windowClosesAt: t.last_inbound_at ? t.last_inbound_at + WINDOW_MS : null,
    // Once per thread, not once per attachment: the UI states this number in
    // two places and neither should be a literal that drifts from config.
    previewHours: MEDIA_LIMITS.previewHours,
    keptDays:     keptForGood() ? null : MEDIA_LIMITS.retentionDays,   // null: for good
    autosave:     MEDIA_LIMITS.autosave,
  };
}

// ── Search ─────────────────────────────────────────────────────────────────────
// LIKE '%…%' over messages.body, global or scoped to one thread. Measured at
// 40ms across 200k rows on this hardware, so there is no FTS5 table, no shadow
// index and nothing to keep in step with the messages table.
//
// ponytail: revisit only if a real deployment measures worse. An FTS5 index is
// a second copy of every message body, and the day it drifts from the first one
// the symptom is a search that quietly cannot find a conversation you are
// looking at.
const searchAll = db.prepare(`
  SELECT m.wamid, m.wa_id, m.dir, m.type, m.body, m.at, t.name, t.username
    FROM messages m JOIN threads t ON t.wa_id = m.wa_id
   WHERE m.body LIKE ? ESCAPE '\\' AND ${VISIBLE}
   ORDER BY m.at DESC LIMIT ?
`);

const searchThread = db.prepare(`
  SELECT m.wamid, m.wa_id, m.dir, m.type, m.body, m.at, t.name, t.username
    FROM messages m JOIN threads t ON t.wa_id = m.wa_id
   WHERE m.wa_id = ? AND m.body LIKE ? ESCAPE '\\' AND ${VISIBLE}
   ORDER BY m.at DESC LIMIT ?
`);

// Also searches who you were talking to, not only what was said: an operator
// looking for "Asha" means the person at least as often as the word.
const searchPeople = db.prepare(`
  SELECT wa_id, name, username, last_at FROM threads
   WHERE wa_id LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\'
      OR (? <> '' AND wa_id LIKE '%' || ? || '%')
   ORDER BY last_at DESC LIMIT ?
`);
const PEOPLE_SHOWN = 10;
// A number is matched on its digits, as stored: "+65 9123-4567" finds 6591234567 (B17).
const digitsOf = term => (/^[\d\s+().-]+$/.test(term) ? term.replace(/\D/g, '') : '');

// % and _ are LIKE wildcards. Left unescaped, a search for "50%" matches every
// message ever sent — which reads as a broken search rather than a broken query.
const likeEscape = s => String(s).replace(/[\\%_]/g, c => '\\' + c);

function search(q, { waId = null, limit = 50 } = {}) {
  const term = String(q || '').trim();
  // One character matches most of the database and tells the operator nothing.
  if (term.length < 2) return { query: term, tooShort: true, messages: [], people: [] };

  const like = `%${likeEscape(term)}%`;
  const n    = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = waId ? searchThread.all(waId, like, n) : searchAll.all(like, n);

  // Only for a global search: inside one thread you already know who it is. One more than is shown, to know whether there are more.
  const people = waId ? [] : searchPeople.all(like, like, `%${likeEscape(term.replace(/^@/, ''))}%`,
    digitsOf(term).length >= 2 ? digitsOf(term) : '', digitsOf(term), PEOPLE_SHOWN + 1);

  return {
    query: term,
    scope: waId || null,
    tooShort: false,
    messages: rows.map(r => ({
      id: r.wamid, waId: r.wa_id, name: nameOf(r), username: r.username || null,
      dir: r.dir, type: r.type, text: r.body ?? '', at: r.at,
    })),
    people: people.slice(0, PEOPLE_SHOWN).map(t => ({
      waId: t.wa_id, name: nameOf(t), username: t.username || null, lastAt: t.last_at,
    })),
    morePeople: people.length > PEOPLE_SHOWN,
  };
}

module.exports = { WINDOW_MS, PAGE_SIZE, PAGE_SQL, EVERYONE_SQL, CAPTION_LIMIT, isWindowOpen, recordInbound, rekeyThread, markRead, markUnread,
                   sendReply, sendMedia, summary, everyone, unreadCount, thread, describe, search, addFileLookup };
