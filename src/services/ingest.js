'use strict';
// What a Meta webhook envelope MEANS, separated from how it arrived.
//
// This lived inside routes/webhook.js, which was fine while the only caller was
// the route. Replay needs the same function — and it has to be the SAME
// function, not a second implementation, because a replayed envelope that takes
// a different path is a bug that only shows up on the day you are already
// recovering from something.
const { CFG, OPT_OUT_LABEL } = require('../config');
const { db } = require('../lib/db');
const { S, log, emit } = require('../state');
const { broadcast } = require('./status');
const { disable, isDisabled, reasonFor } = require('./contacts');
const { applyStatus, markEnvelopeProcessed, waIdForWamid } = require('./messages');
const { deliveryFailed } = require('./delivery');
const { saveCampaign } = require('./campaign');
const { fetchAccountInfo } = require('./graph');
const { QUALITY_RATINGS, adoptQuality } = require('./warmup');
const inbox = require('./inbox');
const forward = require('./forward');
const autosave = require('./autosave');
const { personKey, displayId, isBsuid, canonicalPhone } = require('../lib/phone');
const { istDateTime } = require('../lib/schedule');
const { recordTemplateEvent, noteSeen, lastSeen } = require('./templateEvents');

// Another number's traffic (one Meta app, several businesses) must never become our threads or opt-outs (C4).
const forOurNumber = change => {
  const id = change?.value?.metadata?.phone_number_id;
  return !id || !CFG.phoneNumberId || String(id) === String(CFG.phoneNumberId);
};
const forOurAccount = entry => !entry.id || !CFG.wabaId || String(entry.id) === String(CFG.wabaId);
// Writing state on an account notice needs a positive match; forOurAccount lets an unknown account through to be said.
const provenOurs = entry => !!CFG.wabaId && !!entry.id && String(entry.id) === String(CFG.wabaId);

// 10000 → "10,000"; "UNLIMITED" / "TIER_2K" read as words.
const limitWords = l => (typeof l === 'number' || /^\d+$/.test(String(l)) ? Number(l).toLocaleString()
  : /unlimited/i.test(String(l)) ? 'unlimited' : String(l));

// The sender: their phone number, or their business-scoped user ID when Meta withholds the number.
const senderOf = m => personKey(m?.from) || personKey(m?.from_user_id);

// WhatsApp's notices about a person. Both halves are safe to repeat: a replay finds nothing left to move or switch off.
function onSystem(m, from, isNew) {
  const sys = m.system || {};
  if (sys.type === 'user_changed_user_id') {
    const prev = personKey(sys.previous_user_id), next = personKey(sys.user_id);
    if (!isBsuid(prev) || !isBsuid(next) || prev === next) return;
    if (inbox.rekeyThread(prev, next)) log('info', `${prev} is now ${next} — WhatsApp changed this user's ID; their conversation moved with them`);
    const why = isDisabled(prev) ? reasonFor(prev) : null;
    if (why && disable(next, why)) log('warn', `switched off (${why}) — kept for ${next}, the new ID of ${prev}`);
  } else if (sys.type === 'user_changed_number' && isNew) {
    const now = canonicalPhone(sys.wa_id || sys.new_wa_id);
    log('warn', `${displayId(from)} changed their WhatsApp number to ${now ? `+${now}` : 'a new number'} — `
      + 'campaigns still dial the old one; add the new number to your list if they should get them');
  }
}

// Meta writes "en-US" in these webhooks and "en_US" everywhere else.
const langKey = l => String(l || '').replace(/-/g, '_').toLowerCase();
const CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];
const setCategory = db.prepare("UPDATE templates SET category = ? WHERE name = ? AND (? = '' OR replace(lower(language), '-', '_') = ?)");

// The webhook's event names that Graph's template list also uses as a status; REINSTATED reads there as APPROVED.
const GRAPH_STATUSES = ['APPROVED', 'IN_APPEAL', 'PENDING', 'REJECTED', 'PENDING_DELETION', 'DELETED', 'DISABLED', 'PAUSED', 'LIMIT_EXCEEDED', 'ARCHIVED'];
const graphStatusOf = ev => (ev === 'REINSTATED' ? 'APPROVED' : GRAPH_STATUSES.includes(ev) ? ev : null);

// An announced change is only said; a finished one moves the stored row and, for the template being sent, the cost and routing.
function onCategory(v, apply) {
  const name = v.message_template_name, lang = langKey(v.message_template_language);
  const label = `template "${name}"${v.message_template_language ? ` (${v.message_template_language})` : ''}`;
  if (v.correct_category && v.category_update_timestamp) {
    const when = Number(v.category_update_timestamp) * 1000;
    log('warn', `${label} will be recategorised as ${v.correct_category} on ${istDateTime(when)}`
      + ` — it is ${v.new_category || 'something else'} now, and every message after that date costs the ${v.correct_category} rate`);
    if (apply && name && recordTemplateEvent({ name, language: v.message_template_language, kind: 'category_soon', from: v.new_category || null,
      to: String(v.correct_category).toUpperCase(), effectiveAt: when, templateId: v.message_template_id, source: 'webhook' })) emit('template-events');
    return;
  }
  const next = String(v.new_category || '').toUpperCase();
  if (!name || !CATEGORIES.includes(next)) return;
  if (!apply) {
    log('warn', `${label} was moved by Meta from ${v.previous_category || 'its old category'} to ${next} — not applied here: `
      + 'set WABA_ID in .env so this server can tell a notice for its own account from another business\'s');
    return;
  }
  setCategory.run(next, name, lang, lang);
  noteSeen('category', name, v.message_template_language, next);
  const fresh = recordTemplateEvent({ name, language: v.message_template_language, kind: 'category', from: v.previous_category || null,
                                      to: next, templateId: v.message_template_id, source: 'webhook' });
  const sending = S.config.templateName === name && (!lang || langKey(S.config.templateLanguage) === lang);
  if (sending && S.config.templateCategory !== next) {
    S.config.templateCategory = next;
    saveCampaign();
    broadcast();
  }
  log('warn', `${label} was moved by Meta from ${v.previous_category || 'its old category'} to ${next}`
    + `${sending ? ' — it is the template campaigns send, so the cost estimate now uses the ' + next + ' rate' : ''}`);
  emit('templates');
  if (fresh) emit('template-events');
}

// Every account event is said; the ones that stop sending are errors, so a ban never looks like a quiet day.
function onAccount(v) {
  const ev = String(v.event || '');
  const ban = v.ban_info || {};
  if (ev === 'DISABLED_UPDATE' && ban.waba_ban_state === 'REINSTATE') {
    log('success', 'Meta reinstated this WhatsApp Business Account — sending can resume');
  } else if (ev === 'DISABLED_UPDATE' && ban.waba_ban_state === 'SCHEDULE_FOR_DISABLE') {
    log('error', `Meta will disable this WhatsApp Business Account${ban.waba_ban_date ? ` on ${ban.waba_ban_date}` : ''} — appeal in WhatsApp Manager before then`);
  } else if (ev === 'DISABLED_UPDATE') {
    log('error', `Meta disabled this WhatsApp Business Account${ban.waba_ban_date ? ` (${ban.waba_ban_date})` : ''} — nothing can be sent until it is reinstated; appeal in WhatsApp Manager`);
  } else if (ev === 'ACCOUNT_RESTRICTION') {
    const what = (v.restriction_info || []).map(r => `${r.restriction_type || 'a restriction'}`
      + `${r.expiration ? ` until ${istDateTime(Number(r.expiration) * 1000)}` : ''}`).join('; ');
    log('error', `Meta restricted this account: ${what || 'no details given'} — campaigns will fail until it lifts`);
  } else if (ev === 'ACCOUNT_VIOLATION') {
    log('error', `Meta recorded a policy violation on this account: ${v.violation_info?.violation_type || 'type not given'} — check WhatsApp Manager`);
  } else if (ev === 'ACCOUNT_DELETED' || ev === 'ACCOUNT_OFFBOARDED') {
    log('error', `Meta reports this account was ${ev === 'ACCOUNT_DELETED' ? 'deleted' : 'offboarded'} — nothing can be sent from it`);
  } else {
    log('info', `Meta account update: ${ev || 'unnamed event'}`);
  }
}

// One broadcast and one inbox refresh per envelope: Meta batches, and each rebuild is several aggregates.
// Each message and status is applied on its own, so one bad item cannot drop the rest of the batch.
function processEnvelope(body) {
  if (body?.object !== 'whatsapp_business_account') return;
  let changed = false, inbound = 0, failedTransition = false, forwardWork = false;
  const errors = [];
  const attempt = (what, fn) => { try { fn(); } catch (e) { errors.push(`${what}: ${e.message}`); } };

  for (const entry of (body.entry || [])) {
    const all  = entry.changes || [];
    const mine = all.filter(forOurNumber);
    if (mine.length < all.length) {
      log('warn', `webhook for another phone number ignored (account ${entry.id || '?'}) — this server answers for ${CFG.phoneNumberId} only`);
    }
    // Learned only from traffic for our own number, so another business cannot become "our" account.
    if (!CFG.wabaId && entry.id && mine.some(c => c.value?.metadata?.phone_number_id)) {
      CFG.wabaId = entry.id;
      log('info', `WABA ID learned from webhook: ${entry.id} — add WABA_ID=${entry.id} to .env so it survives a restart`);
    }
    const accountOk = forOurAccount(entry);

    for (const change of mine) {
      // Template review finished (needs the message_template_status_update subscription).
      if (change.field === 'message_template_status_update') {
        if (!accountOk) continue;
        const v = change.value || {};
        const why = [v.reason && v.reason !== 'NONE' ? v.reason : null, v.other_info?.title, v.other_info?.description].filter(Boolean).join(' — ') || null;
        log(v.event === 'APPROVED' ? 'success' : 'warn', `template "${v.message_template_name}" is ${v.event}${why ? ` — ${why}` : ''}`);
        if (provenOurs(entry) && v.message_template_name && v.event) {
          attempt('template status', () => {
            const was = lastSeen(v.message_template_name, v.message_template_language)?.status || null;
            // Kept as Graph will report it, or the next poll reads REINSTATED → APPROVED as news; events Graph has no status for are not kept.
            noteSeen('status', v.message_template_name, v.message_template_language, graphStatusOf(v.event));
            if (recordTemplateEvent({ name: v.message_template_name, language: v.message_template_language, kind: 'status',
              from: was, to: v.event, reason: why, templateId: v.message_template_id, source: 'webhook' })) emit('template-events');
          });
        }
        emit('templates');
        continue;
      }

      // The payload names an event, not the rating, so the rating is re-read from Graph through adoptQuality.
      if (change.field === 'phone_number_quality_update') {
        if (!accountOk) continue;
        const v = change.value || {};
        const limit = v.max_daily_conversations_per_business ?? v.current_limit;
        log(['UPGRADE', 'UNFLAGGED'].includes(v.event) ? 'info' : 'warn',
            `Meta quality update: ${v.event || 'changed'}${limit != null ? ` · messaging limit ${limitWords(limit)}` : ''}`);
        fetchAccountInfo()
          .then(i => {
            if (i?.error) throw new Error(i.error);
            // 'UNKNOWN' must never lift a held YELLOW/RED rung.
            if (!QUALITY_RATINGS.includes(i?.qualityRating)) {
              throw new Error(`Graph returned no usable rating (${i?.qualityRating ?? 'none'})`);
            }
            if (adoptQuality(i.qualityRating)) broadcast();
          })
          .catch(e => log('warn', `Could not re-read the quality rating: ${e.message}`));
        continue;
      }

      // The portfolio's messaging limit changed (needs the business_capability_update subscription).
      if (change.field === 'business_capability_update') {
        if (!accountOk) continue;
        const v = change.value || {};
        const limit = v.max_daily_conversations_per_business ?? v.max_daily_conversation_per_phone;
        if (limit != null) log('info', `Meta messaging limit is now ${limitWords(limit)} unique customers per 24 hours, shared by every number in the portfolio`);
        continue;
      }

      // Meta moved a template to another category (needs the template_category_update subscription).
      if (change.field === 'template_category_update') {
        if (!accountOk) continue;
        attempt('template category', () => onCategory(change.value || {}, provenOurs(entry)));
        continue;
      }

      // A template's quality rating moved (needs the message_template_quality_update subscription).
      if (change.field === 'message_template_quality_update') {
        if (!accountOk) continue;
        const v = change.value || {};
        const now = String(v.new_quality_score || 'UNKNOWN').toUpperCase();
        if (provenOurs(entry) && v.message_template_name) {
          attempt('template quality', () => {
            noteSeen('quality', v.message_template_name, v.message_template_language, now);
            if (recordTemplateEvent({ name: v.message_template_name, language: v.message_template_language, kind: 'quality',
              from: v.previous_quality_score || null, to: now, templateId: v.message_template_id, source: 'webhook' })) emit('template-events');
          });
        }
        const level = ['YELLOW', 'RED'].includes(now) ? 'warn' : 'info';
        log(level, `template "${v.message_template_name}"${v.message_template_language ? ` (${v.message_template_language})` : ''} quality is now ${now}`
          + `${v.previous_quality_score ? ` (was ${v.previous_quality_score})` : ''}`
          + (now === 'RED' ? ' — people are blocking or reporting it; Meta pauses a template that stays low, so fix the copy or slow down' : ''));
        continue;
      }

      // A ban, a restriction or a violation on the whole account (needs the account_update subscription).
      if (change.field === 'account_update') {
        if (!accountOk) continue;
        attempt('account update', () => onAccount(change.value || {}));
        continue;
      }

      // The person turned marketing off (or back on) inside WhatsApp. "stop" is an opt-out under every identity
      // it names; "resume" is theirs to ask and the operator's to grant, so nothing here re-enables anyone.
      if (change.field === 'user_preferences') {
        if (!accountOk) continue;
        for (const p of (change.value?.user_preferences || [])) {
          attempt(`preference ${p?.user_id || p?.wa_id || '?'}`, () => {
            const keys = [...new Set([personKey(p?.wa_id), personKey(p?.user_id)].filter(Boolean))];
            if (!keys.length) throw new Error('no phone number or user ID to file it under');
            if (p.value === 'stop') {
              for (const k of keys) {
                if (disable(k, 'opt_out')) log('warn', `opt-out — ${displayId(k)} turned off marketing messages in WhatsApp; campaigns skip them from now on`);
              }
            } else if (p.value === 'resume') {
              log('info', `${keys.map(displayId).join(' / ')} asked WhatsApp for marketing messages again — they stay switched off here; re-enable them in Contacts if they should get campaigns`);
            }
            changed = true;
          });
        }
        continue;
      }

      // Resolved per MESSAGE: one change can carry several senders with parallel messages[]/contacts[].
      const contactsArr = change.value?.contacts || [];
      for (const m of (change.value?.messages || [])) {
        attempt(`message ${m?.id || '?'}`, () => {
          const from = senderOf(m);
          if (!from) throw new Error('no phone number or user ID to file it under');
          const profile = contactsArr.find(c => (m.from && c.wa_id === m.from)
            || (m.from_user_id && c.user_id === m.from_user_id))?.profile;
          const profileName = profile?.name;
          // Counted only when something new landed: a redelivery returns null.
          const isNew = !!inbox.recordInbound(m, profileName, from, profile?.username);
          if (isNew) inbound++;
          if (m.type === 'system') onSystem(m, from, isNew);
          // Offered for EVERY message: the queue is OR IGNORE on the wamid, so a replay cannot forward twice.
          if (forward.enqueue(m, from) || from === S.config.forwardTo) forwardWork = true;

          const label = m.button?.text || m.interactive?.button_reply?.title;
          if (label && label.trim().toLowerCase() === OPT_OUT_LABEL.toLowerCase()) {
            // Campaigns only: someone who opted out and then asks a question still gets an answer.
            if (disable(from, 'opt_out', profileName)) {
              log('warn', `opt-out — ${displayId(from)} will be skipped by campaigns from now on`);
            }
            // The tap answers a template whose row names the number we DIALED (Brazil/Mexico/Argentina differ).
            const dialed = m.context?.id ? waIdForWamid(m.context.id) : null;
            if (dialed && dialed !== from && disable(dialed, 'opt_out', profileName)) {
              log('warn', `opt-out — ${displayId(dialed)} (the number campaigns dial for ${displayId(from)}) will be skipped too`);
            }
          }
          changed = true;
        });
      }

      // ponytail: each status is 1-3 autocommits (an fsync each under FULL); one transaction per envelope is the upgrade.
      for (const status of (change.value?.statuses || [])) {
        attempt(`status ${status?.id || '?'}`, () => {
          // A descriptor comes back only on the transition INTO 'failed', which keeps replay idempotent.
          const failure = applyStatus(status);
          if (failure) {
            // The one failure rule, shared with sends whose own bookkeeping claimed an early refusal.
            deliveryFailed(failure);
            failedTransition = true;
          }
          changed = true;
        });
      }
    }
  }
  // A failed transition refreshes the inbox too: VISIBLE hides a refused send from the open thread.
  if (inbound || failedTransition) emit('inbox', inbox.summary());
  // Not awaited: replay calls this in a loop, and the worker serialises itself.
  if (forwardWork) forward.kick();
  if (inbound) autosave.kick();
  if (changed) broadcast();
  // Thrown last, after everything else landed: the envelope stays unprocessed so Replay retries the failures.
  if (errors.length) throw new Error(`${errors.length} item(s) failed — ${errors.slice(0, 3).join('; ')}`);
}

// ── Replay ─────────────────────────────────────────────────────────────────────
// webhook_events rows with processed_at IS NULL are envelopes Meta delivered and
// this app stored but could not interpret — a parser bug, a shape nobody had
// seen. Until now nothing could act on them: /health counted them and that was
// the end of the road, which made the counter a dead end rather than a signal.
//
// Replay is safe to run more than once because every write underneath it is
// idempotent by construction: messages dedupes on the wamid primary key,
// applyStatus only ever moves a status forward, and disable() is a no-op when
// the contact is already off for that reason. That is a property worth stating
// out loud, because it is the reason this button can exist at all.
const unprocessed = db.prepare(
  'SELECT id, received_at, body FROM webhook_events WHERE processed_at IS NULL ORDER BY id LIMIT ?');

function replayUnprocessed({ limit = 100 } = {}) {
  const rows = unprocessed.all(Math.min(Math.max(Number(limit) || 100, 1), 1000));
  const result = { attempted: rows.length, replayed: 0, failed: 0, errors: [] };

  for (const row of rows) {
    try {
      processEnvelope(JSON.parse(row.body));
      markEnvelopeProcessed(row.id);
      result.replayed++;
    } catch (e) {
      // Left unprocessed on purpose. An envelope that still cannot be parsed is
      // not one to mark done — it is the one to fix the parser for, and marking
      // it would throw away the only copy of what Meta sent.
      result.failed++;
      if (result.errors.length < 10) result.errors.push({ id: row.id, error: e.message });
      log('error', `replay of webhook ${row.id} failed again: ${e.message}`);
    }
  }

  if (result.replayed) log('info', `Replayed ${result.replayed} stored webhook(s)`);
  if (result.failed)   log('warn', `${result.failed} webhook(s) still cannot be processed — kept for a later attempt`);
  return result;
}

module.exports = { processEnvelope, replayUnprocessed };
