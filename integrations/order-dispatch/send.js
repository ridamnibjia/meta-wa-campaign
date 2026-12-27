'use strict';
// One dispatch message: one PDF made, sent to the customer's first number, filed in their chat, and followed until it is delivered. No key puts two messages on a phone.
const { CFG } = require('../../src/config');
const { db } = require('../../src/lib/db');
const { normalizePhone } = require('../../src/lib/phone');
const { deferIfQuiet, istDayKey } = require('../../src/lib/schedule');
const { skipDisposition, haltsCampaign, requestNeverSent } = require('../../src/lib/errors');
const { validateTemplate, renderBody, templateVars } = require('../../src/services/templates');
const { langOf } = require('../../src/services/templateEvents');
const { uploadMedia } = require('../../src/services/media');
const { graphSend } = require('../../src/services/graph');
const { recordOutbound, applyStatus } = require('../../src/services/messages');
const { deliveryFailed } = require('../../src/services/delivery');
const { isDisabled, reasonFor } = require('../../src/services/contacts');
const { log, sleep } = require('../../src/state');
const { joinPdf } = require('./pdf');
const { messagesFor, fileName } = require('./message');
const { LANGUAGE } = require('./templates');

db.exec(`
CREATE TABLE IF NOT EXISTS order_dispatch (
  key        TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('making','asked','sent','failed')),   -- asked: Meta has not answered and may have the message (README.md)
  facts      TEXT NOT NULL,                -- JSON: what the other app said of the dispatch
  numbers    TEXT NOT NULL,                -- JSON: the customer's numbers, in the order they are tried
  tried      TEXT NOT NULL DEFAULT '[]',   -- JSON [{run, to, code, error}]: the numbers it did not go to, and why
  message    TEXT,                         -- JSON {template, parameters, body, mediaId, filename, proof, left}: the same for every number
  to_phone   TEXT,                         -- the number it is with
  wamid      TEXT,                         -- Meta's id of it
  runs       INTEGER NOT NULL DEFAULT 0,   -- times the other app had it sent
  asks       INTEGER NOT NULL DEFAULT 0,   -- times Meta was asked to send it: each carries a tag of its own
  since      INTEGER,                      -- the last webhook before Meta was asked: its reports of the message come after
  error      TEXT,
  again      INTEGER NOT NULL DEFAULT 0,   -- failed, but the same message may go later
  created_at INTEGER NOT NULL,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_dispatch_at ON order_dispatch(at);
CREATE INDEX IF NOT EXISTS idx_order_dispatch_wamid ON order_dispatch(wamid);`);

const COLUMNS = ['key', 'state', 'facts', 'numbers', 'tried', 'message', 'to_phone', 'wamid', 'runs', 'asks', 'since', 'error', 'again', 'created_at', 'at'];
const LISTS = new Set(['facts', 'numbers', 'tried', 'message']);
const readQ    = db.prepare('SELECT * FROM order_dispatch WHERE key = ?');
const saveQ    = db.prepare(`INSERT OR REPLACE INTO order_dispatch (${COLUMNS}) VALUES (${COLUMNS.map(c => `:${c}`)})`);
const statusQ  = db.prepare('SELECT status, error_code AS code, error_title AS title, at, status_at, delivered_at FROM messages WHERE wamid = ?');
const lastQ    = db.prepare('SELECT COALESCE(max(id), 0) AS id FROM webhook_events');
const reportsQ = db.prepare('SELECT body FROM webhook_events WHERE id > ? AND instr(body, ?) > 0 ORDER BY id');
const refusedQ = db.prepare(`
  SELECT o.key FROM order_dispatch o JOIN messages m ON m.wamid = o.wamid
   WHERE o.at > ? AND o.state = 'sent' AND m.status = 'failed' ORDER BY o.at`);
const askedQ   = db.prepare("SELECT key FROM order_dispatch WHERE at > ? AND state = 'asked' ORDER BY at");
const wroteQ   = db.prepare('SELECT last_inbound_at AS at FROM threads WHERE wa_id = ? AND last_inbound_at > 0');

const LOST_MS = 10 * 60 * 1000;            // longer than any call to Meta, and than its report of a message it took
const KEPT_MS = 29 * 24 * 60 * 60 * 1000;  // Meta keeps an uploaded file for 30 days: until then a refusal goes to the next number
// How long WhatsApp's first word of a message is waited for, and for all the numbers of one request together; an object so test.js can shorten it.
// up: when this server started. Meta brings a report it could not deliver while the server was down only after it is up again.
const WAIT = { firstWordMs: 8000, allMs: 13_000, stepMs: 200, up: Date.now() };

// Refusals that are about the number, so another number of the customer may do; every other fault would meet the next number too.
const ABOUT_THE_NUMBER = new Set([130403, 131026, 131021, 131049, 131050, 131062, 131065, 131066, 130472, 130497]);
const FILE_FAULTS = new Set([131052, 131053]);   // in a campaign the one file fails every send; here it is this message's own
const UNREACHED = -1;

const busy = new Set();   // the keys somebody is at work on: this app is one process

const load = key => {
  const row = readQ.get(key);
  if (row) for (const c of LISTS) row[c] = JSON.parse(row[c] ?? 'null');
  return row;
};
function save(row, change = {}) {
  Object.assign(row, change, { at: Date.now() });
  saveQ.run(Object.fromEntries(COLUMNS.map(c => [c, (LISTS.has(c) ? JSON.stringify(row[c] ?? null) : row[c]) ?? null])));
}
const tagOf = row => `order-dispatch:${row.key}:${row.asks}`;
// A message whose answer was lost and of which Meta has said nothing in ten minutes, this server up all that time: Meta never had it.
const unanswered = row => Date.now() - Math.max(row.at, WAIT.up) >= LOST_MS;

// ── Words ────────────────────────────────────────────────────────────────────────────────────────────────────────
// The other app reads these (README.md, The words): a number is named by its last four digits, and Meta's error is given as Meta wrote it,
// with no guess at the cause: Meta has one error, 131026, for several.
const masked = to => `xxxxxx${to.slice(-4)}`;
const listOf = all => (all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0]);

// Meta's own words: the title, and the details when they say more. A quote inside them becomes ', as they are given in quotes.
function exact(title, details) {
  const [a, b] = [title, details].map(s => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/^\(#\d+\)\s*/, '').replace(/\.+$/, ''));
  return (a && b && a.toLowerCase() !== b.toLowerCase() ? `${a}: ${b}` : a || b || 'no reason given').slice(0, 300).replace(/"/g, "'");
}
// An error of Meta's, as an answer or a report brings it. Its codes begin at 0 (a key that has run out), so an error without one has null.
function refusalOf({ code, error_subcode: subcode, title, message, error_data: more }) {
  const n = Number(code ?? NaN);
  return { code: Number.isNaN(n) ? null : n, subcode, error: exact(title ?? message, more?.details) };
}
const metaSays = ({ code, error }) => `Meta error ${code}, "${error}"`;
const said = t => (t.code > 0 ? metaSays(t) : t.error);   // why a number was passed over: 0 is a reason of this app's own

// The numbers it did not go to and why, those with the same reason together. One that has written to us says when it last did, as it was on
// WhatsApp that day, and stands alone.
function passedOver(row) {
  const last = new Map(), by = new Map();
  for (const t of row.tried) if (row.numbers.includes(t.to) && !(row.state === 'sent' && t.to === row.to_phone)) last.set(t.to, t);
  for (const t of last.values()) {
    const wrote = t.code > 0 && wroteQ.get(t.to)?.at, group = wrote ? t.to : said(t);
    const why = `${said(t)}.${wrote ? ` It wrote to us on ${istDayKey(wrote)}.` : ''}`;
    by.set(group, { why, who: [...(by.get(group)?.who || []), masked(t.to)] });
  }
  return [...by.values()].map(({ why, who }) => `${listOf(who)}: ${why}`).join(' ');
}
function leftOut({ proof, left, shut }) {
  if (!left) return '';
  if (shut) return 'The invoice PDF needs a password or is damaged, so the proof could not be added to it.';
  if (left < proof) return `${left} of the ${proof} proof files could not be opened and ${left > 1 ? 'were' : 'was'} left out.`;
  return 'The proof could not be opened, so it went with the invoice only.';
}

// ── The answer ───────────────────────────────────────────────────────────────────────────────────────────────────
const waiting = words => ({ state: 'waiting', words });
const BEING_SENT = 'This message is being sent at this moment.';
// The numbers this run has not been refused at: the one the message is with is among them. The first is the one to try next.
const left = row => row.numbers.filter(n => !row.tried.some(t => t.run === row.runs && t.to === n));
const next = row => left(row)[0];
const another = row => left(row).some(n => n !== row.to_phone);

const iso = ms => (ms ? new Date(ms).toISOString() : null);

// How a message stands, as the other app reads it (README.md).
function standing(row) {
  if (row.state === 'sent') {
    const m = statusQ.get(row.wamid) || {}, read = m.status === 'read', delivered = read || m.status === 'delivered';
    if (m.status === 'failed') return waiting(another(row) ? 'WhatsApp refused it after all. The next number is tried within a minute, or in the morning.' : BEING_SENT);
    return {
      state: 'sent', to: row.to_phone, delivered, words: [passedOver(row), leftOut(row.message)].filter(Boolean).join(' '),
      // status_at is the time of the last word only, so it is the reading once there is one; delivered_at stays as it was.
      status: delivered ? m.status : 'sent', sentAt: iso(m.at ?? row.at), deliveredAt: iso(m.delivered_at), readAt: read ? iso(m.status_at) : null,
    };
  }
  if (row.state === 'failed') return { state: 'failed', again: !!row.again, numbers: !next(row), words: [row.error, passedOver(row)].filter(Boolean).join(' ') };
  return waiting(row.state === 'asked' ? 'WhatsApp gave no answer yet. The message may have gone, so that is checked before it is sent again.' : BEING_SENT);
}
function fail(row, error, again) {
  save(row, { state: 'failed', error, again: again ? 1 : 0 });
  const r = standing(row);
  log('warn', `order dispatch ${row.key}: not sent. ${r.words}`);
  return r;
}

// ── Before Meta is asked ─────────────────────────────────────────────────────────────────────────────────────────
// The customer's numbers in the order to try: one WhatsApp refused before comes last, as it may have WhatsApp by now. An opt-out is not passed over: it stops campaigns, and this is the customer's own order.
function address(row, phones) {
  const first = [], last = [], never = [];
  for (const given of phones) {
    const dial = normalizePhone(given), to = dial || String(given).replace(/\D/g, '');
    if ([...first, ...last, ...never].includes(to)) continue;
    const off = dial && isDisabled(dial) ? reasonFor(dial) : null;
    const why = !dial ? 'not a phone number that WhatsApp can use' : off === 'manual' ? 'switched off by hand in the WhatsApp app, under Contacts' : null;
    if (why) { never.push(to); row.tried.push({ run: row.runs, to, code: 0, error: why }); }
    else if (off === 'failed_hard' || row.tried.some(t => t.to === to && ABOUT_THE_NUMBER.has(t.code))) last.push(to);
    else first.push(to);
  }
  row.numbers = [...first, ...last, ...never];
}

// Why a message cannot go with this template as Meta has it, or null.
function unfit({ template, params }, t) {
  if (!t) return { again: false, error: `There is no template "${template}" at WhatsApp.` };
  if (t.status === 'PENDING' || t.status === 'IN_APPEAL') return { again: true, error: `WhatsApp has not approved the template "${template}" yet.` };
  if (t.status === 'PAUSED') return { again: true, error: `WhatsApp has paused the template "${template}" for a while.` };
  if (t.status !== 'APPROVED') return { again: false, error: `The template "${template}" is ${t.status} at WhatsApp, so it cannot be sent.` };
  if (t.headerFormat !== 'DOCUMENT') return { again: false, error: `The template "${template}" has no document header, so it cannot carry the PDF.` };
  const needs = templateVars(t.bodyText || '').length;
  return needs === params.length ? null : { again: false, error: `The template "${template}" needs ${needs} variables and has ${params.length}.` };
}

// The first of the messages whose template Meta has approved, with its text; or why none can go, as said of the last one, which every message can fall back on.
// Every message meets a fault of the account here first: it is told as at any other call to Meta, and may go once it is put right.
async function approved(messages) {
  const looked = await Promise.all(messages.map(m => validateTemplate(m.template).catch(e => ({ error: e.message, noAnswer: e.noAnswer }))));
  let no;
  for (const [i, m] of messages.entries()) {
    const { error, refusal, noAnswer, templates = [] } = looked[i], t = templates.find(x => x.name === m.template && langOf(x.language) === LANGUAGE);
    if (noAnswer) log('warn', `order dispatch: no answer from Meta about the template "${m.template}": ${error}`);
    if (refusal || noAnswer) no = { ...faultOf(refusal ? refusalOf(refusal) : { code: UNREACHED }), again: true };
    else no = error ? { again: true, error: `The templates could not be read from Meta: ${exact(error)}.` } : unfit(m, t);
    if (no) continue;
    const parameters = m.params.map(text => ({ type: 'text', text }));
    return { template: m.template, parameters, body: renderBody(t.bodyText, parameters) };
  }
  return { no };
}

// Makes what every number is sent: the PDF at Meta and the words. Returns why not, or null.
async function make(row, invoice, proof) {
  let made;
  try { made = await joinPdf(invoice, proof); } catch (e) { return { again: false, error: e.message }; }
  const { no, ...message } = await approved(messagesFor(row.facts, made.added));
  if (no) return no;
  const filename = fileName(row.facts, made.added);
  const up = await uploadMedia(made.pdf, 'application/pdf', filename);
  if (!up.ok) return faultOf(up.code === UNREACHED ? { code: UNREACHED } : refusalOf(up.refusal ?? { message: up.error }));
  save(row, { message: { ...message, body: `[document] ${filename}\n\n${message.body}`, mediaId: up.mediaId, filename, proof: proof.length, left: proof.length - made.added, shut: made.shut } });
  return null;
}

// ── Meta ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// A refusal that is not about the number, in words, and whether the same message may go later.
function faultOf({ code, error, subcode }) {
  if (code === UNREACHED) return { again: true, error: 'Meta could not be reached from the WhatsApp server.' };
  if (code === null) return { again: true, error: `WhatsApp did not take the message: ${error}.` };
  const meta = `${metaSays({ code, error })}.`;
  if (haltsCampaign(code, subcode) && !FILE_FAULTS.has(code)) return { again: true, error: `The WhatsApp account cannot send now. ${meta}` };
  return skipDisposition(code) === 'fix' ? { again: false, error: `WhatsApp refused the message. ${meta}` } : { again: true, error: `WhatsApp did not take the message. ${meta}` };
}

// What Meta has reported of the message since it was asked to send it: the tag it was sent with is in every report.
function reportsOf(row) {
  const tag = tagOf(row), found = [];
  for (const { body } of reportsQ.all(row.since ?? 0, tag)) {
    let envelope;
    try { envelope = JSON.parse(body); } catch { continue; }
    for (const e of envelope?.entry || []) for (const c of e.changes || [])
      found.push(...(c.value?.statuses || []).filter(s => s?.id && s.biz_opaque_callback_data === tag));
  }
  return found;
}

// What WhatsApp said when it refused a message it had taken; null while it has not.
function refusedSince(row) {
  const m = statusQ.get(row.wamid);
  if (m?.status !== 'failed') return null;
  return refusalOf({ code: m.code, title: m.title, ...reportsOf(row).filter(s => s.status === 'failed').at(-1)?.errors?.[0] });
}

// Meta has the message. Whatever fails here it counts as sent: a second message to the customer would be worse than a chat that misses one.
function took(row, wamid, at = Date.now()) {
  try {
    save(row, { state: 'sent', wamid });
    deliveryFailed(recordOutbound({ wamid, waId: row.to_phone, name: row.facts.customer || null, type: 'template', body: row.message.body, at }));
  } catch (e) {
    log('error', `order dispatch ${row.key}: sent as ${wamid}, but it could not be filed in the chat: ${e.message}`);
  }
}

// Asks Meta to send it to one number. Returns what Meta refused it with, or null: Meta has it, or may have it.
async function ask(row, to, until) {
  save(row, { state: 'asked', to_phone: to, wamid: null, asks: row.asks + 1, since: lastQ.get().id });
  const { template, parameters, mediaId, filename } = row.message;
  let data;
  try {
    ({ data } = await graphSend('POST', `${CFG.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp', to, type: 'template', biz_opaque_callback_data: tagOf(row),
      template: { name: template, language: { code: LANGUAGE }, components: [
        { type: 'header', parameters: [{ type: 'document', document: { id: mediaId, filename } }] },
        { type: 'body', parameters },
      ] },
    }));
  } catch (e) {
    if (requestNeverSent(e)) return { code: UNREACHED };
    data = null;                           // a timeout, a reset or an unreadable answer
  }
  if (data?.error) return refusalOf(data.error);
  const wamid = data?.messages?.[0]?.id;
  if (!wamid) return null;
  took(row, wamid);
  const end = Math.min(Date.now() + WAIT.firstWordMs, until);
  while (statusQ.get(wamid)?.status === 'accepted' && Date.now() < end) await sleep(WAIT.stepMs);
  return refusedSince(row);
}

// The number to ask next. With none, and after a fault that is not about the number, the message has failed: null. refused: what WhatsApp
// said of the number it is with.
function goOn(row, refused) {
  if (refused && !ABOUT_THE_NUMBER.has(refused.code)) { const { error, again } = faultOf(refused); fail(row, error, again); return null; }
  if (refused) row.tried.push({ run: row.runs, to: row.to_phone, code: refused.code, error: refused.error });
  const to = next(row);
  if (!to) fail(row, null, false);
  return to;
}

// The message to each of the customer's numbers in turn, until Meta has it. refused: what WhatsApp said later of the number it is with.
// was: how the row stood, when the look every minute walks it: Meta could not be reached, so it is put back as it was, for the next look.
async function walk(row, until, refused = null, was = null) {
  for (;;) {
    if (refused?.code === UNREACHED && was) {
      save(row, was);
      log('warn', `order dispatch ${row.key}: Meta could not be reached, so the next look tries again`);
      return standing(row);
    }
    const to = goOn(row, refused);
    if (!to) return standing(row);
    refused = await ask(row, to, until);
    if (!refused) return standing(row);
  }
}

// What Meta has reported since, where nothing has to be sent for it. A message whose answer was lost: Meta has it. One WhatsApp refused after
// it had taken it, when the customer has no other number: it has failed.
function settle(row) {
  if (busy.has(row.key)) return row;
  const found = row.state === 'asked' ? reportsOf(row) : [];
  if (found.length) {
    log('info', `order dispatch ${row.key}: the send that got no answer had gone out, so it is not sent again`);
    took(row, found[0].id, row.at);         // the time Meta was asked: filed as of now, it would read as sent after it was delivered
    for (const s of found) deliveryFailed(applyStatus(s));
  }
  const refused = row.state === 'sent' && !another(row) ? refusedSince(row) : null;
  if (refused) goOn(row, refused);
  return row;
}

// ── For index.js ─────────────────────────────────────────────────────────────────────────────────────────────────
// Sends the message of a key, or answers how it stands when Meta has it already.
async function send({ key, phones, facts, invoice, proof }) {
  if (busy.has(key)) return waiting(BEING_SENT);
  const old = load(key), had = old?.state;
  if (old) {
    settle(old);
    // With Meta, perhaps with Meta, or refused there since: that is the answer. One that was known to have failed goes again.
    if (old.state === 'sent' || (old.state === 'asked' && !unanswered(old)) || (old.state === 'failed' && had !== 'failed')) return standing(old);
  }
  busy.add(key);
  const until = Date.now() + WAIT.allMs;
  const row = { key, tried: [], runs: 0, asks: 0, created_at: Date.now(), ...old, state: 'making', facts, message: null, to_phone: null, wamid: null, since: null, error: null, again: 0 };
  try {
    row.runs++;
    address(row, phones);
    save(row);
    if (!next(row)) return fail(row, phones.length ? null : 'There is no phone number to send it to.', false);
    const no = await make(row, invoice, proof);
    return no ? fail(row, no.error, no.again) : await walk(row, until);
  } catch (e) {
    log('error', `order dispatch ${key} stopped on an error: ${e.message}`);
    // With Meta, or perhaps with Meta: it stays so, and is not sent again for an error of ours.
    return row.state === 'asked' || row.state === 'sent' ? waiting(`The WhatsApp server had an error: ${e.message}`) : fail(row, `The WhatsApp server had an error: ${e.message}`, true);
  } finally {
    busy.delete(key);
  }
}

// {key: how it stands}, for the keys that are known here.
const status = keys => Object.fromEntries(keys.map(load).filter(Boolean).map(row => [row.key, standing(settle(row))]));

// Run every minute (index.js), for what nobody asks about: a message WhatsApp refused after it had taken it goes to the customer's
// next number, or has failed when there is none, and one whose answer was lost is settled by Meta's report, or sent again when ten
// minutes bring none. At night nothing is sent: that waits for the morning.
async function moveOn(now = Date.now()) {
  const night = deferIfQuiet(now) > now;
  for (const { key } of [...askedQ.all(now - KEPT_MS), ...refusedQ.all(now - KEPT_MS)]) {
    if (busy.has(key)) continue;
    try {
      // Looked at again: another look may have passed it on since this list was read.
      const row = settle(load(key)), refused = row.state === 'sent' ? refusedSince(row) : null;
      if (night || (!refused && !(row.state === 'asked' && unanswered(row)))) continue;
      busy.add(key);
      await walk(row, Infinity, refused, { ...row, tried: [...row.tried] });
    } catch (e) {
      log('error', `order dispatch ${key} stopped on an error: ${e.message}`);
    } finally {
      busy.delete(key);
    }
  }
}

module.exports = { send, status, moveOn, WAIT, KEPT_MS, load, settle, standing, said };
