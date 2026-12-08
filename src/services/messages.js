'use strict';
const { db } = require('../lib/db');
const { S, flags, retryCounts, campaignActive, log } = require('../state');
const { explainError, explainFor, skipDisposition, SENDER_LEVEL, disableReasonFor,
        retryPosition, retryReason, retryExplanation, lastTryIfRefused } = require('../lib/errors');
const { deferIfQuiet, istDateTime, sqlDayShift } = require('../lib/schedule');
const { noteServiceThresholds } = require('./servicecount');
const { displayId, isUsNumber } = require('../lib/phone');

// An unknown ID is usually a message this server never sent — traffic from
// another tool on the same number, or a status from before the SQL store. But
// not always: Meta's status webhook can beat the send API's own response, and
// the row only exists once recordOutbound runs, after the send's awaits. A
// status dropped in that window was lost for good — the envelope is stamped
// processed either way — and a lost `failed` is a contact the retry ladder
// never sees. So it is HELD, keyed on its wamid, and recordOutbound claims it.
//
// The envelope still being marked processed is deliberate: leaving it
// unprocessed would strand every foreign tool's statuses in the replay queue
// forever, and a held status needs no replay — its own send claims it.
//
// ponytail: in memory, newest 500 wamids. A restart or an eviction loses only
// what was already logged here as unknown — the outcome before the hold
// existed — and a table would keep nothing useful: a send cut off mid-await is
// never recorded, so nothing would ever claim its status. Evicting one that
// WOULD be claimed takes 500 other unknown wamids inside one send's round
// trip; if a second tool on the number is ever that busy, evict by age instead
// of by count.
const HELD_MAX = 500;
const held = new Map();   // wamid → [status, …] in arrival order, one per status value

function onUnknownStatus(status) {
  log('warn', `status "${status.status}" for unknown message ${status.id} — held in case its send is still being recorded`);
  // One entry per status value, the latest winning: a redelivered failure can
  // carry a better error code, and a redelivery must not grow the list.
  const list = (held.get(status.id) || []).filter(s => s.status !== status.status);
  list.push(status);
  held.delete(status.id);            // re-inserted, so "oldest" means least recently heard
  held.set(status.id, list);
  if (held.size > HELD_MAX) held.delete(held.keys().next().value);
}

// Applies whatever arrived for this wamid before its row did, in arrival order.
// applyStatus's own rank guards make the order safe either way. Returns the
// failure descriptor when one of them was the transition into 'failed'.
function claimHeld(wamid) {
  const early = held.get(wamid);
  if (!early) return null;
  held.delete(wamid);
  let failure = null;
  for (const s of early) failure = applyStatus(s) || failure;
  return failure;
}

// A SAVEPOINT nests where BEGIN cannot, so a caller already inside a transaction can still call this.
let txDepth = 0;
function tx(fn) {
  const name = `sp${++txDepth}`;
  db.exec(`SAVEPOINT ${name}`);
  try { const r = fn(); db.exec(`RELEASE ${name}`); return r; }
  catch (e) { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); throw e; }
  finally { txDepth--; }
}

// ── A send nobody heard back from ──────────────────────────────────────────────
// Every campaign send carries run:<run>:<seq>:<attempt> as biz_opaque_callback_data, and Meta echoes it on each status.
const callbackTag = (runId, seq, attempt) => `run:${runId}:${seq}:${attempt}`;
const parseTag = t => { const m = /^run:(\d+):(\d+):(\d+)$/.exec(String(t ?? '')); return m ? { runId: +m[1], seq: +m[2], attempt: +m[3] } : null; };

const unknownRowQ = db.prepare(`
  SELECT r.phone, r.name, r.attempted_at, r.attempts, r.skipped_reason, c.template_body, c.param_values, c.header_asset
    FROM run_recipients r JOIN campaign_runs c ON c.id = r.run_id
   WHERE r.run_id = ? AND r.seq = ? AND r.wamid IS NULL AND r.error_code IS -2`);
// Every park but an exhausted one counted the unanswered try as a retry that never happened, so it is handed back.
const settleUnknownQ = db.prepare(`
  UPDATE run_recipients
     SET wamid = ?, skipped_reason = NULL, error_code = NULL, retry_after = NULL,
         attempts = CASE WHEN skipped_reason IS NOT 'failed' AND attempts > 0 THEN attempts - 1 ELSE attempts END
   WHERE run_id = ? AND seq = ? AND wamid IS NULL AND error_code IS -2`);

// Only a row parked as "no answer" (-2) is settled; a row still in flight is not, so its status is held until the park.
function settleUnknownSend(status) {
  const tag = parseTag(status.biz_opaque_callback_data);
  if (!tag) return false;
  const r = unknownRowQ.get(tag.runId, tag.seq);
  if (!r) return false;
  // Any try up to the one parked lands the message (an exhausted row did not count its last); a later try is still in flight.
  const parked = r.skipped_reason === 'failed' ? r.attempts + 1 : r.attempts;
  if (tag.attempt > parked) return false;
  const { paramsFor, renderBody } = require('./templates');   // lazily: templates → status → messages
  let set = null;
  try { set = JSON.parse(r.param_values || 'null'); } catch { /* rendered without values below */ }
  const body = renderBody(r.template_body, paramsFor(set?.body, { name: r.name, dialStr: r.phone })) ?? null;
  const at = r.attempted_at ?? Date.now();
  tx(() => {
    insertOut.run(status.id, r.phone, 'template', body, at, 'accepted', tag.runId, r.header_asset ?? null, 0);
    upsertOutThread.run(r.phone, r.name || r.phone, at);
    settleUnknownQ.run(status.id, tag.runId, tag.seq);
  });
  log('info', `${displayId(r.phone)} — Meta's delivery report shows the unanswered send went out (try ${tag.attempt}); not sending again.`);
  return true;
}

// The wamid of a held status carrying this callback tag: a forward whose send got no answer, which Meta's report says arrived.
function heldTagged(tag) {
  for (const [wamid, list] of held) if (list.some(s => s.biz_opaque_callback_data === tag)) return wamid;
  return null;
}

// Called right after the loop parks a row as -2: a status that beat the timeout is waiting in `held`.
function claimHeldFor(runId, seq) {
  let failure = null;
  for (const [wamid, list] of [...held]) {
    const t = list.map(s => parseTag(s.biz_opaque_callback_data)).find(Boolean);
    if (t && t.runId === runId && t.seq === seq) failure = claimHeld(wamid) || failure;
  }
  return failure;
}

// Meta redelivers statuses and does not promise order, so a `delivered` can land
// after its own `read`. Ranking them means a message only ever moves forward.
// A `read` with no preceding `delivered` still counts as delivered — you cannot
// read what was never delivered — which is why `delivered` below is a rank
// comparison rather than a string equality.
const STATUS_RANK = { accepted: 0, sent: 1, delivered: 2, read: 3 };

// The guard lives in the WHERE clause, so an out-of-order redelivery is handled
// by the database rather than by read-then-branch bookkeeping in JS.
// 'failed' ranks 4 — above every value an incoming status can carry — because
// it is terminal. Meta gives a retried send a new wamid, so a `delivered` that
// arrives after a `failed` for the SAME wamid is always a stale redelivery of
// an earlier event, never a real recovery.
const advance = db.prepare(`
  UPDATE messages
     SET status = ?, status_at = ?,
         delivered_at = CASE WHEN ? >= 2 THEN COALESCE(delivered_at, ?) ELSE delivered_at END
   WHERE wamid = ?
     AND (status IS NULL OR ? > CASE status
            WHEN 'accepted' THEN 0 WHEN 'sent' THEN 1
            WHEN 'delivered' THEN 2 WHEN 'read' THEN 3
            WHEN 'failed' THEN 4 ELSE -1 END)
`);

const markFailed = db.prepare(`
  UPDATE messages SET status = 'failed', status_at = ?, error_code = ?, error_title = ?
   WHERE wamid = ?
`);

// threads.last_at is stamped when the send is ACCEPTED, which is the only moment
// we have — Meta refuses hours later. So a thread whose newest message is one
// nobody received sorted by that message's clock, and since the transcript no
// longer renders it (services/inbox.js:VISIBLE) the inbox showed a thread at the
// top of the list whose preview was older than its own timestamp.
//
// Recomputed from the messages that are still part of the conversation, using
// the same rule the transcript does. COALESCE to last_inbound_at then to 0 for a
// thread whose every outbound was refused and which never replied: dropping to 0
// sorts it to the bottom, which is correct — nothing has happened in it.
const restampThread = db.prepare(`
  UPDATE threads SET last_at = COALESCE(
      (SELECT max(m.at) FROM messages m
        WHERE m.wa_id = threads.wa_id AND NOT (m.dir = 'out' AND m.status IS 'failed')),
      last_inbound_at, 0)
   WHERE wa_id = ?
`);

// run_id travels back with the row because a delivery failure has to be handed
// to the queue it belongs to, and the wamid is the only thing the webhook
// carries — see the `failed` branch below.
const exists = db.prepare('SELECT wa_id, run_id, status, dir, type FROM messages WHERE wamid = ?');

// Write-once, so a redelivery, a replay or a later status never reprices history.
const setPricing = db.prepare(`UPDATE messages SET pricing_type = ?, pricing_category = ?, billable = ?
  WHERE wamid = ? AND pricing_type IS NULL AND pricing_category IS NULL AND billable IS NULL`);
const str = v => (typeof v === 'string' && v ? v.slice(0, 64) : null);
function recordPricing(id, p) {
  if (!p || typeof p !== 'object') return;
  const billable = typeof p.billable === 'boolean' ? Number(p.billable) : null;
  if (str(p.type) || str(p.category) || billable !== null) setPricing.run(str(p.type), str(p.category), billable, id);
}

// Returns a descriptor on the transition INTO 'failed', so the caller can put
// the contact back on the retry ladder; undefined for every other status and
// for a redelivery of a failure already recorded. Meta accepts most sends and
// reports the refusal minutes or hours later over this webhook, so this is the
// path most 131049s actually take — the send-time ladder in services/campaign.js
// never sees them.
function applyStatus(status) {
  const id = status.id;
  const st = status.status;
  const row = exists.get(id);
  if (!row) {
    if (!settleUnknownSend(status)) return onUnknownStatus(status);
    return claimHeld(id) || applyStatus(status);
  }

  // Meta's own clock, not ours — the same idiom the inbound path uses. The
  // server clock dated a Diagnostics replay's every delivery and failure to
  // the day of the replay, and a redelivered failure drifted forward each
  // time, in the run report and the CSV that shows them. The rank guards make
  // an out-of-order timestamp harmless either way.
  const now = Number(status.timestamp) ? Number(status.timestamp) * 1000 : Date.now();
  recordPricing(id, status.pricing);

  if (st === 'failed') {
    // A device that has acknowledged delivery cannot un-receive the message.
    // Meta redelivers statuses and promises no order, so a `failed` landing
    // after `delivered`/`read` for the SAME wamid is a stale or contradictory
    // event, never a real refusal — and acting on it walked a contact whose
    // message was on their phone onto the retry ladder, re-sending the same
    // campaign copy every three hours. `advance` already refuses the mirror
    // case (a `delivered` after a `failed`); this is the same rank rule, from
    // the other side. markFailed is unguarded below only for rows that have
    // not reached `delivered`, where a later failure genuinely can carry a
    // better error code than an earlier one.
    if (row.status === 'delivered' || row.status === 'read') {
      log('warn', `stale "failed" for ${id} ignored — already ${row.status}`);
      return;
    }
    const code  = status.errors?.[0]?.code ?? null;
    const title = status.errors?.[0]?.title ?? null;
    const hint  = explainFor(code, row.wa_id);
    // markFailed always runs — a later failure webhook can carry a better
    // error code/title than an earlier one — but failLog and the operator log
    // are gated on the transition INTO 'failed'. Meta redelivers, and unlike
    // `advance` this path has no rank guard, so without this check every
    // redelivery of the same failure pushed another failLog entry; failLog is
    // capped at 50, so a handful of redelivered duplicates could evict every
    // genuinely distinct failure from the operator's view (F6).
    const alreadyFailed = row.status === 'failed';
    markFailed.run(now, code, title, id);
    // The message just left the conversation, so the thread's clock has to stop
    // counting it. Idempotent — it recomputes from the rows rather than adjusting
    // a value — so a redelivered failure webhook costs one UPDATE and changes
    // nothing.
    restampThread.run(row.wa_id);
    if (!alreadyFailed) {
      S.failLog.push({ time: istDateTime(Date.now()), phone: row.wa_id, error: title, code, hint, source: 'webhook' });
      if (S.failLog.length > 50) S.failLog.shift();
      log('warn', `delivery failed — ${displayId(row.wa_id)} [${code}] ${title || ''}`);
      if (hint) log('warn', `   ↳ ${hint}`);
    }
    // Gated on the same transition as the log for the same reason: replay and
    // Meta's own redeliveries must not each hand the contact another attempt.
    // Only the descriptor is returned — what to DO about a failure is a
    // campaign decision, and services/messages.js does not import the loop.
    return alreadyFailed ? undefined
      : { failed: true, waId: row.wa_id, runId: row.run_id, wamid: id, code, title };
  }

  const rank = STATUS_RANK[st];
  if (rank === undefined) return;          // a status value this app does not model
  const moved = advance.run(st, now, rank, now, id, rank).changes;
  // A service message's first delivery may be the one that crosses 800 or 1,000 this month.
  if (moved && rank >= 2 && !(STATUS_RANK[row.status] >= 2) && row.dir === 'out' && row.type !== 'template') {
    noteServiceThresholds(now);
  }
}

// Counters are derived, not incremented. This removes the drift class of bug
// entirely: there is no number that can disagree with the messages it counts.
//
// Counted per CONTACT, not per row. A delivery failure that comes back over the
// webhook puts the contact back on the ladder, and the next attempt writes a
// SECOND outbound row for the same person — so `count(*)` reported six accepted
// on a run of five, and a contact reached on attempt two stayed in `failed`
// forever beside their own `delivered`. The inner query collapses each contact
// to their best outcome, which is also the only reading an operator has: one
// person either heard from us or did not.
//
// 'failed' ranks BELOW every other status rather than above it, the opposite of
// STATUS_RANK. That rank is about one wamid, where a failure is terminal;
// this one is about one person across several attempts, where any attempt that
// landed is the answer.
const runCounts = db.prepare(`
  SELECT count(*)                                        AS accepted,
         sum(CASE WHEN best >= 2 THEN 1 ELSE 0 END)      AS delivered,
         sum(CASE WHEN best  = 3 THEN 1 ELSE 0 END)      AS read,
         sum(CASE WHEN best  < 0 THEN 1 ELSE 0 END)      AS failed
    FROM (
      SELECT max(CASE status
                   WHEN 'read'      THEN 3 WHEN 'delivered' THEN 2
                   WHEN 'sent'      THEN 1 WHEN 'accepted'  THEN 0
                   WHEN 'failed'    THEN -1 ELSE 0 END)  AS best
        FROM messages
       WHERE dir = 'out' AND run_id IS ?
       GROUP BY wa_id
    )
`);

const ZERO_COUNTS = { accepted: 0, delivered: 0, read: 0, failed: 0 };

function countsForRun(runId) {
  // run_id IS NULL is not "no current campaign" in the messages table — it is
  // the bucket inbox replies (services/inbox.js) and migrated legacy rows
  // (services/migrate.js) deliberately land in, by design. Querying it for a
  // null run would report every inbox reply and migrated row as if it were
  // the current campaign's traffic — a self-hoster who just migrated sees a
  // campaign that looks already run, and a resumed campaign with a forgotten
  // run id would bill free-form replies at the template rate (F1). "No
  // current run" means zero, full stop.
  if (runId == null) return { ...ZERO_COUNTS };
  const r = runCounts.get(runId);
  return {
    accepted:  r.accepted  || 0,
    delivered: r.delivered || 0,
    read:      r.read      || 0,
    failed:    r.failed    || 0,
  };
}

// ── What today's sending has actually cost the daily cap ───────────────────────
// Derived, like every other counter in this file, and for a reason an operator
// hit directly: Meta answers most sends with HTTP 200 and a wamid, then decides
// minutes or hours later that it will not deliver — for the recipient's per-user
// marketing cap, or on quality grounds — and says so over the status webhook.
//
// The incremented counter this replaces had already spent that slot and never
// got it back. A day of 800 accepts with 200 later refused reported 800 against
// the cap when only 600 messages existed, so the loop parked for the night with
// a fifth of the day's allowance burnt on messages nobody received. Counting the
// rows instead hands the slot back the instant the failure webhook lands, and
// there is no second number to keep in step with the first.
//
// Counted per CONTACT, not per row, and for two reasons: the retry ladder writes
// a second outbound row for the same person, and Meta's own messaging limit is
// on unique users per day rather than on messages.
//
// A contact counts if ANY of their sends today is not `failed` — the same
// "best outcome per person" rule runCounts uses above.
//
// `type = 'template'` matters: services/inbox.js writes free-form replies here
// too, with type 'text' or a media kind. Those go out inside the 24-hour service
// window, are not marketing, and Meta does not count them against the messaging
// tier this cap exists to stay under — so answering a customer must not spend a
// campaign's allowance. Campaign sends and test sends are the 'template' rows.
//
// Exported as a string so test.js asserts the plan of the statement this app
// actually runs — once per message sent, on idx_messages_cap (src/lib/db.js).
const SENT_SINCE_SQL = `
  SELECT count(*) AS n FROM (
      SELECT wa_id FROM messages
       WHERE dir = 'out' AND type = 'template' AND at >= ?
       GROUP BY wa_id
      HAVING sum(CASE WHEN status = 'failed' THEN 0 ELSE 1 END) > 0
  )
`;
const sentSinceQ = db.prepare(SENT_SINCE_SQL);

const sentSince = at => sentSinceQ.get(at).n || 0;

// When the next counted contact leaves the rolling 24 hours — the loop's park
// deadline while the warm-up rung is the cap (warmup.js:capWindow). A contact
// stays counted while ANY non-failed template send of theirs is inside the
// window, sentSince's rule above, so they leave at their LATEST such send + 24h;
// the earliest of those is the next free slot. The extra second lands the wake
// strictly past the boundary, so the re-check cannot count the same contact
// again and park for nothing. Asked at every cap park, which in a rolling window
// is once per freed slot, so it is sentSince's range seek on idx_messages_cap —
// never a read of the whole message history.
const SLOT_FREES_SQL = `
  SELECT min(last) AS at FROM (
      SELECT max(at) AS last FROM messages
       WHERE dir = 'out' AND type = 'template' AND at >= ? AND status IS NOT 'failed'
       GROUP BY wa_id)`;
const slotFreesQ = db.prepare(SLOT_FREES_SQL);
const WINDOW_MS = 86400000;
// `now` is a parameter for the same reason nextPending's is.
const slotFreesAt = (now = Date.now()) => {
  const at = slotFreesQ.get(now - WINDOW_MS).at;
  return at == null ? null : at + WINDOW_MS + 1000;
};

// Which IST days this number actually sent on, as 'YYYY-MM-DD'. The warm-up
// ladder counts sending days, and it used to know about them only from
// warmup.json — a file that did not exist before the ladder was written, is not
// in the backup a self-hoster is most likely to take (the database is), and is
// absent on a machine the deployment moved to. Losing it silently restarted a
// mature number at twenty messages a day.
//
// SQLite's date() works on seconds, hence /1000; sqlDayShift() moves UTC to the business's clock, the one todayKey uses.
// Rows Meta refused are excluded on purpose: a day whose every send was refused
// is not evidence the number sends steadily, which is the only thing the ladder
// is measuring.
// Templates only, for the same reason sentSince filters on them: a day spent
// answering the inbox is not a day this number sent marketing traffic, and the
// ladder is measuring the latter.
const sendingDaysQ = db.prepare(`
  SELECT DISTINCT date(at / 1000, 'unixepoch', ?) AS day
    FROM messages
   WHERE dir = 'out' AND type = 'template' AND test = 0 AND (status IS NULL OR status <> 'failed')
   ORDER BY day
`);

const sendingDays = () => sendingDaysQ.all(sqlDayShift()).map(r => r.day);

// Accepted test sends since `at`, and the oldest of them: the hourly limit and when it next has room.
const testSendsQ = db.prepare("SELECT count(*) AS n, min(at) AS oldest FROM messages WHERE dir = 'out' AND test = 1 AND at >= ?");
const testSendsSince = at => testSendsQ.get(at);

// ── The durability boundary ────────────────────────────────────────────────────
// Meta's Cloud API is webhook-push only: there is no endpoint that returns past
// messages. A batch lost between the 200 OK and the disk is lost permanently,
// so the raw envelope is written first and the ACK depends on it. An un-ACKed
// webhook is one Meta redelivers, which is a problem that fixes itself.
const insertEvent = db.prepare('INSERT INTO webhook_events (received_at, body) VALUES (?, ?)');
const stampEvent  = db.prepare('UPDATE webhook_events SET processed_at = ? WHERE id = ?');
// Exported so test.js asserts the plan of this exact string: /health asks it on
// every probe, and it must stay on idx_webhook_unprocessed (src/lib/db.js).
const UNPROCESSED_COUNT_SQL = 'SELECT count(*) AS n FROM webhook_events WHERE processed_at IS NULL';
const countUnprocessed = db.prepare(UNPROCESSED_COUNT_SQL);

// Throws on failure by design. The route turns that throw into a 500.
function recordEnvelope(rawText) {
  return Number(insertEvent.run(Date.now(), rawText).lastInsertRowid);
}

function markEnvelopeProcessed(id) {
  stampEvent.run(Date.now(), id);
}

// Unprocessed rows are the replay queue — Diagnostics → Replay
// (services/ingest.js:replayUnprocessed) drains it, and this count is the
// signal to press it. Surfaced on /health (F5) rather than left to a log line
// in the 500-entry ring buffer that /api/start wipes.
function unprocessedWebhookCount() {
  return countUnprocessed.get().n;
}

// ── Campaign runs ──────────────────────────────────────────────────────────────
// A reset starts a new run; it never deletes. The five counter integers this
// replaces used to be zeroed on /start, which was harmless when the message
// index was throwaway bookkeeping and would now mean deleting history.
const insertRun = db.prepare(`
  INSERT INTO campaign_runs (started_at, label, template_body, template_lang, header_asset)
  VALUES (?, ?, ?, ?, ?)
`);

// One argument on purpose. Three of the four call sites (CSV upload, reset,
// crash resume) have no template body in hand and would have to invent one for
// an object signature — but all four already read the label out of S.config, so
// reading the body from there too adds no coupling that was not already here.
// If the body is stale at one of those sites, so is the name: they fail
// together or not at all, which is the honest outcome.
//
// ?? null on every bind is required: node:sqlite throws on an undefined bind,
// and a campaign.json saved before this change carries no headerAssetId.
// The picked header, validated against the library before it is bound:
// node:sqlite enforces the header_asset REFERENCES, so a pick whose row was
// since deleted would make the write throw "FOREIGN KEY constraint failed" —
// and every CSV upload, or every Start, with it. A tombstoned pick is nulled
// too — its bytes are gone and every send of it would be refused by name anyway.
function pickedHeader() {
  let headerAsset = S.config.headerAssetId ?? null;
  if (headerAsset != null) {
    const a = require('./media').getAsset(headerAsset);
    if (!a || a.deleted_at) headerAsset = S.config.headerAssetId = null;
  }
  return headerAsset;
}

function startRun(label) {
  const id = Number(insertRun.run(
    Date.now(),
    label ?? null,
    S.config.templateBody     ?? null,
    S.config.templateLanguage ?? null,
    pickedHeader(),
  ).lastInsertRowid);
  S.currentRunId = id;
  return id;
}

// ── History records what was SENT, not what was picked at upload ────────────────
// A run is opened when the CSV is uploaded, and it used to be named and
// described from whatever template was selected at that moment. The operator
// then picked a different one and pressed Start — so the second campaign is in
// History as "promo_a", and Dussehra's as "template_1" with the wrong body and
// no image. Re-stamped at the FIRST Start, after /start has adopted the
// template from Meta and passed every check: label, body, language, header and
// the start time ("Started" otherwise shows the upload time). Only ever before
// the run is walked — once a message has gone out, the record of what it said
// is history and nothing rewrites it.
//
// A run staged from the server's own contact list keeps saying so.
const SERVER_LIST = ' (server list)';
const restampQ = db.prepare(`
  UPDATE campaign_runs SET started_at = ?, label = ?, template_body = ?, template_lang = ?, header_asset = ?
   WHERE id = ?`);
const runRecordQ = db.prepare('SELECT label, template_lang FROM campaign_runs WHERE id = ?');

function restampRun(runId, at = Date.now()) {
  if (runId == null || runWalked(runId)) return false;
  const was = runRecordQ.get(runId)?.label || '';
  const name = S.config.templateName || was.replace(SERVER_LIST, '') || null;
  const label = name && was.endsWith(SERVER_LIST) ? name + SERVER_LIST : name;
  restampQ.run(at, label, S.config.templateBody ?? null, S.config.templateLanguage ?? null, pickedHeader(), runId);
  return true;
}

// The {{n}} values a run sends ({ body, extra }), or null for a run stamped before the column existed.
const runParamsQ    = db.prepare('SELECT param_values FROM campaign_runs WHERE id = ?');
const setRunParamsQ = db.prepare('UPDATE campaign_runs SET param_values = ? WHERE id = ?');
function runParams(runId) {
  const raw = runId == null ? null : runParamsQ.get(runId)?.param_values;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
const setRunParams = (runId, set) => (runId == null ? false : setRunParamsQ.run(JSON.stringify(set), runId).changes > 0);

// Which template a run was STARTED with — its label, minus the server-list
// suffix, and its language — for /start's refusal to continue a walked run
// with a different one. null when nothing is recorded.
function runTemplate(runId) {
  const r = runId == null ? null : runRecordQ.get(runId);
  if (!r) return null;
  return { name: (r.label || '').replace(SERVER_LIST, '') || null, language: r.template_lang ?? null };
}

// The single outbound write path. Both the campaign loop and the test-send
// route call this, which is what ends the two-parallel-stores problem — and it
// is why a thread now shows the template that opened the conversation.
//
// asset_id is the template's header file, for a campaign or test send that had
// one: what History counts ("Catalogue.pdf — 676 people"). Without it the
// only record of the file was campaign_runs.header_asset, which is what the run
// INTENDED — and the one thing the old History could not say was what went out.
const insertOut = db.prepare(`
  INSERT OR IGNORE INTO messages (wamid, wa_id, dir, type, body, at, status, run_id, asset_id, test)
  VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?)
`);

// last_inbound_at is untouched: an outbound message does not open the customer
// service window, and unread counts inbound only.
const upsertOutThread = db.prepare(`
  INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at)
  VALUES (?, ?, 0, 0, ?)
  ON CONFLICT(wa_id) DO UPDATE SET
    name    = COALESCE(NULLIF(excluded.name, threads.wa_id), threads.name),
    last_at = max(threads.last_at, excluded.last_at)
`);

// Returns what applyStatus returns on the transition into 'failed' — or null —
// for a status that arrived before this send was recorded (see onUnknownStatus
// above). The CALLER hands that to services/campaign.js:handleDeliveryFailure,
// exactly as services/ingest.js would have: what to do about a failure is a
// campaign decision, and this module does not import the loop. Claimed after
// the COMMIT, so the row the held status is about already exists.
function recordOutbound({ wamid, waId, name, type = 'template', body = null, at = Date.now(), runId = null,
                          assetId = null, status = 'accepted', test = false }) {
  tx(() => {
    insertOut.run(wamid, waId, type, body, at, status, runId, assetId ?? null, test ? 1 : 0);
    upsertOutThread.run(waId, name || waId, at);
  });
  return claimHeld(wamid);
}

// A campaign send's queue stamp and message row, in one transaction: no crash can leave one without the other.
// Held statuses are claimed after it commits, so the row they are about exists.
function recordCampaignSend({ runId, phone, wamid, name, body, assetId = null, at = Date.now() }) {
  tx(() => {
    markSent.run(wamid, at, runId, phone);
    insertOut.run(wamid, phone, 'template', body, at, 'accepted', runId, assetId ?? null, 0);
    upsertOutThread.run(phone, name || phone, at);
  });
  return claimHeld(wamid);
}

// The number an outbound message was sent TO, in the form the campaign dialed
// it. An opt-out tap answers a template and carries that template's wamid as
// context.id — and the wa_id the tap comes FROM is not always the same string
// (services/ingest.js names the countries). A primary-key lookup, so asking it
// for every tap costs nothing.
const dialedQ = db.prepare("SELECT wa_id FROM messages WHERE wamid = ? AND dir = 'out'");
const waIdForWamid = wamid => dialedQ.get(wamid)?.wa_id ?? null;

// ── The send queue ─────────────────────────────────────────────────────────────
// Written when a CSV is uploaded, walked when the campaign runs. The resume
// point is a query, never a saved integer: a counter that a crash leaves ahead
// of reality silently skips people, and this is the shape that cannot.
const insertRecipient = db.prepare(`
  INSERT OR REPLACE INTO run_recipients (run_id, phone, name, seq, skipped_reason, error_code)
  VALUES (?, ?, ?, ?, ?, NULL)
`);

// TWO queries, asked in order, rather than one with a disjunction — and the
// order is the point twice over.
//
// Behaviour: a contact nobody has tried yet comes before a retry that has come
// due. One ORDER BY seq over both could not express that, because a retry row
// keeps the seq it was staged with — so a failure at seq 12 coming due jumped
// ahead of six hundred people the run had never attempted, spending the day's
// cap on second attempts while first attempts waited. Reaching everyone once is
// what a campaign is for; the ladder is what happens afterwards.
//
// Plan: each half is a clean index seek, which the merged version was not. The
// disjunction implied neither index's predicate, so SQLite fell back to the
// primary key plus a temp b-tree sort — a full scan of the run, once per
// message. Split, the first half is exactly idx_run_recipients_pending and the
// second is exactly idx_run_recipients_retry, ORDER BY included. Both are
// asserted on the query plan in test.js.
// skipped_reason and error_code travel with the row: the loop's progress index
// adds one only for an untried row (a due retry is already inside `attempted`
// as `retrying`), and the disabled branch preserves the ladder's last error
// code — neither can work if the column stays behind in the table.
// ladder_code and ladder_attempts travel for the same reason: this row is what
// scheduleRetry is handed, and without them every contact reads as on the first
// rung of whatever code failed them last — a ladder that never ends.
//
// Exported as the exact strings prepared here, because test.js asserts each
// half's QUERY PLAN. A copy retyped into the test stays green while the shipped
// statement drifts off its index, which is the one regression that test is for.
const NEXT_UNTRIED_SQL = `
  SELECT phone, name, seq, attempts, retry_after, skipped_reason, error_code,
         ladder_code, ladder_attempts FROM run_recipients
   WHERE run_id = ? AND wamid IS NULL AND skipped_reason IS NULL
   ORDER BY seq LIMIT 1`;
const nextUntriedQ = db.prepare(NEXT_UNTRIED_SQL);

// Ordered by DEADLINE, not by seq: within the ladder the honest queue is "whose
// turn came up first", and idx_run_recipients_retry is (run_id, retry_after) so
// this is the same seek that answers nextRetryAtQ.
const NEXT_DUE_RETRY_SQL = `
  SELECT phone, name, seq, attempts, retry_after, skipped_reason, error_code,
         ladder_code, ladder_attempts FROM run_recipients
   WHERE run_id = ? AND wamid IS NULL AND skipped_reason = 'retry' AND retry_after <= ?
   ORDER BY retry_after LIMIT 1`;
const nextDueRetryQ = db.prepare(NEXT_DUE_RETRY_SQL);

// The soonest a row waiting on backoff becomes sendable, or null when none are.
// This is what tells a drained-but-not-finished run to wait rather than declare
// itself done.
const nextRetryAtQ = db.prepare(`
  SELECT min(retry_after) AS at, count(*) AS n FROM run_recipients
   WHERE run_id = ? AND wamid IS NULL AND skipped_reason = 'retry'
`);

// The loop's park deadline for a throttle on the sending NUMBER (lib/errors.js
// SENDER_LEVEL): the latest live rung any contact on this run is waiting out for
// such a code. Derived from the rows BOTH ladder entrances already write —
// scheduleRetry at send time, requeueAfterDelivery from the webhook — so the
// park needs no state of its own, survives a restart, and a replayed webhook
// cannot extend it (the requeue is wamid-guarded). Asked before every send, so
// it is exactly idx_run_recipients_retry's predicate plus a range on its key.
const SENDER_THROTTLE_SQL = `
  SELECT max(retry_after) AS until FROM run_recipients
   WHERE run_id = ? AND skipped_reason = 'retry' AND wamid IS NULL
     AND retry_after > ? AND error_code IN (${[...SENDER_LEVEL].join(',')})`;
const senderThrottleQ = db.prepare(SENDER_THROTTLE_SQL);

// skipped_reason and retry_after are cleared on success: a row that failed
// once, waited, and then went out is a SENT row, not a sent-and-also-retrying
// one. Leaving them set would double-count it in every progress query below.
const markSent = db.prepare(`
  UPDATE run_recipients
     SET wamid = ?, attempted_at = ?, skipped_reason = NULL, error_code = NULL, retry_after = NULL
   WHERE run_id = ? AND phone = ?
`);
// retry_after is cleared here too — a permanently skipped row must never look
// pending again, whatever it was waiting for before.
// `wamid IS NULL`: a row Meta's report already settled as sent (an earlier unanswered try) is not unsent by a later failure.
const markSkipped = db.prepare(`
  UPDATE run_recipients
     SET skipped_reason = ?, error_code = ?, attempted_at = ?, retry_after = NULL
   WHERE run_id = ? AND phone = ? AND wamid IS NULL
`);
// attempts is incremented in SQL rather than read-modify-written in JS: the row
// is the only place the count lives, and a crash between the read and the write
// would otherwise hand the contact a free extra attempt on every restart.
//
// Two counts, because a contact can be on more than one ladder in a run.
// `attempts` is the TOTAL — what "tried N×" and the report CSV render — and it
// never resets. `ladder_attempts` is the rung on the ladder of `ladder_code`,
// and restarts at 1 when a different code fails them: three network blips must
// not spend 131049's three day-spaced rungs. The CASE compares against
// ladder_code and never error_code — markSent nulls error_code on every accept,
// and a webhook failure arrives after the accept, so a CASE on error_code would
// restart at 1 on every rung and the ladder would never end. Every SET term
// reads the row as it was before this UPDATE, so the CASE sees the OLD
// ladder_code. The code is bound twice, positionally (node:sqlite cannot mix
// ? with ?N).
const LADDER_SET = `ladder_attempts = CASE WHEN ladder_code IS ? THEN ladder_attempts + 1 ELSE 1 END,
         ladder_code = ?`;
//
// `IS NOT 'stopped'`: a Stop is final, and it closes the queue synchronously
// while a send can still be in flight. The loop checks stopFlag before it gets
// here, but the guard is in SQL so that a write racing the close-out is a no-op
// whatever the JS checked — parking a stopped contact back on the ladder is how
// a campaign the operator ended comes back to message them.
const markRetry = db.prepare(`
  UPDATE run_recipients
     SET skipped_reason = 'retry', error_code = ?, attempted_at = ?,
         retry_after = ?, attempts = attempts + 1,
         ${LADDER_SET}
   WHERE run_id = ? AND phone = ? AND skipped_reason IS NOT 'stopped' AND wamid IS NULL
`);

// ── Stop is final ──────────────────────────────────────────────────────────────
// Everyone the run still owed a message to — never tried, or waiting on the
// ladder — is closed out as 'stopped'. They are RESOLVED, not pending: nothing
// will ever walk this queue again, and leaving them as 'retry' is exactly the
// limbo the owner found a month later, 72 people on screen as "retrying" for a
// campaign that had been stopped. retry_after goes with it, because a deadline
// nothing acts on is a promise the screen would go on making.
//
// attempted_at is left alone: it is when we last TRIED them, and ended_at is the
// max of it. When the campaign was stopped is campaign_runs.stopped_at.
//
// One-off UPDATE, so the disjunction costs nothing — this is not the per-message
// path nextPending's two-query split exists for.
const closeOutQ = db.prepare(`
  UPDATE run_recipients SET skipped_reason = 'stopped', retry_after = NULL
   WHERE run_id = ? AND wamid IS NULL
     AND (skipped_reason IS NULL OR skipped_reason = 'retry')`);
// Stamped once. A second Stop, or a Reset after a Stop, must not move the date
// the history line names — the first is when the operator ended it.
const stampStopQ = db.prepare(
  'UPDATE campaign_runs SET stopped_at = ?, stop_note = ? WHERE id = ? AND stopped_at IS NULL');
const stoppedQ = db.prepare('SELECT stopped_at, stop_note FROM campaign_runs WHERE id = ?');

// The send that was already on the wire when Stop landed, and failed. Truth for
// a success wins outright (markSent has no guard: a message that went out went
// out). A failure the campaign would have tried AGAIN is recorded as 'stopped'
// with its code — the try happened, so the report can say what Meta answered —
// and never as 'retry'. `attempts + 1` because for a stopped row the column is
// the tries actually made, the same reading a retry row has (ui.jsx:triesFor).
// It closes the row itself rather than assuming the route already did, so a
// row the close-out somehow missed cannot be left pending under a stopped run.
const markStoppedTry = db.prepare(`
  UPDATE run_recipients
     SET skipped_reason = 'stopped', retry_after = NULL, error_code = ?,
         attempted_at = ?, attempts = attempts + 1
   WHERE run_id = ? AND phone = ? AND wamid IS NULL
     AND (skipped_reason IS NULL OR skipped_reason IN ('retry', 'stopped'))`);

// The same ladder, entered from the other end. Meta accepted the send — so this
// row already carries a wamid and the queue reads it as done — and only failed
// it later, over a webhook. Un-stamping the wamid is what puts the contact back
// in front of nextPending; without it the run closes with them never reached,
// which is the whole bug this closes.
//
// `AND wamid = ?` is the idempotency guard, and it is load-bearing twice over.
// Meta redelivers statuses and the Diagnostics replay button re-runs stored
// envelopes, so this statement must be safe to run again: a second webhook for
// a wamid the row no longer carries matches nothing. It also protects against
// the out-of-order case — a stale failure for attempt two arriving after
// attempt three has already gone out must not un-send attempt three.
// The per-code count is the same two terms markRetry sets, for the same reason:
// this is 131049's usual entrance, and the row it meets has had error_code
// nulled by the accept.
const requeueAfterDelivery = db.prepare(`
  UPDATE run_recipients
     SET wamid = NULL, skipped_reason = 'retry', error_code = ?,
         attempted_at = ?, retry_after = ?, attempts = attempts + 1,
         ${LADDER_SET}
   WHERE run_id = ? AND phone = ? AND wamid = ?
`);

// ladder_code / ladder_attempts: handleDeliveryFailure reads the rung off this
// row, exactly as scheduleRetry reads it off nextPending's.
const recipientQ = db.prepare(
  'SELECT phone, name, seq, wamid, skipped_reason, error_code, attempts, retry_after, '
  + 'ladder_code, ladder_attempts '
  + 'FROM run_recipients WHERE run_id = ? AND phone = ?');

// `disabled` is broken out from `skipped` because it is the only skip that
// costs nothing and was known in advance: pricing subtracts it to get the
// billable count, and the operator reads it as "these people are on your list
// but switched off" rather than "these sends failed".
//
// 'retry' is counted apart from every other skipped_reason and NOT as skipped:
// a row waiting on backoff has not been given up on, it is queued for later.
// Folding it into `skipped` would make a run with people still to message
// report itself as finished — which is exactly the leak the retry ladder exists
// to close.
//
// 'stopped' IS inside `skipped` — resolved, so a stopped run reads as finished —
// and is also counted on its own, with the part of it nobody ever tried broken
// out: progressForRun needs that to keep `attempted` honest.
const progressQ = db.prepare(`
  SELECT count(*)                                                    AS total,
         sum(CASE WHEN wamid IS NOT NULL THEN 1 ELSE 0 END)          AS sent,
         sum(CASE WHEN skipped_reason IS NOT NULL
                   AND skipped_reason <> 'retry' THEN 1 ELSE 0 END)  AS skipped,
         sum(CASE WHEN skipped_reason = 'disabled' THEN 1 ELSE 0 END) AS disabled,
         sum(CASE WHEN wamid IS NULL
                   AND skipped_reason = 'retry' THEN 1 ELSE 0 END)   AS retrying,
         sum(CASE WHEN wamid IS NULL
                   AND skipped_reason = 'stopped' THEN 1 ELSE 0 END) AS stopped,
         sum(CASE WHEN wamid IS NULL AND skipped_reason = 'stopped'
                   AND attempted_at IS NULL THEN 1 ELSE 0 END)       AS stopped_untried
    FROM run_recipients WHERE run_id = ?
`);

// ── Where every contact in the run actually ended up ───────────────────────────
// progressForRun answers "how far along is this", which is a different question
// to "what happened to my list". An operator reading `failed: 180` next to
// `retrying: 40` cannot tell whether those forty are inside the hundred and
// eighty or beside it, and the honest answer — beside — was nowhere on screen.
//
// Every recipient row lands in exactly ONE bucket here, and the buckets sum to
// `total`. That is the whole contract: if a number is missing from the screen it
// is missing from the sum, and the sum is the CSV. `read` is the one deliberate
// exception — it is a subset of `delivered`, not a bucket beside it, because a
// message that was read was also delivered.
//
// The join is on the wamid the queue row currently CARRIES. A contact the
// webhook ladder put back has no wamid, so they read as retrying rather than as
// the send Meta already refused — which is the correct answer while another
// attempt is still owed to them.
// ONE copy of the rule, interpolated into both the count query and the list
// query below. The count on the card and the names behind it have to be the same
// answer to the same question — an operator who clicks "12 failed" and is shown
// eleven contacts has been told the app is lying, and cannot tell which half.
// A second hand-written CASE is exactly how those two drift apart.
const BUCKET_CASE = `CASE
    -- Never attempted: switched off before the queue was built. Split by WHY,
    -- because "asked us to stop" and "Meta says this number cannot receive
    -- messages" are the same skip to the loop and completely different facts to
    -- the person reading the report.
    WHEN r.skipped_reason = 'disabled' AND c.disabled_reason = 'failed_hard' THEN 'unreachable'
    WHEN r.skipped_reason = 'disabled'                                       THEN 'optedOut'
    WHEN r.skipped_reason = 'retry'                                          THEN 'retrying'
    -- Closed out by Stop or Reset before anyone tried them again (or at all).
    -- Its own bucket, ahead of the generic give-up below: "Meta refused them"
    -- and "you ended the campaign first" are different facts, and filing these
    -- under failed would blame Meta for the operator's Stop.
    WHEN r.skipped_reason = 'stopped'                                        THEN 'stopped'
    -- Attempted and given up on: the send-time ladder exhausted, or a code that
    -- was never retryable. Which of the two buckets it belongs to is the error
    -- code's business — bucketOf() below, never a code list repeated in SQL.
    WHEN r.skipped_reason IS NOT NULL                                        THEN 'gaveUp'
    WHEN r.wamid IS NULL                                                     THEN 'pending'
    WHEN m.status = 'failed'                                                 THEN 'gaveUp'
    WHEN m.status = 'read'                                                   THEN 'read'
    WHEN m.status = 'delivered'                                              THEN 'delivered'
    ELSE 'sent'
  END`;

const BUCKET_FROM = `
    FROM run_recipients r
    LEFT JOIN messages m ON m.wamid = r.wamid
    LEFT JOIN contacts c ON c.phone = r.phone
   WHERE r.run_id = ?`;

const funnelQ = db.prepare(`
  SELECT ${BUCKET_CASE}                         AS bucket,
         COALESCE(r.error_code, m.error_code)   AS code,
         count(*)                               AS n
  ${BUCKET_FROM}
   GROUP BY bucket, code
`);

// The half of the rule SQL cannot express, because it is a policy call in
// lib/errors.js rather than a value in a column. Both the aggregate and the
// per-contact list run their raw bucket through this, so neither can decide a
// 131026 differently from the other.
//
// 'read' resolves to 'delivered' here: a message that was read was also
// delivered, so it belongs in that bucket for the purpose of "which list is this
// contact in". The read COUNT is kept separately by funnelForRun.
function bucketOf(raw, code) {
  if (raw === 'read')   return 'delivered';
  if (raw !== 'gaveUp') return raw;
  if (skipDisposition(code) !== 'permanent') return 'failed';
  // A permanent code that is the person's own choice (131050) is an opt-out,
  // not an undeliverable number — the same split BUCKET_CASE makes for the
  // never-attempted half through c.disabled_reason, and from the same answer
  // suppressIfPermanent wrote there, so the two halves cannot disagree.
  return disableReasonFor(code) === 'opt_out' ? 'optedOut' : 'unreachable';
}

const ZERO_FUNNEL = {
  total: 0, delivered: 0, read: 0, sent: 0, pending: 0,
  retrying: 0, stopped: 0, failed: 0, unreachable: 0, optedOut: 0,
};

// `unreachable` is the one an operator asked for by name: contacts nothing will
// ever try again, because Meta reports the number as undeliverable — usually
// "not on WhatsApp". It gathers both halves of that fact: someone disabled by an
// EARLIER run's hard failure and never attempted here, and someone attempted
// here who came back 131026. Which codes count is lib/errors.js:skipDisposition,
// not a list kept twice — and 131050, permanent but the person's own choice,
// goes to optedOut beside the people who asked us to stop (bucketOf above).
function funnelForRun(runId) {
  const f = { ...ZERO_FUNNEL };
  if (runId == null) return f;
  for (const r of funnelQ.all(runId)) {
    const n = r.n || 0;
    f.total += n;
    // Counted twice on purpose, and only here: read ⊂ delivered, so folding it
    // into the sum as its own bucket would make the buckets miss `total` by
    // exactly the number of people who have read receipts switched on.
    if (r.bucket === 'read') f.read += n;
    f[bucketOf(r.bucket, r.code)] += n;
  }
  return f;
}

// What this run will actually cost, asked against the CURRENT enabled flags
// rather than against the snapshot taken when the queue was staged. Disabling
// someone mid-run stops them being messaged — the loop re-checks — but without
// this join the estimate went on including them until the loop got that far,
// and an operator who has just disabled a contact reasonably expects the number
// to move.
//
// A row that already went out is counted whatever happened to the contact
// afterwards: that message was sent and will be billed. A row skipped for any
// reason cost nothing and is not — but a row waiting on a retry is still going
// to be attempted, so it is billable exactly like an untouched one.
const billableQ = db.prepare(`
  SELECT count(*) AS n
    FROM run_recipients r
    LEFT JOIN contacts c ON c.phone = r.phone
   WHERE r.run_id = ?
     AND ( r.wamid IS NOT NULL
        OR ((r.skipped_reason IS NULL OR r.skipped_reason = 'retry')
             AND COALESCE(c.enabled, 1) = 1) )
`);

// attempts and retry_after travel with the report: "we tried this person three
// times and Meta said the same thing each time" is a different sentence to "we
// tried once", and the operator is the one who has to act on the difference.
const skippedQ = db.prepare(`
  SELECT phone, name, skipped_reason, error_code, attempted_at, attempts, retry_after,
         ladder_code, ladder_attempts
    FROM run_recipients
   WHERE run_id = ? AND skipped_reason IS NOT NULL
   ORDER BY seq
`);

// The message status is joined in rather than inferred from the queue row. A
// row with a wamid means "Meta accepted this", which the list rendered as
// "sent" — and went on saying it about a contact Meta had since refused to
// deliver to. The join is on the wamid the row currently carries, so a contact
// waiting on the ladder (wamid NULL) matches nothing and reads as retrying.
// `bucket` and `code` come back with every row, from the same CASE the counts
// are made of — so "show me the 12 that failed" filters on the identical rule
// rather than on the view's own re-reading of skipped_reason and status. The old
// version left that re-reading to history.jsx, which is how a list can quietly
// stop matching the number above it.
const recipientsQ = db.prepare(
  `SELECT r.phone, r.name, r.seq, r.wamid, r.skipped_reason, r.error_code,
          r.attempts, r.retry_after, r.attempted_at, r.ladder_code, r.ladder_attempts, m.status,
          m.at AS sent_at, m.status_at,
          ${BUCKET_CASE} AS raw_bucket,
          COALESCE(r.error_code, m.error_code) AS code,
          c.disabled_reason
   ${BUCKET_FROM} ORDER BY r.seq`);

// Closes out a run (see closeOutQ) and, the first time it closes anyone — or
// when `stamp` says the campaign was live when the operator ended it — records
// when and why. One transaction, so the history line can never name a Stop
// whose people are still on the ladder, or the reverse. Idempotent: a second
// Stop finds nothing to close and a stamp already there.
//
// `stamp` is how /stop says "end it" when nothing is left to close — the run
// had finished, or the Stop landed between the last send and 'done'. Unstamped,
// such a run is one a late failure webhook would requeue after a restart has
// forgotten the in-memory stopFlag: a "retrying" contact with no loop behind
// it. History words a stamp with nobody stopped as exactly that.
function closeOutRun(runId, { note = null, stamp = false, at = Date.now() } = {}) {
  if (runId == null) return { closed: 0, stamped: false };
  db.exec('BEGIN');
  try {
    const closed = Number(closeOutQ.run(runId).changes);
    const stamped = (closed > 0 || stamp) && stampStopQ.run(at, note, runId).changes > 0;
    db.exec('COMMIT');
    return { closed, stamped };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// { at, note } when the operator ended this run, else null.
function runStopped(runId) {
  if (runId == null) return null;
  const r = stoppedQ.get(runId);
  return r && r.stopped_at != null ? { at: r.stopped_at, note: r.stop_note } : null;
}

// Building a run twice for the same id replaces it: /upload-csv opens a fresh
// run for every upload, so this only ever fires if a caller reuses one.
const clearRun = db.prepare('DELETE FROM run_recipients WHERE run_id = ?');

// A run the loop has touched has a row with a wamid or an attempted_at stamp —
// buildRun's own 'disabled' rows carry neither. Staged-and-never-started is the
// one state a run can be discarded from without erasing history.
//
// A 'stopped' row counts too, and so does the run's own stopped_at. A run that
// was Started and then Stopped before its first send — Start at 23:30 parks on
// quiet hours, the operator stops it — has neither a wamid nor an attempted_at
// anywhere, and the next upload (stageRun) or a Reset deleted its queue, which
// erased it from History: a campaign the operator started and ended, gone.
const runWalkedQ   = db.prepare(`
  SELECT 1 AS hit FROM run_recipients
   WHERE run_id = ? AND (wamid IS NOT NULL OR attempted_at IS NOT NULL OR skipped_reason = 'stopped') LIMIT 1`);

// Called by stageRun before it opens the next run. Staging twice before Start —
// click "Reuse the server list", then decide to upload a corrected CSV instead
// — used to leave the first staging's rows behind as a run nothing points at:
// all pending, so strandedWork() counted every one and the Dashboard warned
// "N contacts from earlier campaigns were never reached" about people who were
// never part of a campaign at all, permanently.
//
// Only the QUEUE rows go; the campaign_runs row stays. Deliberately: without
// AUTOINCREMENT, deleting the newest run row hands its id to the next run, and
// a stale bookmark to the discarded one would silently render a different
// campaign — the exact failure runDetail's null-not-fallback rule exists to
// prevent. A run with no recipients is already invisible in History (listRuns
// filters `queued > 0` as "staged and never started is noise, not history"),
// and any test sends filed under it keep a run row to name.
const runWalked = runId => runId != null && (!!runWalkedQ.get(runId) || !!runStopped(runId));

function discardUnstartedRun(runId) {
  if (runId == null || runWalked(runId)) return false;
  clearRun.run(runId);
  return true;
}

// `disabledFor` is passed in rather than imported, because services/messages.js
// has no business knowing why a contact is off — services/campaign.js supplies
// the predicate from services/contacts.js. A disabled contact is recorded as a
// SKIPPED ROW, not omitted: "we did not message these 40 people, and here is
// why" is the report, and a row that was never written cannot say anything.
// parseCSV stamps 'Contact' on a row with no name, and a number is not a name: neither may reach a {{1}}.
const NAME_PLACEHOLDER = 'Contact';
const realName = (name, phone) => { const t = String(name ?? '').trim(); return t && t !== NAME_PLACEHOLDER && t !== phone ? t : null; };
// Queues built before this carry the placeholder or the number; an unsent row is cleared once, so it gets the fallback word.
db.prepare(`UPDATE run_recipients SET name = NULL
             WHERE wamid IS NULL AND (name = '${NAME_PLACEHOLDER}' OR name = phone)`).run();

function buildRun(runId, contacts, disabledFor = () => null) {
  db.exec('BEGIN');
  try {
    clearRun.run(runId);
    let seq = 0;
    for (const c of contacts) {
      insertRecipient.run(runId, c.dialStr, realName(c.name, c.dialStr), seq++,
        disabledFor(c.dialStr) ? 'disabled' : null);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return progressForRun(runId);
}

// `now` is a parameter rather than a Date.now() inside the query so a test can
// ask "what is pending at 9pm" without waiting until 9pm.
const nextPending = (runId, now = Date.now()) =>
  (runId == null ? null
    : nextUntriedQ.get(runId) || nextDueRetryQ.get(runId, now) || null);

const recordRecipientSent = (runId, phone, wamid) =>
  markSent.run(wamid, Date.now(), runId, phone);

const recordRecipientSkipped = (runId, phone, reason, errorCode = null) =>
  markSkipped.run(reason, errorCode, Date.now(), runId, phone);

// Rows still owed a send (untried, or on the ladder) whose contact is now switched off, closed together; error_code is kept.
const pendingPhonesQ = db.prepare(`SELECT phone FROM run_recipients
   WHERE run_id = ? AND wamid IS NULL AND (skipped_reason IS NULL OR skipped_reason = 'retry')`);
const markDisabledQ = db.prepare(`UPDATE run_recipients SET skipped_reason = 'disabled', attempted_at = ?, retry_after = NULL
   WHERE run_id = ? AND phone = ? AND wamid IS NULL AND (skipped_reason IS NULL OR skipped_reason = 'retry')`);
function skipDisabledPending(runId, isDisabled) {
  if (runId == null) return [];
  const phones = pendingPhonesQ.all(runId).map(r => r.phone).filter(isDisabled);
  if (phones.length) tx(() => { const at = Date.now(); for (const ph of phones) markDisabledQ.run(at, runId, ph); });
  return phones;
}

// Puts a contact back in the queue at a stated time instead of dropping them.
// errorCode three times: error_code, then the two LADDER_SET terms.
// True when the row was parked; false when a Stop had closed it or an earlier try was confirmed sent.
const recordRecipientRetry = (runId, phone, errorCode, retryAfter) =>
  markRetry.run(errorCode, Date.now(), retryAfter, errorCode, errorCode, runId, phone).changes > 0;

// An in-flight send that failed after Stop — see markStoppedTry.
const recordRecipientStopped = (runId, phone, errorCode) =>
  markStoppedTry.run(errorCode ?? null, Date.now(), runId, phone).changes > 0;

// Same, for a send Meta accepted and then failed hours later. True when the row
// was actually put back — false means the webhook was a redelivery, or was
// about an attempt this contact has already moved past.
const requeueFailedRecipient = (runId, phone, wamid, errorCode, retryAfter) =>
  (runId == null || !wamid ? false
    : requeueAfterDelivery.run(errorCode, Date.now(), retryAfter, errorCode, errorCode,
                               runId, phone, wamid).changes > 0);

// One queue row, or null. The caller needs the ladder columns to know which
// rung this contact is on, and `wamid` to know the webhook is not stale.
const recipientFor = (runId, phone) =>
  (runId == null ? null : recipientQ.get(runId, phone) || null);

// { at, count } for the rows waiting on backoff, or null when there are none.
function nextRetryForRun(runId) {
  if (runId == null) return null;
  const r = nextRetryAtQ.get(runId);
  return r && r.n ? { at: r.at, count: r.n } : null;
}

// ── When will this campaign be done? ───────────────────────────────────────────
// "756 of 756" over "In progress" for three days, with nothing saying until when,
// is what made a working ladder look broken. Once the first pass is over —
// nobody left who has never been tried — the rest of the run is the ladder, and
// the ladder is arithmetic: each waiting contact's deadline plus the rungs left
// on its own code's ladder, each pushed past the night where the writers would
// push it (lib/errors.js:lastTryIfRefused). The latest of those is when the last
// retry comes due if Meta keeps refusing.
//
// null before the first pass is done, deliberately: until everyone has had a
// first try the finish depends on pacing, the daily cap and quiet hours, and a
// number that moved every few seconds would be worse than none.
//
// "About", never "at the latest" — see lastTryIfRefused for why it is not a
// bound. Reaching people sooner is the common case; the estimate is the shape.
//
// Exactly idx_run_recipients_retry's predicate, so it reads only the rows
// parked on the ladder; it runs on every broadcast while a run is waiting, so
// test.js asserts its plan — exported as the string actually prepared.
const WAITING_ROWS_SQL = `
  SELECT retry_after, attempts, ladder_code, ladder_attempts, error_code FROM run_recipients
   WHERE run_id = ? AND skipped_reason = 'retry' AND wamid IS NULL`;
const waitingRowsQ = db.prepare(WAITING_ROWS_SQL);

function finishEstimate(runId) {
  if (runId == null || nextUntriedQ.get(runId)) return null;
  let at = null, count = 0;
  const counts = retryCounts();   // the ladders as Settings has them now
  for (const r of waitingRowsQ.all(runId)) {
    if (r.retry_after == null) continue;
    const last = lastTryIfRefused(r, deferIfQuiet, counts);
    if (at === null || last > at) at = last;
    count++;
  }
  return at === null ? null : { at, count };
}

// The name a run is known by, for a sentence about it.
const runLabelOf = id => (id == null ? null : runLabelQ.get(id)?.label ?? null);

// When a throttle on the sending number lifts, or null when none is in force.
// `now` is a parameter for the same reason nextPending's is.
const senderThrottleUntil = (runId, now = Date.now()) =>
  (runId == null ? null : (senderThrottleQ.get(runId, now).until ?? null));

function progressForRun(runId) {
  if (runId == null) {
    return { total: 0, sent: 0, skipped: 0, disabled: 0, retrying: 0, stopped: 0, pending: 0, attempted: 0 };
  }
  const r = progressQ.get(runId);
  const total = r.total || 0, sent = r.sent || 0, skipped = r.skipped || 0;
  const retrying = r.retrying || 0, stopped = r.stopped || 0;
  // `pending` therefore includes the rows waiting on backoff. That is the point:
  // the run is not finished while any of them are outstanding.
  //
  // `attempted` is the one figure here that only ever goes UP: a row leaves
  // "never tried" exactly once and can never return to it. `sent + skipped`
  // cannot say that — requeueAfterDelivery nulls the wamid, so a contact Meta
  // accepted and later refused moves back OUT of `sent`, and the "663 of 775"
  // an operator was watching counted down. Nothing had been un-sent; the queue
  // had simply stopped calling that attempt finished. Retries are inside it for
  // the same reason: we did message that person, and the ladder owing them
  // another go is what `pending` and `retrying` are for.
  //
  // A Stop must not move it either way. The people it closes out are inside
  // `skipped` now, and the ones nobody ever tried would have jumped the bar to
  // 100% the instant Stop was pressed — reading as "everyone was messaged" about
  // a campaign that was cut short. So they are taken back out. A stopped row
  // that WAS tried (a retry closed out, or the send in flight at the Stop) has
  // attempted_at, and stays counted, because it already was.
  return { total, sent, skipped, disabled: r.disabled || 0, retrying, stopped,
           pending: total - sent - skipped,
           attempted: sent + skipped + retrying - (r.stopped_untried || 0) };
}

const billableForRun  = runId => (runId == null ? 0 : billableQ.get(runId).n || 0);
const skippedForRun   = runId => (runId == null ? [] : skippedQ.all(runId));
const untriedPhonesQ  = db.prepare('SELECT phone FROM run_recipients WHERE run_id = ? AND wamid IS NULL AND skipped_reason IS NULL');
// People this run has yet to try who have US numbers, for the warning at Start.
const usUntriedCount  = runId => (runId == null ? 0 : untriedPhonesQ.all(runId).filter(r => isUsNumber(r.phone)).length);

// Every contact in the run with the bucket the funnel counted them in, plus the
// sentence explaining what happened. Composed here rather than in the browser
// for the same reason the skip report's is: the log, the API and the screen must
// not tell three versions of one story.
//
// `read` is folded into `delivered` by bucketOf, so `wasRead` carries the
// distinction the list still wants to show.
function recipientsForRun(runId) {
  if (runId == null) return [];
  return recipientsQ.all(runId).map(r => ({
    phone: r.phone, name: r.name, seq: r.seq, wamid: r.wamid,
    skipped_reason: r.skipped_reason, error_code: r.error_code,
    attempts: r.attempts, retry_after: r.retry_after, status: r.status,
    bucket:      bucketOf(r.raw_bucket, r.code),
    wasRead:     r.raw_bucket === 'read',
    code:        r.code,
    // Why this contact is in this bucket, in one sentence. Meta's own code is
    // shown beside it rather than instead of it — an operator who has to look a
    // bare number up in Meta's reference has not been told anything.
    // A waiting row's sentence counts the tries actually left (retryExplanation);
    // the static META_ERRORS text names a fixed "how many more" that is only
    // true at the first refusal.
    explanation: r.skipped_reason === 'retry' ? retryExplanation(r, retryCounts()) : explainFor(r.code, r.phone),
    // Where a waiting contact stands — "Try 2 of 4", and why. Computed here, from
    // the ladder the loop will actually walk (lib/errors.js), rather than in the
    // browser, which does not know the ladders and must not grow a copy of them.
    retry: r.skipped_reason === 'retry'
      ? { ...retryPosition(r, retryCounts()), reason: retryReason(r.ladder_code ?? r.error_code) } : null,
    disabledReason: r.disabled_reason,
    at: r.status_at || r.sent_at || r.attempted_at || null,
  }));
}

// ── People a finished campaign still owes a message to ─────────────────────────
// Only S.currentRunId has anything walking it. A campaign ends, the operator
// uploads a new CSV — which opens a new run and makes it current — and every row
// the old run had not resolved is stranded: parked on the retry ladder with no
// loop to pick it up, or never attempted because the run was stopped.
//
// handleDeliveryFailure already refuses to requeue those (it returns 'stale'),
// and that is the right call — reopening a run nothing points at promises an
// attempt that will never be made. But the operator was never TOLD. Production
// had one contact sitting on run 9 with attempts = 4 and a deadline 32 hours in
// the past, invisible on every screen, and the only honest thing to do with a
// person still owed a message is say so.
//
// Deliberately a COUNT and a run list, not a re-send: what to do about it is the
// operator's call — usually putting those numbers in the next CSV — and a button
// that silently reopened an old run is how a campaign messages people twice.
//
// TWO queries again, and for the same reason nextPending is two: one WHERE
// carrying `skipped_reason IS NULL OR skipped_reason = 'retry'` implies neither
// partial index's predicate, so SQLite would scan the whole table — every run
// ever, on a query that runs on every broadcast. Split, each arm scans only its
// own partial index, and those hold ONLY unresolved rows: at rest, one is the
// current run's remainder and the other is whatever is parked. Both are
// typically near-empty, which is what makes asking this often affordable.
//
// `IS NOT ?` rather than `<> ?`: currentRunId is null after a Reset, and
// `<> NULL` is NULL, which a WHERE treats as not-true — so every stranded row in
// the database would vanish from this answer at exactly the moment the operator
// has no campaign open and is most likely to be looking.
const strandedUntriedQ = db.prepare(`
  SELECT run_id, count(*) AS n FROM run_recipients
   WHERE run_id IS NOT ? AND wamid IS NULL AND skipped_reason IS NULL
   GROUP BY run_id`);

const strandedRetryQ = db.prepare(`
  SELECT run_id, count(*) AS n FROM run_recipients
   WHERE run_id IS NOT ? AND wamid IS NULL AND skipped_reason = 'retry'
   GROUP BY run_id`);

const runLabelQ = db.prepare('SELECT id, label, started_at FROM campaign_runs WHERE id = ?');

// For loadCampaign's sanity check on a restored id: node:sqlite enforces the
// run_id REFERENCES, so a campaign.json that outlived its database must not
// hand the loop a run nothing can insert against.
const runExists = id => !!runLabelQ.get(Number(id));

function strandedWork(currentRunId = S.currentRunId) {
  const id = currentRunId ?? null;
  const byRun = new Map();
  const add = (rows, key) => {
    for (const r of rows) {
      const e = byRun.get(r.run_id) || { contacts: 0, retrying: 0 };
      e.contacts += r.n || 0;
      if (key === 'retrying') e.retrying += r.n || 0;
      byRun.set(r.run_id, e);
    }
  };
  add(strandedUntriedQ.all(id), 'untried');
  add(strandedRetryQ.all(id),   'retrying');

  const all = [...byRun.entries()].sort((a, b) => b[0] - a[0]);
  // The headline counts EVERY stranded run; only the per-run breakdown is
  // capped, because the banner cannot list fifty of them. Summing the slice
  // instead would quietly under-report the moment there were more than twenty —
  // a number that leaves people out is the one thing this banner exists to stop.
  const contacts = all.reduce((n, [, e]) => n + e.contacts, 0);
  const runs = all.slice(0, 20).map(([runId, e]) => {
    const row = runLabelQ.get(runId);
    return { id: runId, label: row?.label ?? null, startedAt: row?.started_at ?? null, ...e };
  });

  return { contacts, runs };
}

// ── The last campaign ──────────────────────────────────────────────────────────
// Read from campaign_runs rather than from S.currentRunId, so it still answers
// "what did the last send do" after a Reset has dropped the current run — which
// is precisely when an operator asks. Everything in it is derived; there is no
// stored summary that can disagree with the rows.
const lastRunQ = db.prepare(
  'SELECT id, started_at, label, template_lang, stopped_at, stop_note FROM campaign_runs ORDER BY id DESC LIMIT 1');

// `already` lets the caller hand in the aggregates it has just computed. Almost
// every call comes from buildState(), which runs on every broadcast — once per
// message sent — and had already asked progressForRun, countsForRun,
// funnelForRun and nextRetryForRun about the CURRENT run a few lines earlier.
// The last run is the current run except in the moments right after a Reset, so
// that was four aggregate queries, one of them a three-table join, re-answering
// a question whose answer was already in a local variable.
//
// Passed in rather than memoised on purpose: a cache here would need invalidating
// on every webhook, and the whole point of deriving these numbers is that there
// is nothing to keep in step. This is the caller saying "I asked a moment ago",
// which is true within one synchronous snapshot and is not a claim about later.
function lastRunSummary(already = null) {
  const r = lastRunQ.get();
  if (!r) return null;
  const same     = already && already.runId === r.id;
  const progress = same ? already.progress : progressForRun(r.id);
  return {
    id: r.id, label: r.label, startedAt: r.started_at, language: r.template_lang,
    progress,
    counts:    same ? already.counts    : countsForRun(r.id),
    funnel:    same ? already.funnel    : funnelForRun(r.id),
    nextRetry: same ? already.nextRetry : nextRetryForRun(r.id),
    finish:    same && 'finish' in already ? already.finish : finishEstimate(r.id),
    stoppedAt: r.stopped_at ?? null, stopNote: r.stop_note ?? null,
    // "Unfinished" is a property of the queue, not of S.phase: a run with rows
    // still pending is unfinished even if the process died and forgot it.
    unfinished: progress.pending > 0,
  };
}

// ── History ────────────────────────────────────────────────────────────────────
// Everything below is derived. campaign_runs deliberately gains no ended_at and
// no status column: ended-at is the last attempt on the queue, and status is a
// property of what is left in it. A stored ended_at would need writing on the
// normal finish, on Stop, on the ladder exhausting and after a crash-and-resume
// — four places to forget, and a forgotten one shows a campaign that never
// ended. Exactly the rule the counters already follow.
const runsQ = db.prepare(`
  SELECT r.id, r.started_at, r.label, r.template_lang, r.template_body, r.header_asset,
         r.stopped_at, r.stop_note,
         (SELECT max(attempted_at) FROM run_recipients rr WHERE rr.run_id = r.id) AS ended_at,
         (SELECT count(*)          FROM run_recipients rr WHERE rr.run_id = r.id) AS queued
    FROM campaign_runs r
   ORDER BY r.id DESC
   LIMIT ?
`);

const runRowQ = db.prepare(`
  SELECT r.id, r.started_at, r.label, r.template_lang, r.template_body, r.header_asset,
         r.stopped_at, r.stop_note,
         (SELECT max(attempted_at) FROM run_recipients rr WHERE rr.run_id = r.id) AS ended_at
    FROM campaign_runs r
   WHERE r.id = ?
`);

// Three words an operator can act on, none of them stored.
//
// A stopped run reads 'completed': Stop closes its queue out, so nothing is
// pending, and the owner asked for exactly that — the history line under it
// (campaign_runs.stopped_at) is what says it was the operator who ended it,
// and how many people that left un-messaged. That column is the upgrade this
// comment used to name for the day the distinction drove a decision; it does
// now (a stopped run never resumes, never reopens, refuses a second Start), and
// status itself stays derived. 'incomplete' is left for what it always meant:
// pending rows on a run nothing walks — a superseded run, or one from before
// Stop closed queues out.
function statusForRun(runId, pending) {
  const isCurrent = runId === S.currentRunId;
  if (isCurrent && campaignActive()) return 'in-progress';
  return pending > 0 ? 'incomplete' : 'completed';
}

// ponytail: LIMIT 100, no cursor. One campaign per CSV upload means a hundred
// rows is a year of history for one business. If it ever needs paging, the
// cursor is (started_at, id) and never started_at alone — timestamps tie.
//
// ponytail: also N+1 — progressForRun, countsForRun and funnelForRun below
// each run once PER RETURNED RUN, so a hundred runs is ~300 queries where one
// would do. Fine at the hundreds-of-recipients-per-run scale this app ships
// at (measured cost only shows up in the hundred-thousand range); the upgrade
// path is the same rule funnelForRun already applies to a single run's
// BUCKET_CASE, just grouped by run_id (and bucket, code) so it answers every
// run in this list in one pass instead of one query per run per aggregate.
function listRuns({ limit = 100 } = {}) {
  return runsQ.all(Math.min(Math.max(Number(limit) || 100, 1), 500))
    // A run staged and never started has no recipients. It is noise, not history.
    .filter(r => r.queued > 0)
    .map(r => {
      const progress = progressForRun(r.id);
      return {
        id: r.id, label: r.label, startedAt: r.started_at, endedAt: r.ended_at,
        stoppedAt: r.stopped_at ?? null, stopNote: r.stop_note ?? null,
        status: statusForRun(r.id, progress.pending),
        // The list line and the campaign it opens must not report different
        // numbers for one run, so both read the funnel.
        counts: countsForRun(r.id), progress, funnel: funnelForRun(r.id),
      };
    });
}

// Which file each person on this run was actually sent, from the message rows —
// a GROUP BY over what went out, not the run's own header_asset, which is what
// it intended. Counted per PERSON (a contact the ladder reached on a second try
// has two rows and is one person), only over sends Meta did not refuse, and
// only over the run's own contacts: a test send is stamped with the current run
// but is not someone on the list. A tombstoned file still names itself — the
// bytes are gone, the record of what was sent is not.
const runFilesQ = db.prepare(`
  SELECT m.asset_id AS id, a.filename, a.deleted_at, count(DISTINCT m.wa_id) AS people
    FROM messages m
    JOIN run_recipients r ON r.run_id = m.run_id AND r.phone = m.wa_id
    LEFT JOIN media_assets a ON a.id = m.asset_id
   WHERE m.run_id = ? AND m.dir = 'out' AND m.type = 'template'
     AND m.asset_id IS NOT NULL AND m.status IS NOT 'failed'
   GROUP BY m.asset_id
   ORDER BY people DESC`);
const assetNameQ = db.prepare('SELECT filename, deleted_at FROM media_assets WHERE id = ?');

const filesForRun = runId => (runId == null ? []
  : runFilesQ.all(runId).map(f => ({ id: f.id, filename: f.filename, deleted: f.deleted_at != null, people: f.people })));

function runDetail(runId) {
  const id = Number(runId);
  // Null, never a quiet fall back to the current run. A stale bookmark that
  // renders a different campaign reads as an answer, and the operator would act
  // on it — which is strictly worse than a 404.
  if (!Number.isInteger(id) || id <= 0) return null;
  const r = runRowQ.get(id);
  if (!r) return null;

  const progress = progressForRun(id);
  return {
    id: r.id, label: r.label,
    startedAt: r.started_at, endedAt: r.ended_at,
    stoppedAt: r.stopped_at ?? null, stopNote: r.stop_note ?? null,
    status: statusForRun(id, progress.pending),
    language: r.template_lang, body: r.template_body, headerAsset: r.header_asset,
    headerAssetName: r.header_asset != null ? (assetNameQ.get(r.header_asset)?.filename ?? null) : null,
    files: filesForRun(id),
    counts: countsForRun(id), progress, funnel: funnelForRun(id),
    billable: billableForRun(id), nextRetry: nextRetryForRun(id), finish: finishEstimate(id),
    recipients: recipientsForRun(id),
    // The explanation is attached here rather than in the view, because
    // lib/errors.js is the one table that turns a Meta code into "what happened
    // — what to do" and it lives on this side. A second copy in the browser
    // would be a second thing to update when Meta adds a code.
    skips: skippedForRun(id).map(s => ({ ...s, explanation: explainFor(s.error_code, s.phone) })),
  };
}

module.exports = {
  applyStatus, STATUS_RANK, countsForRun, listRuns, runDetail,
  recordEnvelope, markEnvelopeProcessed, unprocessedWebhookCount,
  startRun, restampRun, runTemplate, runParams, setRunParams, filesForRun, recordOutbound, heldTagged,
  callbackTag, claimHeldFor, tx, recordCampaignSend,
  buildRun, nextPending, recordRecipientSent, recordRecipientSkipped, skipDisabledPending,
  recordRecipientRetry, recordRecipientStopped, requeueFailedRecipient, recipientFor, runExists,
  discardUnstartedRun, runWalked, closeOutRun, runStopped,
  nextRetryForRun, finishEstimate, runLabelOf, lastRunSummary, sentSince, slotFreesAt, SLOT_FREES_SQL, sendingDays, strandedWork,
  progressForRun, funnelForRun, bucketOf, skippedForRun, usUntriedCount, recipientsForRun, billableForRun,
  waIdForWamid, UNPROCESSED_COUNT_SQL, SENT_SINCE_SQL, testSendsSince,
  senderThrottleUntil, SENDER_THROTTLE_SQL, NEXT_UNTRIED_SQL, NEXT_DUE_RETRY_SQL, WAITING_ROWS_SQL,
};
