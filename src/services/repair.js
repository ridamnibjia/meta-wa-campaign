'use strict';
// One-time repair of rows the old code filed under normalizePhone(from) — Meta's 6591234567 as 916591234567, a stranger (B1).
const { OPT_OUT_LABEL } = require('../config');
const { db } = require('../lib/db');
const { log } = require('../state');
const { normalize, canonicalPhone, isBsuid, displayId, isUsNumber } = require('../lib/phone');

// The old code's guess, whatever DEFAULT_COUNTRY_CODE says today: it always assumed India.
const oldGuess = x => normalize(x, '91')?.d ?? null;
const { REAPPLY_SUPPRESSION_SQL } = require('./contacts');

const REPAIR_NAME = 'b1-identity-rekey';

// A placeholder is not a name: either key of the pair, or the CSV's 'Contact'.
const realName = (n, ...keys) => (n && n !== 'Contact' && !keys.includes(n) ? n : null);
const replies = n => `${n} inbox ${n === 1 ? 'reply' : 'replies'}`;

// Runs once per database (the `repairs` marker), in one transaction; every edit is backed by the row's own envelope.
function repairMiskeyedIdentities({ handle = db, forwardTo = '', now = Date.now() } = {}) {
  const q = sql => handle.prepare(sql);
  if (q('SELECT 1 AS hit FROM repairs WHERE name = ?').get(REPAIR_NAME)) return { skipped: true };

  // Evidence: an inbound row whose envelope names a sender other than its key, AND whose key is that sender re-guessed.
  const candidates = q(`
    SELECT wamid, wa_id, at, f, label FROM (
      SELECT wamid, wa_id, at,
             CASE WHEN json_valid(raw) THEN json_extract(raw, '$.from') END AS f,
             CASE WHEN json_valid(raw) THEN coalesce(json_extract(raw, '$.button.text'),
                                                    json_extract(raw, '$.interactive.button_reply.title')) END AS label
        FROM messages WHERE dir = 'in' AND raw IS NOT NULL)
     WHERE f IS NOT NULL AND f <> wa_id`).all();
  const pairs = new Map();
  for (const c of candidates) {
    const right = canonicalPhone(c.f);
    if (!right || right === c.wa_id || oldGuess(c.f) !== c.wa_id) continue;
    const key = `${c.wa_id}>${right}`;
    if (!pairs.has(key)) pairs.set(key, { wrong: c.wa_id, right, rows: [] });
    pairs.get(key).rows.push({ wamid: c.wamid, at: c.at,
      tap: String(c.label ?? '').trim().toLowerCase() === OPT_OUT_LABEL.toLowerCase() });
  }

  const move        = q('UPDATE messages SET wa_id = ? WHERE wamid = ?');
  const threadQ     = q('SELECT * FROM threads WHERE wa_id = ?');
  const lastInQ     = q("SELECT max(at) AS at FROM messages WHERE wa_id = ? AND dir = 'in'");
  // services/messages.js:restampThread's rule: a refused send is not part of the conversation.
  const lastSeenQ   = q("SELECT max(at) AS at FROM messages WHERE wa_id = ? AND NOT (dir = 'out' AND status IS 'failed')");
  const anyRowQ     = q('SELECT 1 AS hit FROM messages WHERE wa_id = ? LIMIT 1');
  const putThread   = q(`INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(wa_id) DO UPDATE SET name = excluded.name, unread = excluded.unread,
      last_inbound_at = excluded.last_inbound_at, last_at = excluded.last_at`);
  const dropThread  = q('DELETE FROM threads WHERE wa_id = ?');
  const dropEcho    = q('DELETE FROM forwards WHERE wamid = ? AND sent_at IS NULL AND gave_up_at IS NULL');
  // Replies Meta refused reached nobody, so only the delivered-or-pending ones went to the stranger.
  const misdirected = q("SELECT count(*) AS n FROM messages WHERE wa_id = ? AND dir = 'out' AND run_id IS NULL AND type <> 'template' AND status IS NOT 'failed'");
  const supQ        = q('SELECT reason, at FROM suppressed WHERE phone = ?');
  const supOptOut   = q(`INSERT INTO suppressed (phone, reason, at) VALUES (?, 'opt_out', ?)
    ON CONFLICT(phone) DO UPDATE SET reason = 'opt_out',
      at = CASE WHEN suppressed.reason = 'opt_out' THEN min(suppressed.at, excluded.at) ELSE excluded.at END`);
  const contactOff  = q(`INSERT INTO contacts (phone, name, first_seen, enabled, disabled_reason, disabled_at)
    VALUES (?, ?, ?, 0, 'opt_out', ?)
    ON CONFLICT(phone) DO UPDATE SET enabled = 0, disabled_reason = 'opt_out', disabled_at = excluded.disabled_at`);
  const carry       = q('INSERT OR IGNORE INTO suppressed (phone, reason, at) VALUES (?, ?, ?)');
  // A key is a real person if it wrote in, was dialled by a template, was queued, or was uploaded (not a disable() phantom).
  const realQs = [
    q("SELECT 1 AS hit FROM messages WHERE wa_id = ? AND (dir = 'in' OR type = 'template') LIMIT 1"),
    q('SELECT 1 AS hit FROM run_recipients WHERE phone = ? LIMIT 1'),
    q('SELECT 1 AS hit FROM contacts WHERE phone = ? AND (enabled = 1 OR fields_json IS NOT NULL OR disabled_at IS NOT first_seen)'),
  ];
  const dropSup     = q('DELETE FROM suppressed WHERE phone = ?');
  const dropContact = q('DELETE FROM contacts WHERE phone = ?');

  const out = { skipped: false, messages: 0, conversations: 0, optOuts: 0, carried: 0, removed: 0, echoes: 0, misdirected: 0 };
  const lines = [];   // logged only after COMMIT, so a rolled-back repair says nothing it did not do
  handle.exec('BEGIN');
  try {
    for (const { wrong, right, rows } of pairs.values()) {
      for (const r of rows) move.run(right, r.wamid);
      out.messages += rows.length; out.conversations++;
      const w = threadQ.get(wrong), r0 = threadQ.get(right);
      const shift = Math.min(w?.unread || 0, rows.length);   // the unread those chats carried, never more than they are
      const rLia = Math.max(r0?.last_inbound_at || 0, lastInQ.get(right).at || 0);
      putThread.run(right, realName(r0?.name, right, wrong) || realName(w?.name, right, wrong) || r0?.name || right,
        (r0?.unread || 0) + shift, rLia, Math.max(r0?.last_at || 0, lastSeenQ.get(right).at ?? rLia));
      if (!anyRowQ.get(wrong)) dropThread.run(wrong);
      else if (w) {
        const wLia = lastInQ.get(wrong).at || 0;
        // With no chat of its own left, the name on the stranger's thread was the customer's profile name.
        putThread.run(wrong, wLia ? w.name : null, w.unread - shift, wLia, lastSeenQ.get(wrong).at ?? wLia);
      }
      lines.push(['info', `Identity repair — ${rows.length} message(s) from ${displayId(right)} were filed under ${displayId(wrong)}; moved to ${displayId(right)}`]);
      if (right === forwardTo) {
        for (const r of rows) out.echoes += dropEcho.run(r.wamid).changes;
      }
      // The owner's own forwarding number is not a stranger: what went there went to them.
      const sentAway = wrong === forwardTo ? 0 : misdirected.get(wrong).n;
      if (sentAway) {
        out.misdirected += sentAway;
        lines.push(['warn', `Identity repair — ${replies(sentAway)} meant for ${displayId(right)} ${sentAway === 1 ? 'was' : 'were'} sent to ${displayId(wrong)}, a different number. Re-send from ${displayId(right)}'s conversation if they still matter.`]);
      }
      const taps = rows.filter(r => r.tap);
      if (taps.length) {
        const at = Math.min(...taps.map(t => t.at));
        supOptOut.run(right, at);
        contactOff.run(right, realName(w?.name, right, wrong) || right, at, at);
        out.optOuts++;
        lines.push(['warn', `Identity repair — ${displayId(right)} opted out, but it was recorded under ${displayId(wrong)}; now recorded under ${displayId(right)}`]);
      }
    }

    // The old isDisabled(k) read normalizePhone(k): a switch-off written there must keep k off now that k is read as itself.
    // failed_hard is left: the next send re-learns it for free, and carrying it would silence a customer who IS on WhatsApp.
    const keys = q(`SELECT phone AS k FROM contacts UNION SELECT phone FROM run_recipients
                    UNION SELECT wa_id FROM threads UNION SELECT wa_id FROM messages WHERE dir = 'out'`).all().map(r => r.k);
    for (const k of keys) {
      if (isBsuid(k) || supQ.get(k)) continue;
      const alias = oldGuess(k);
      const s = alias && alias !== k ? supQ.get(alias) : null;
      if (!s || !['opt_out', 'manual'].includes(s.reason)) continue;
      carry.run(k, s.reason, s.at);
      out.carried++;
      lines.push(['warn', `Identity repair — ${displayId(k)} was switched off (${s.reason}) only under ${displayId(alias)}; now under its own number too`]);
    }

    // The stranger's opt-out goes only when the mis-filed tap was its sole evidence; anything else keeps it (fail closed).
    for (const { wrong, right, rows } of pairs.values()) {
      if (!rows.some(r => r.tap) || supQ.get(wrong)?.reason !== 'opt_out') continue;
      if (realQs.some(s => s.get(wrong))) continue;
      dropSup.run(wrong);
      dropContact.run(wrong);
      out.removed++;
      lines.push(['warn', `Identity repair — removed the opt-out recorded under ${displayId(wrong)}: its only evidence was a tap from ${displayId(right)}, now recorded under ${displayId(right)}`]);
    }

    handle.exec(REAPPLY_SUPPRESSION_SQL);
    out.summary = out.messages
      ? `${out.messages} message(s) in ${out.conversations} conversation(s) re-filed under the right number; `
        + `${out.optOuts} opt-out(s) re-recorded; ${out.carried} switch-off(s) carried to the right number; `
        + `${out.removed} wrong-number opt-out(s) removed; ${out.echoes} echo forward(s) dropped; `
        + `${replies(out.misdirected)} had gone to the wrong number`
      : out.carried
        ? `nothing re-filed; ${out.carried} switch-off(s) carried to the right number`
        : 'nothing to repair — no message was filed under a re-guessed number';
    q('INSERT INTO repairs (name, ran_at, summary) VALUES (?, ?, ?)').run(REPAIR_NAME, now, out.summary);
    handle.exec('COMMIT');
  } catch (e) {
    handle.exec('ROLLBACK');
    throw e;
  }
  for (const [level, line] of lines) log(level, line);
  log(out.messages || out.carried ? 'warn' : 'info', `Identity repair — ${out.summary}`);
  return out;
}

const REDESCRIBE_NAME = 'b2-inbound-bodies';

// Old inbound rows say "[location]" or "[image]"; each kept its envelope, so its body is rebuilt from it, once (B2).
// ponytail: reads every inbound envelope into memory at once — fine to ~10^5 rows; iterate() is the upgrade.
function redescribeInbound({ handle = db, now = Date.now() } = {}) {
  const q = sql => handle.prepare(sql);
  if (q('SELECT 1 AS hit FROM repairs WHERE name = ?').get(REDESCRIBE_NAME)) return { skipped: true };
  const { describe } = require('./inbox');
  const rows = q("SELECT wamid, body, raw FROM messages WHERE dir = 'in' AND raw IS NOT NULL").all();
  const put = q('UPDATE messages SET body = ? WHERE wamid = ?');
  let changed = 0;
  handle.exec('BEGIN');
  try {
    for (const r of rows) {
      let m;
      try { m = JSON.parse(r.raw); } catch { continue; }
      const body = describe(m || {});
      if (body !== r.body) { put.run(body, r.wamid); changed++; }
    }
    const summary = `Rebuilt ${changed} inbound message${changed === 1 ? '' : 's'} from their stored envelopes — `
      + 'captions, locations, contact cards, orders and form replies are now shown and searchable';
    q('INSERT INTO repairs (name, ran_at, summary) VALUES (?, ?, ?)').run(REDESCRIBE_NAME, now, summary);
    handle.exec('COMMIT');
    if (changed) log('info', summary);
    return { changed, summary };
  } catch (e) { handle.exec('ROLLBACK'); throw e; }
}

const US_CLOSE_NAME = 'us-marketing-pause';

// US contacts the old code put on 131049's day-apart ladder are given up on once, as a refusal now is at the moment it lands.
function closeUsRetries({ handle = db, now = Date.now() } = {}) {
  const q = sql => handle.prepare(sql);
  if (q('SELECT 1 AS hit FROM repairs WHERE name = ?').get(US_CLOSE_NAME)) return { skipped: true };
  const rows = q(`SELECT run_id, phone FROM run_recipients WHERE skipped_reason = 'retry' AND wamid IS NULL
                   AND COALESCE(ladder_code, error_code) IN (131049, 131066)`).all().filter(r => isUsNumber(r.phone));
  // attempts counted the retry that will now never be made; 'failed' reads it as retries made, so the tries shown stay true.
  const close = q(`UPDATE run_recipients SET skipped_reason = 'failed', error_code = COALESCE(error_code, ladder_code),
                     retry_after = NULL, attempts = MAX(attempts - 1, 0)
                   WHERE run_id = ? AND phone = ? AND skipped_reason = 'retry' AND wamid IS NULL`);
  handle.exec('BEGIN');
  try {
    for (const r of rows) close.run(r.run_id, r.phone);
    const summary = `Closed ${rows.length} US contact${rows.length === 1 ? '' : 's'} waiting on the 131049 retry — `
      + 'Meta does not deliver marketing templates to US numbers, so no retry could reach them';
    q('INSERT INTO repairs (name, ran_at, summary) VALUES (?, ?, ?)').run(US_CLOSE_NAME, now, summary);
    handle.exec('COMMIT');
    if (rows.length) log('warn', summary);
    return { closed: rows.length, summary };
  } catch (e) { handle.exec('ROLLBACK'); throw e; }
}

module.exports = { repairMiskeyedIdentities, REPAIR_NAME, redescribeInbound, REDESCRIBE_NAME, closeUsRetries, US_CLOSE_NAME };
