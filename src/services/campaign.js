'use strict';
const { CFG, FILES, TIMEOUTS } = require('../config');
const { readJSON, writeJSON, debouncedWriter } = require('../lib/store');
const { S, flags, retryCounts, ACTIVE_PHASES, campaignActive, log, sleep } = require('../state');
const { broadcast } = require('./status');
const { isDisabled, disable, markMessaged, getRow } = require('./contacts');
const { effectiveCap, markWarmupDay, capWindow, capCount, warmupDay,
        QUALITY_RATINGS, adoptQuality } = require('./warmup');
const { recordOutbound, funnelForRun, startRun, buildRun, nextPending,
        recordRecipientSkipped, recordRecipientRetry, recordRecipientStopped,
        requeueFailedRecipient, recipientFor, runExists, discardUnstartedRun, runStopped,
        nextRetryForRun, progressForRun, senderThrottleUntil, slotFreesAt,
        finishEstimate, runLabelOf, runParams, setRunParams, callbackTag, claimHeldFor,
        testSendsSince, recordCampaignSend, skipDisabledPending } = require('./messages');
const { paramsFor, extraComponents, renderBody } = require('./templates');
const { explainError, explainFor, usMarketingPause, skipDisposition, haltsCampaign, disableReasonFor, requestNeverSent, retryAfterMs,
        BREAKER_RUN, tripsBreaker, META_ERRORS,
        RETRY_BACKOFF_MS, RETRY_LADDERS, backoffFor, MAX_RETRIES_TOTAL, ladderPosition } = require('../lib/errors');
const { deferIfQuiet, nextIstMidnight, istDateTime, quietSentence } = require('../lib/schedule');
const { displayId } = require('../lib/phone');
const { graphHeaders, fetchAccountInfo } = require('./graph');
const { headerComponent } = require('./media');

// ── Campaign persistence ───────────────────────────────────────────────────────
// Without this the send queue lives only in memory: a VM reboot, a systemd
// restart or an OOM kill loses which contacts were already messaged, and the
// operator has no way to resume without risking a full re-send.
const writer = debouncedWriter(FILES.campaign, 2000);

// The contacts array and currentIdx are deliberately gone from this file. The
// queue lives in run_recipients and the resume point is derived from it, so all
// that is left here is the pacing state a database row has no opinion about:
// which run is current, and how much of today's cap is spent.

// The exact sentence /api/pause writes, and the one thing that distinguishes an
// operator's pause from one the loop gave itself. A crash during a daily-cap or
// rate-limit pause used to be unrecoverable: resumeIfInterrupted only picked up
// 'running' and 'waiting', so the run sat at 'paused' with no loop behind it —
// and 'paused' is in ACTIVE_PHASES, so campaignBlocker() then refused every
// Start and every CSV upload until someone found the Stop button.
const USER_PAUSE = 'Paused by user';

const snapshot = () => ({
  phase:        S.phase,
  config:       S.config,
  // Persisted for one reason only: telling an operator's pause from the loop's
  // own on the next boot. See USER_PAUSE above.
  pauseReason:  S.pauseReason,
  // Without this a restart forgets which run is current, applyStatus/recordOutbound
  // fall back to run_id NULL, and a resumed send merges into the inbox-reply /
  // migrated-legacy bucket that countsForRun(null) used to expose (see F1).
  currentRunId: S.currentRunId,
  savedAt:      Date.now(),
});

const saveCampaign      = () => writer.schedule(snapshot);
const saveCampaignNow   = () => writer.flush(snapshot);
// Reset clears the CAMPAIGN, not the operator's settings: S.config (delay, cap,
// retry counts, the picked template) lives in this same file, and writing {}
// here put the shipped defaults back at the next boot.
const clearCampaignFile = () => writeJSON(FILES.campaign, { config: S.config, savedAt: Date.now() });

function loadCampaign() {
  const d = readJSON(FILES.campaign, {});
  // The operator's settings first, whatever the file says about a run. A fresh
  // install that changed Settings, or a file written after a Reset, has no
  // currentRunId — and returning before this line lost every setting at boot.
  if (d.config) Object.assign(S.config, d.config);
  // Settings saved before the switch existed are an existing install: its sends must not move endpoint on an upgrade.
  if (d.config && !('mmLite' in d.config)) S.config.mmLite = false;
  if (d.currentRunId == null) {
    // A campaign.json written before run_recipients existed carried the queue
    // as an array in this file. There is no queue to rebuild from it — the
    // contacts are in SQL now but the ORDER and the already-sent marks are not
    // — so resuming would either re-send to everyone or to nobody. Say so
    // loudly: an operator whose run stopped at a deploy needs to know it did.
    if (Array.isArray(d.contacts) && d.contacts.length) {
      log('warn', `campaign.json is from before the durable send queue — its ${d.contacts.length} contacts were NOT resumed. Re-upload the CSV to start a run; anyone already messaged is in the thread list.`);
    }
    return null;
  }
  // A campaign.json that outlived its database — a wa.db restored from an older
  // backup, or recreated — points at a run that does not exist. node:sqlite
  // enforces the run_id REFERENCES, so restoring that id would make the first
  // test-send's INSERT throw "FOREIGN KEY constraint failed" outside any
  // try/catch and kill the process; and a saved active phase with no real run
  // behind it leaves campaignBlocker() refusing every Start until Stop is
  // pressed. Same state-file/DB skew reconcileWarmupDays exists for.
  if (d.currentRunId != null && !runExists(d.currentRunId)) {
    log('warn', `campaign.json points at run ${d.currentRunId}, which is not in the database — the state files and wa.db are out of step, so starting idle`);
    // The operator's own settings are still theirs (restored above); only the
    // phantom run and the phase that depended on it are dropped.
    return null;
  }
  // dailyCount / dailyDate are not restored, and a file that still carries them
  // is simply ignored: today's count is derived from the message rows now, so a
  // restart re-reads it rather than trusting a number written before the crash.
  Object.assign(S, {
    phase:        d.phase        || 'idle',
    pauseReason:  d.pauseReason  ?? null,
    currentRunId: d.currentRunId,
  });
  return d;
}

// Fills {{1}}, {{2}}… for one contact. Each slot is either a contact field that
// varies per recipient, or one fixed value typed once for the whole campaign —
// which is how you change a figure (a price, a date) without Meta re-approving
// anything. Approved text is frozen; the values in it are not.
//
// ponytail: 'name' is the only per-contact field the CSV carries today. Add to
// CONTACT_FIELDS when the parser learns more columns.
const CONTACT_FIELDS = ['name'];

const buildParams = (contact, values = S.config.paramValues) => paramsFor(values, contact);

// A slot is unusable if it is a fixed value nobody filled in — sending would put
// the literal fallback "there" where a price was meant to go.
function missingParams() {
  return paramSet().body
    .map((p, i) => (p.source === 'fixed' && !String(p.value || '').trim() ? i + 1 : 0))
    .filter(Boolean);
}
// The header and link slots left blank, by the label the dashboard shows them under.
const missingExtras = () => paramSet().extra
  .filter(e => e.source === 'fixed' && !String(e.value || '').trim())
  .map(e => (S.config.extraSlots || []).find(x => x.key === e.key)?.label || e.key);

// Everything a send fills in, as the run stores it: body slots, then the header and link slots by key.
function paramSet() {
  const v = S.config.paramValues || [];
  const n = Math.min(S.config.paramCount ?? v.length, v.length);
  return { body: v.slice(0, n),
           extra: (S.config.extraSlots || []).map((x, k) => ({ key: x.key, ...(v[n + k] || { source: 'fixed', value: '' }) })) };
}
const slotWord = p => (p.source === 'fixed' ? `"${p.value}"` : `<${p.source}>`);
const slotWords = set => [...(set?.body || []).map((p, i) => `{{${i + 1}}} ${slotWord(p)}`),
                          ...(set?.extra || []).map(e => `${e.key} ${slotWord(e)}`)].join(', ') || 'none';

// Stamps today's values onto the run; a change to a run that already sent is logged before → after.
function snapshotRunParams(runId, was = runParams(runId)) {
  if (runId == null) return false;
  const next = paramSet(), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const stored = runParams(runId);
  if (stored && same(stored, next)) return false;
  setRunParams(runId, next);
  if (was && !same(was, next)) log('info', `Campaign values changed — ${slotWords(was)} → ${slotWords(next)}. Applies from the next contact.`);
  return true;
}

// The codes sendTemplate reports as a skip rather than a failure — each one is
// about the recipient or the moment, never about the request itself. One list,
// asked of both the code and the subcode. 131050 (marketing turned off by the
// person, in WhatsApp) is about the recipient like 131026: a skip, not a failure
// the operator can fix, and one Meta can signal as a subcode too.
const SKIPPABLE = [131026, 131047, 131049, 131050, 131051, 131066];

// ── Test sends ─────────────────────────────────────────────────────────────────
// They count toward the cap in force (owner decision) and are paced, so the test button cannot become a second campaign.
const TEST_SENDS_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
function testSendBlocker(now = Date.now()) {
  const cap = effectiveCap();
  const used = cap === null ? 0 : capCount();
  if (cap !== null && used >= cap) {
    return `The sending cap in force is full — ${used} of ${cap} ${capWindow() === '24h' ? 'in the last 24 hours' : 'today'} — and a test send counts toward it. Try again when the cap has room.`;
  }
  const t = testSendsSince(now - HOUR_MS);
  if (t.n >= TEST_SENDS_PER_HOUR) {
    return `Test sends are limited to ${TEST_SENDS_PER_HOUR} an hour — the next one is allowed at ${istDateTime(t.oldest + HOUR_MS)}.`;
  }
  return null;
}

// ── Meta Cloud API — send one template message ─────────────────────────────────
// `set` is the run's snapshot for a campaign send; a test send fills from what is on screen now.
// `tag` (callbackTag) names the queue row, so a status for a send that never answered can find it.
async function sendTemplate(contact, { set = paramSet(), tag = null, runId = null } = {}) {
  if (!CFG.accessToken || !CFG.phoneNumberId) {
    return { ok: false, error: 'Missing credentials', errorCode: -1 };
  }
  const params = buildParams(contact, set.body);
  // Read once, beside the params: the file attach() resolves is the file this
  // send reports having carried.
  const assetId = S.config.headerAssetId ?? null;

  // The template a campaign sends is approved for the SHAPE of its header — a
  // document — not for a particular document. Resolving the asset here rather
  // than at approval is what lets next month's price list reuse this month's
  // approved template.
  // A header that could not be attached means the request never went out: the network's fault is the moment's, any other the file's.
  const attach = async ({ force = false } = {}) => {
    if (!assetId) return null;
    const h = await headerComponent(assetId, { force }).catch(e => ({ ok: false, error: e.message }));
    if (!h.ok) throw Object.assign(new Error(h.error), h.code === -1 ? { beforeSend: true } : { headerFault: true });
    return h.component;
  };

  // Meta's Marketing Messages API takes the identical payload on a sibling
  // endpoint and optimises delivery timing on Meta's side. MARKETING
  // templates only — /marketing_messages rejects every other category — and a
  // WABA that has not finished onboarding is routed back through the
  // Cloud API by Meta itself (CLOUD_API_FALLBACK is the default product
  // policy), so the flag is safe to have on before onboarding completes.
  // Marketing on plain /messages ends on 13 Oct 2027.
  const endpoint = S.config.mmLite && S.config.templateCategory === 'MARKETING'
    ? 'marketing_messages' : 'messages';

  const post = async header => {
    const body = {
      messaging_product: 'whatsapp',
      recipient_type:    'individual',
      to:                contact.dialStr,
      type:              'template',
      template: {
        name:     S.config.templateName,
        language: { code: S.config.templateLanguage },
      },
    };
    if (tag) body.biz_opaque_callback_data = tag;
    // Meta requires header before body, and rejects an empty parameters array
    // as readily as a missing required one (132000) — so each component is
    // attached only when it actually carries something.
    const components = [];
    if (header)        components.push(header);
    if (params.length) components.push({ type: 'body', parameters: params });
    // A TEXT header's {{1}} goes before the body, link suffixes after it — Meta's component order.
    const extras = extraComponents(set.extra, contact);
    components.unshift(...extras.filter(x => x.type === 'header'));
    components.push(...extras.filter(x => x.type === 'button'));
    if (components.length) body.template.components = components;

    // A timeout of its own: with no signal a wedged connection held the loop, and Stop, for minutes per contact.
    const res = await fetch(
      `https://graph.facebook.com/${CFG.apiVersion}/${CFG.phoneNumberId}/${endpoint}`,
      { method: 'POST', headers: graphHeaders(), body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUTS.sendMs) }
    );
    return { res, data: await res.json() };
  };

  try {
    let header = await attach();
    let { res, data } = await post(header);

    // Meta deletes media at 30 days and our refresh clock is not their clock.
    // Re-uploading the file and retrying once turns an expired attachment into
    // a hiccup instead of the point where a campaign of hundreds stops.
    //
    // Keyed on data.error, not res.ok: Graph returns HTTP 200 carrying an
    // error object for this class of failure.
    // Once per run: a refresh that did not help is remembered, so the next contact does not upload the file again.
    const memo = runId != null ? `${runId}:${assetId}` : null;
    if (header && /media/i.test(data.error?.message || '') && !reuploadDidNotHelp.has(memo)) {
      log('warn', 'Send rejected over the header media — re-uploading it and retrying once');
      header = await attach({ force: true });
      ({ res, data } = await post(header));
      if (memo && /media/i.test(data.error?.message || '')) reuploadDidNotHelp.add(memo);
    }

    // params travels back with the result so the caller renders the stored body
    // from exactly what was sent, rather than rebuilding it and hoping the two
    // agree. This is the whole "cannot drift" guarantee.
    //
    // assetId travels the same way: the file this send actually carried, for
    // messages.asset_id — what History counts as sent. null with no header.
    if (res.ok && data.messages?.[0]?.id) {
      return { ok: true, messageId: data.messages[0].id, params, assetId: header ? assetId : null };
    }
    // An answer that is neither an id nor Meta's error object says nothing about whether it went out.
    if (!data?.error) return unknownOutcome(`Meta answered HTTP ${res.status ?? '?'} with no message id`);
    const err     = data.error || {};
    const code    = err.code        || 0;
    const subcode = err.error_subcode || 0;
    const msg     = err.message     || JSON.stringify(data);
    // Skippable: undeliverable, ecosystem health, re-engagement window. Meta
    // can signal one in error_subcode under a generic code (100 carrying
    // 131026), and the code that MATCHED is the one everything downstream must
    // act on: reporting the generic 100 made skipDisposition call a dead number
    // 'fix' — never switched off, re-tried by every later run, and explained to
    // the operator as a template problem. Resolved once, so the hint and the
    // code cannot describe two different failures.
    // 100 with subcode 33 is a wrong phone number id, reported as 33 so the hint names the fix.
    const eff  = SKIPPABLE.includes(code) ? code
               : SKIPPABLE.includes(subcode) ? subcode
               : code === 100 && subcode === 33 ? 33
               : code;
    const hint = explainFor(eff, contact.dialStr) || explainError(code) || explainError(subcode);
    if (SKIPPABLE.includes(eff)) {
      return { ok: false, skip: true, error: msg, errorCode: eff, hint };
    }
    // A limit on the ACCOUNT: the loop parks on this contact (rateWait). retryAfter is null when Meta named no time.
    if ([130429, 80007, 4].includes(code)) {
      return { ok: false, rateLimit: true, error: msg, errorCode: code,
               retryAfter: retryAfterMs(res.headers?.get?.('retry-after')), hint };
    }
    // is_transient is Meta saying "try again": it earns a ladder rung even for a code nobody has classified.
    return { ok: false, error: msg, errorCode: eff, subcode, hint, isTransient: err.is_transient === true };
  } catch (e) {
    if (e.headerFault) return headerFaultResult(e.message);
    // Only proof the request never left (DNS, refused, TLS, the header upload) earns an inline re-send in seconds.
    if (requestNeverSent(e)) {
      return { ok: false, error: `Could not send: ${e.message}`, errorCode: -1,
               transient: true, retryAfter: BACKOFF.transientMs,
               hint: 'Network problem on the machine running this server, or the header file could not be uploaded to Meta.' };
    }
    // A timeout, a reset or an unreadable answer: Meta may have sent it, so it is parked, never re-sent at once.
    return unknownOutcome(`No answer from Meta: ${e.name === 'TimeoutError' ? `timed out after ${TIMEOUTS.sendMs / 1000}s` : e.message}`);
  }
}

const unknownOutcome = error => ({ ok: false, unknown: true, errorCode: -2, error, hint: explainError(-2) });

// ── The header file ────────────────────────────────────────────────────────────
// -3 is in HALT: a file every send carries is one fault for the whole run, and the hint names the file.
const headerFaultResult = error => ({ ok: false, headerFault: true, errorCode: -3, error,
                                      hint: `the header file could not be attached: ${error}` });
// Runs whose forced re-upload did not cure a media refusal; Start and Resume forget them.
const reuploadDidNotHelp = new Set();
const forgetHeaderFaults = () => reuploadDidNotHelp.clear();

// null, or the sentence for a header file that cannot be attached. A network failure is not a verdict about the file.
async function headerPreflight(assetId = S.config.headerAssetId) {
  if (assetId == null) return null;
  const h = await headerComponent(assetId).catch(e => ({ ok: false, error: e.message }));
  return h.ok || h.code === -1 ? null : `The header file could not be attached: ${h.error}`;
}

// The in-loop backoff after a request that provably never left; an object so test.js can shorten it.
const BACKOFF = { transientMs: 30000, rateFloorMs: 1000, rateBaseMs: 60000, rateCapMs: 15 * 60000 };

// ── Retrying a failure that was about the moment ───────────────────────────────
// The ladders themselves — RETRY_BACKOFF_MS, RETRY_LADDERS, backoffFor,
// MAX_RETRIES_TOTAL, ladderPosition — live in lib/errors.js beside the RETRY set
// that decides who gets one. They are pure data, and the finish estimate
// (services/messages.js:finishEstimate) has to walk the very same rungs; it is
// imported by status.js, which this file imports, so it could not ask here.

// Below this, a wait for the next retry deadline is spent silently — see the
// long note at the `waiting` branch in campaignLoop. One minute rather than a
// few seconds because the deadlines inside one rung are smeared across however
// long the previous rung took to send, and every gap inside that smear is a gap
// nothing useful can be said about.
const ANNOUNCE_WAIT_MS = 60000;

// Inline re-sends after a request that provably never left, before the contact goes to the ladder instead.
const RATE_LIMIT_RETRIES = 3;

// How long the loop parks on an account-level rate limit: Meta's Retry-After, else 60 s doubling per repeat, capped.
const rateWait = (n, retryAfter) => (retryAfter != null
  ? Math.max(BACKOFF.rateFloorMs, retryAfter)
  : Math.min(BACKOFF.rateCapMs, BACKOFF.rateBaseMs * 2 ** Math.max(0, n - 1)));

// A contact in a log line: their name, or their number when the list gave none.
const who = contact => contact.name || `+${contact.dialStr}`;

// deferIfQuiet is lib/schedule.js's: one definition of night for the loop's
// clock gate, both retry-deadline writers and the finish estimate.

// True when the contact was put back in the queue; false when the caller should
// record a terminal skip. Which rung this contact is on is ladderPosition's
// answer, read off the row — the SQL increments both counts, so neither can
// drift.
// `runId` is passed in rather than read from S here, and for the same reason the
// loop captures it before the await: this runs after sendTemplate() has resolved,
// and a /api/reset landing in that window would otherwise park the contact on a
// null run — a row that matches nothing, so the retry is simply lost.
function scheduleRetry(contact, row, result, n, runId = S.currentRunId) {
  if (skipDisposition(result.errorCode) !== 'retry' && !result.isTransient) return false;
  // Meta's US marketing pause arrives as the per-person cap, and a day-apart retry cannot lift it.
  if (usMarketingPause(result.errorCode, contact.dialStr)) return false;
  // The counts in force now (Settings › Retries) — the same object the webhook
  // entrance and the finish estimate ask with.
  const { ladder, made, exhausted } = ladderPosition(row, result.errorCode, retryCounts());
  if (exhausted) {
    log('warn', `${n} ${who(contact)} — still failing after ${(row.attempts || 0) + 1} attempts, reporting it [${result.errorCode}]`);
    return false;
  }
  // Deferred before it is stored, not before it is read: retry_after is both
  // what nextPending compares against and what the "next attempt" sentence shows
  // the operator, so nudging the deadline anywhere else would leave the queue
  // and the screen disagreeing about when this contact is due.
  const at = deferIfQuiet(Date.now() + ladder[made]);
  // False when a Stop closed this row while its send was in flight, or Meta's report showed an earlier try went out.
  if (!recordRecipientRetry(runId, contact.dialStr, result.errorCode, at)) {
    log('warn', `${n} ${who(contact)} — [${result.errorCode}] not retried: the campaign was stopped, or an earlier try was confirmed sent.`);
    return true;
  }
  log('warn', `${n} ${who(contact)} — ${result.hint || result.error} [${result.errorCode}]. Retry ${made + 1} of ${ladder.length} at ${istDateTime(at)}`);
  return true;
}

// ── A number Meta says cannot receive messages ─────────────────────────────────
// 131026, which Meta gives for a number not on WhatsApp, for new terms nobody has
// accepted on that phone, and for a WhatsApp that is too old, never saying which.
// Each lies with the person and the phone rather than with this attempt: no
// ladder changes the answer, and a contact left enabled burns one send slot on
// every run for the rest of the list's life.
//
// The three places that can learn it — the send response, the delivery-failure
// webhook, and a test send — all route through here, so none of them can grow a
// different idea of which codes count. Which ones do is
// lib/errors.js:skipDisposition; `permanent` is its name for exactly this.
//
// Not every permanent code is about the number. 131050 is the person turning
// marketing from this business off inside WhatsApp: switched off just the same,
// but as an opt-out (lib/errors.js:disableReasonFor), so the report files them
// with the people who asked us to stop rather than with those Meta could not
// reach — and the log line says which of the two it was.
//
// disable() writes both the contacts row and the suppressed row, and it is a
// no-op when the contact is already off for the same reason — so a redelivered
// webhook, a replayed envelope and a second run all cost nothing. The
// suppression outlives the contacts row on purpose: re-uploading the CSV brings
// the person back already switched off.
//
// Returns true only on the transition, so the caller logs once.
function suppressIfPermanent(dialStr, code, name = null, prefix = '') {
  if (skipDisposition(code) !== 'permanent') return false;
  const reason = disableReasonFor(code);
  if (!disable(dialStr, reason, name)) return false;
  log('warn', `${prefix} ${name || displayId(dialStr)} switched off — ${reason === 'opt_out'
    ? 'they turned off marketing from you in WhatsApp, so no later run will message them unless they opt back in'
    : 'Meta could not deliver to this number, so no later run will try it'}`.trim());
  return true;
}

// ── The other half of the ladder: a failure that arrived after the accept ──────
// Meta answers the send with HTTP 200 and a wamid, then decides minutes or hours
// later that it will not deliver it and says so over the status webhook. The
// send-time ladder above never sees these, which is how a run finished
// "5 of 5 sent, 1 failed" with the failure permanently un-retried — and 131049,
// the per-user marketing cap the ladder was lengthened to five rungs FOR, almost
// always arrives this way rather than in the send response.
//
// This runs on the webhook thread, never inside the loop, and a retry does not
// interrupt anything: it only edits the queue row. A campaign still sending
// walks past the row and picks it up when the deadline comes due; a campaign
// that already finished is restarted below. Either way the contacts still
// un-messaged are reached first, and the parked failures come after. The one
// interruption is a fault that fails every send (the halt at the top), which
// stops the loop through the same pauseFlag an operator's Pause sets.
//
// Which codes get a second attempt is lib/errors.js:skipDisposition, the same
// whitelist the send-time path uses — a wrong number or a number not on
// WhatsApp is 'permanent' and is switched off rather than retried, because no
// number of attempts changes the answer and each one costs a send slot.
// One pause for both entrances: the same code on BREAKER_RUN different contacts in a row is the account, not them.
// The breaker's sentence starts with this, which is how a restart tells its pause from the loop's self-lifting ones.
const BREAKER_REASON = `Campaign paused — ${BREAKER_RUN} contacts in a row failed the same way`;
function breakerPause(code) {
  const title = META_ERRORS[code]?.[0];
  if (flags.pauseFlag) { log('warn', `${BREAKER_RUN} contacts in a row failed with [${code}]; the campaign is already paused, so nothing else changes.`); return; }
  flags.pauseFlag = true;
  S.phase = 'paused';
  S.pauseReason = `${BREAKER_REASON} [${code}]${title ? ` (${title})` : ''}. `
    + 'That points at the account or this server, not at them: check it, then press Resume.';
  log('error', S.pauseReason);
  saveCampaignNow(); broadcast();
}

// The webhook entrance's streak: failures arrive out of send order, so it counts within a window instead of strictly in a row.
const BREAKER_WINDOW_MS = 15 * 60 * 1000;
let hookStreak = { code: null, since: 0, phones: new Set() };

function handleDeliveryFailure({ waId, runId, wamid, code }) {
  // ── A fault that fails EVERY send, arriving after the accept ──────────────────
  // Billing holds, paused templates and account restrictions mostly arrive here
  // rather than in the send response — Meta accepts, then refuses. The loop's
  // halt only saw the send-time half, so a campaign walked on into the fault and
  // every accepted send came back refused: the whole list spent on one fact.
  // Same park the loop uses (lib/errors.js:haltsCampaign), minus the skip: the
  // row already carries its failure, and the contacts still pending stay
  // pending, so Resume after the fix loses nobody.
  //
  // Only the live campaign, and only the current run. A stale run has nothing
  // walking it; an idle or finished one has no loop to stop, and a flag left set
  // there would greet the next Start as a pause. Parks once: a second halt, or
  // one landing on a pause already under the flag — the operator's own included
  // — adds a log line and changes nothing else. (A redelivery or a replay never
  // gets here: applyStatus only hands over the transition into failed.) And a Stop in flight
  // is final: /stop has cleared the flag and said idle, but campaignActive()
  // stays true until the loop notices, and a pause repainted in that window is
  // what used to let a stopped run come back.
  if (haltsCampaign(code) && runId === S.currentRunId && campaignActive() && !flags.stopFlag) {
    if (!flags.pauseFlag) {
      const hint = explainError(code);
      flags.pauseFlag = true;
      S.phase = 'paused';
      S.pauseReason = `Campaign paused — ${hint || 'Meta refused a delivery for a reason that fails every send'} [${code}]`;
      log('error', `${displayId(waId)} — Meta refused a delivery [${code}] for a reason that fails every send — campaign paused. Fix the cause, then press Resume.`);
      if (hint) log('error', `   ↳ ${hint}`);
      saveCampaignNow(); broadcast();
    } else {
      // Already parked — by an earlier halt or by the operator. Not re-parked:
      // the first reason stays on screen, and the operator's Pause stays
      // theirs. But not swallowed either: each refusal is one more contact the
      // fault reached, and the log is where the operator counts them.
      log('warn', `${displayId(waId)} — Meta refused a delivery [${code}] for a reason that fails every send; the campaign is already paused, so nothing else changes.`);
    }
    return 'halted';
  }

  if (tripsBreaker(code) && runId === S.currentRunId && campaignActive() && !flags.stopFlag) {
    const now = Date.now();
    if (hookStreak.code !== code || now - hookStreak.since > BREAKER_WINDOW_MS) hookStreak = { code, since: now, phones: new Set() };
    hookStreak.phones.add(waId);
    if (hookStreak.phones.size >= BREAKER_RUN) { hookStreak = { code: null, since: 0, phones: new Set() }; breakerPause(code); }
  }

  const disp = skipDisposition(code);

  // About the NUMBER, not about the moment. The send-time path disables these
  // too; this is the same fact arriving late, and disable() is a no-op when the
  // contact is already off for that reason, so replay is free.
  if (disp === 'permanent') {
    if (suppressIfPermanent(waId, code)) broadcast();
    return 'permanent';
  }
  // 'fix' is a fault a human has to correct and 'unclassified' is a code nobody
  // has ruled on. Retrying either unchanged reproduces the failure once per
  // contact, which is the cost the whitelist exists to refuse.
  if (disp !== 'retry') return disp;

  // Stop is final. A run the operator stopped or reset has closed its queue,
  // and putting a contact back on it here would either promise a retry nothing
  // will make (the "retrying" for a month the owner found) or, on the current
  // run, hand the next Start a person the operator chose not to message. Asked
  // before the queue is touched, exactly like 'stale' below. A Stop still in
  // flight counts too: the route has closed the queue, the loop has not exited.
  // The failure itself is already on the message row — applyStatus wrote it.
  if (runStopped(runId) || (runId === S.currentRunId && flags.stopFlag)) return 'stopped';

  // Only the CURRENT run has anything walking its queue. A campaign finishes,
  // the operator uploads a new CSV — which opens a new run and makes it current
  // — and then a late failure webhook arrives for the old one. Requeuing there
  // un-stamps a wamid nothing will ever re-send: the old run's report flips from
  // "completed" to "incomplete", that contact moves out of `delivered`/`sent`
  // and into `retrying`, and the card then promises an attempt that has no loop
  // to make it. The failure is still recorded on the message row by applyStatus,
  // which is the honest outcome — the send did fail, and this run is over.
  if (runId !== S.currentRunId) return 'stale';

  const row = recipientFor(runId, waId);
  // No row means the failure belongs to an inbox reply or a run whose queue was
  // rebuilt. Nothing to put back.
  if (!row || row.wamid !== wamid) return 'stale';

  // The US marketing pause looks like the per-person cap; it is reported once and never retried.
  if (usMarketingPause(code, waId)) {
    log('warn', `${displayId(waId)} — not delivered: Meta does not deliver marketing templates to US numbers [${code}]. Not retried.`);
    return 'usPause';
  }

  const { ladder, made, exhausted } = ladderPosition(row, code, retryCounts());
  if (exhausted) {
    // This code's whole ladder is spent, or the contact has used up the total
    // ceiling. The cap belongs to the recipient, not to the attempt, so there is
    // no ladder length that zeroes it — see the note above RETRY_LADDERS. They
    // stay in `failed` and the run closes.
    log('warn', `${displayId(waId)} — still not delivered after ${(row.attempts || 0) + 1} attempts, giving up [${code}]`);
    return 'exhausted';
  }
  const at = deferIfQuiet(Date.now() + ladder[made]);
  if (!requeueFailedRecipient(runId, waId, wamid, code, at)) return 'stale';
  log('warn', `${displayId(waId)} — back on the queue, retry ${made + 1} of ${ladder.length} at ${istDateTime(at)}`);

  // Reopening a finished run. The run is already known to be the current one —
  // the guard above returned 'stale' otherwise — so what is left to establish is
  // that the loop is not already walking it. `S.phase === 'done'` is the test
  // rather than `!campaignActive()` alone, because it is the one phase that
  // means the loop ran out of work by itself: a Stop leaves 'idle' and a Reset
  // drops the run id, and a webhook must not restart a campaign the operator
  // ended. The loop sets the phase to 'waiting' as soon as it sees the deadline
  // is in the future, so the dashboard goes back to "In progress — retrying".
  if (S.phase === 'done' && !campaignActive()) {
    log('info', 'Campaign reopened — a delivery failure came back after it had finished');
    startLoop();
  }
  broadcast();
  return 'retrying';
}

// Would the loop have tried this contact again, had nobody pressed Stop? The
// halt and rate-limit branches retry the same contact in place; the ladder
// retries later. Everything else is a final answer about this contact.
function wouldTryAgain(result, row) {
  if (haltsCampaign(result.errorCode, result.subcode) || result.rateLimit || result.transient) return true;
  return (skipDisposition(result.errorCode) === 'retry' || !!result.isTransient)
    && !usMarketingPause(result.errorCode, row.phone)
    && !ladderPosition(row, result.errorCode, retryCounts()).exhausted;
}

// Waits in slices rather than in one call, so Stop and Pause are answered in a
// second instead of in hours. A four-hour `await sleep()` would leave the
// operator holding a button that does nothing.
//
// One second, not fifteen: the slice length is also how long `flags.running`
// stays true after a Stop, and that window is what /upload-csv and /start refuse
// through campaignBlocker(). Fourteen thousand no-op timer wakeups over a
// four-hour wait cost nothing measurable; fifteen seconds of "still stopping"
// after clicking Stop reads as the button having failed.
// `wake` is asked each slice too: a retry wait ends early when the queue grows a sooner deadline.
async function sleepUntil(at, wake = null) {
  // A deadline already past (or NaN) still yields one turn: otherwise a loop whose awaits are all microtasks starves every timer.
  if (!(Date.now() < at)) { await sleep(0); return; }
  while (Date.now() < at) {
    if (flags.stopFlag || flags.pauseFlag) return;
    if (wake && wake()) return;
    await sleep(Math.min(1000, at - Date.now()));
  }
}

// True when the retry wait for `at` is out of date: something is sendable now, due sooner, or nothing waits at all.
const retryWaitStale = (runId, at) => () => {
  if (nextPending(runId)) return true;
  const r = nextRetryForRun(runId);
  return !r || r.at < at;
};

// Quality gates the warm-up climb (warmup.js:rawStep), and the rating the loop
// holds was read at /start — or whenever someone last opened Settings. A
// campaign parked overnight on the cap woke into a new day and climbed a rung
// on a rating that could have turned RED hours before. So the cap park asks
// again as it ends, before the cap is re-derived — belt and braces beside
// Meta's phone_number_quality_update webhook, which can be unsubscribed or lost.
//
// Never throws — the loop awaits it — and a failure keeps the last rating: no
// answer is not a GREEN answer, and neither is an answer with no rating in it
// (adoptQuality). fetchAccountInfo resolves { error } for a Graph refusal and
// rejects on a network one (or its timeout); both are said.
//
// Raced against flags.stopFlag ONLY, not pauseFlag: a Stop ends the campaign,
// so waiting out Meta's timeout just to throw the answer away would hold
// flags.running (and campaignBlocker()'s refusal of every Start and upload)
// for no reason — that race is answered within a second, the abandoned
// request ends on its own timeout, and its answer is not used. A Pause is
// resumable, and this call exists so the RUNG Resume derives is based on the
// freshest rating available; racing pauseFlag too used to abandon the same
// way a Stop does, so a RED that arrived a moment after Pause was pressed
// never reached S.quality, and Resume then climbed a rung on the stale
// pre-pause rating. Letting the read finish costs at most TIMEOUTS.graphMs
// of the pause the operator already asked for.
async function refreshQuality() {
  const keep = () => `Keeping the last rating (${S.quality ?? 'none yet'}).`;
  let settled = false;
  const interrupted = (async () => {
    while (!settled && !flags.stopFlag) await sleep(100);
    return { interrupted: true };
  })();
  try {
    const info = await Promise.race([fetchAccountInfo(), interrupted]);
    if (info?.interrupted) return;
    const rating = info?.qualityRating;
    if (!QUALITY_RATINGS.includes(rating)) {
      log('warn', `Could not re-read the quality rating — ${info?.error || `Meta's answer had no rating (${rating ?? 'none'})`}. ${keep()}`);
    } else if (adoptQuality(rating)) {
      log('info', `Quality rating is now ${rating}`);
    }
  } catch (e) {
    log('warn', `Could not re-read the quality rating — ${e?.message ?? e}. ${keep()}`);
  } finally { settled = true; }
}

// ── One campaign at a time ─────────────────────────────────────────────────────
// stageRun REPLACES run_recipients for the run it is given and /upload-csv opens
// a new run, so a CSV uploaded mid-flight would abandon a queue that is still
// being walked — every wamid lost, every un-messaged contact orphaned in a run
// nothing points at any more. The guard is here rather than in the routes so
// both entry points cannot disagree about what "active" means.
//
// `flags.running` is in the test deliberately, and it is the half that matters:
// a Stop sets the phase to idle immediately, but the loop is still inside an
// await for up to a second afterwards. Trusting the phase alone let a Start in
// that window spawn a SECOND loop over the same queue, and two loops walking one
// run message whoever they both reach twice.
// 'waiting' is the retry phase. Every label the operator sees for it says "In
// progress" instead — this string is state, that string is presentation, and
// they are allowed to differ. Renaming it to match the label silently changes
// what campaignBlocker() refuses and what resumeIfInterrupted() picks back up,
// which is how the two-loops-on-one-queue double send got in before. The list
// itself lives in state.js: three modules ask this question.

// The sentence a route hands the operator, or null when nothing is in the way.
function campaignBlocker() {
  if (!campaignActive()) return null;
  // Stopped, but the loop has not returned yet. Reporting progress here would
  // read as nonsense — a reset has already cleared currentRunId, so the counts
  // are zeroes — and the honest answer is that it takes a moment.
  if (!ACTIVE_PHASES.includes(S.phase)) {
    return 'The previous campaign is still stopping — try that again in a second.';
  }
  const p = progressForRun(S.currentRunId);
  // Waiting on the ladder, the honest answer is WHO and UNTIL WHEN, and what
  // Stop costs. "Stop it, or let it finish" with no date is the sentence that
  // had the owner stop a campaign three days from done: it did not say the
  // wait was days, and it did not say Stop meant those people never get it.
  if (S.phase === 'waiting' && p.retrying > 0) {
    const name = runLabelOf(S.currentRunId) || S.config.templateName || 'The current campaign';
    const fin  = finishEstimate(S.currentRunId);
    const next = nextRetryForRun(S.currentRunId);
    const people = `${p.retrying} ${p.retrying === 1 ? 'person' : 'people'}`;
    const until = fin ? `until about ${istDateTime(fin.at)}`
                : next ? `— the next try is due ${istDateTime(next.at)}` : '';
    return `${name} is waiting to retry ${people} ${until}. Stop it to start a new campaign — `
      + `${p.retrying === 1 ? 'that person' : `those ${p.retrying}`} will not be messaged.`;
  }
  const what = S.phase === 'waiting' ? 'in progress — retrying'
    : S.phase === 'paused' ? 'paused part-way through'
    : 'still sending';
  return `A campaign is ${what} — ${p.attempted} of ${p.total} tried, ${p.pending} left. Stop it, or let it finish, before starting another.`;
}

// ── Campaign loop ──────────────────────────────────────────────────────────────
function startLoop() {
  if (flags.running) return;
  flags.pauseFlag = false; flags.stopFlag = false; flags.running = true; S.nightPauseUntil = null;
  campaignLoop().catch(e => {
    flags.running = false;
    // Park honestly. Left as it was, the phase went on saying 'running' with no
    // loop behind it: the dashboard showed a campaign in progress that would
    // never move, and campaignBlocker() answered every Start and upload with
    // "still sending". pauseFlag is what makes /api/resume treat this as the
    // operator's pause to lift — Resume restarts the loop at the same row,
    // because the queue is on disk — and the reason is not USER_PAUSE, so a
    // reboot resumes it on its own like every other pause the loop gave itself.
    log('error', 'Loop: ' + (e?.message ?? e));
    S.nightPauseUntil = null;
    if (flags.stopFlag) {
      // A Stop or Reset already in flight is the operator's last word: both
      // mean idle, exactly as the loop's own stop exit leaves it. Parking it as
      // a resumable pause would bring back a campaign they stopped, one Resume
      // or one reboot later.
      S.phase = 'idle'; S.pauseReason = null; flags.pauseFlag = false;
    } else {
      flags.pauseFlag = true;
      S.phase = 'paused';
      // The operator's own Pause stays theirs. Any other reason makes the next
      // boot resume it on its own (resumeIfInterrupted), which is right for the
      // crash and wrong for a pause somebody chose; the error is in the log.
      if (S.pauseReason !== USER_PAUSE) {
        S.pauseReason = `The send loop stopped on an error — ${e?.message ?? e}. Press Resume to carry on from the same contact.`;
      }
    }
    // Its own try: the crash may have BEEN the disk or the database, and a throw
    // from here would be an unhandled rejection that takes the process down.
    try { saveCampaignNow(); broadcast(); } catch { /* the park above is what matters */ }
  });
}

// Everyone on the run switched off since it was staged, skipped in one transaction and one log line.
// Walked one at a time, each cost a progress query, a save and a broadcast with no await: 5,000 froze the process for 151 s.
function sweepDisabled(runId) {
  const off = skipDisabledPending(runId, isDisabled);
  if (!off.length) return 0;
  const named = off.slice(0, 3).map(ph => `+${ph} (${getRow(ph)?.disabled_reason || 'disabled'})`).join(', ');
  log('warn', `Skipped ${off.length} contact${off.length === 1 ? '' : 's'} switched off since the list was staged — ${named}`
    + `${off.length > 3 ? ` and ${off.length - 3} more` : ''}. Nothing was sent to them.`);
  saveCampaign(); broadcast();
  return off.length;
}

async function campaignLoop() {
  sweepDisabled(S.currentRunId);   // Start, Resume and a boot-resume all come through here
  log('info', `Campaign started — ${progressForRun(S.currentRunId).pending} contacts queued`);
  // Which contact the rate-limit branch is currently sleeping off, and how many
  // times in a row it has done so. Loop-local rather than on S: it is about this
  // walk of the queue and means nothing across a restart, and the durable answer
  // — the ladder — is a column on the row.
  let rateLimited = { key: null, n: 0 };
  let rateParks = 0;   // account-level rate limits in a row; any other answer ends the streak
  let streak = { code: null, phones: new Set() };   // the circuit breaker's run of one code on different contacts
  while (true) {
    // Only /stop and /reset set stopFlag, and both mean idle — so a Stop leaves
    // the campaign idle, whatever was painted since. It used to keep any phase
    // but idle and promote it to 'done', and 'done' is the one phase a failure
    // webhook reopens: a halt that repainted a pause between the Stop and this
    // exit let a later 131049 restart a campaign the operator had stopped. Never
    // 'done' either for the plain case — that told the operator "Finished" about
    // a run they stopped.
    if (flags.stopFlag) {
      log('info', 'Stopped');
      S.phase = 'idle'; S.pauseReason = null; flags.pauseFlag = false;
      saveCampaignNow(); broadcast(); break;
    }
    if (flags.pauseFlag) { await sleep(500); continue; }
    // The queue is asked, never counted. Nothing in this loop holds a cursor
    // that a crash could leave ahead of what was actually sent.
    const c = nextPending(S.currentRunId);
    if (!c) {
      // Nothing sendable RIGHT NOW is not the same as nothing left. A run with
      // contacts on the retry ladder stays open and sleeps to the earliest of
      // them; declaring it done here is what used to lose those people.
      const retry = nextRetryForRun(S.currentRunId);
      if (retry) {
        // A rung does not come due all at once. Each contact's retry_after is
        // written when that contact's OWN failure webhook lands, so a rung of a
        // hundred is a hundred deadlines smeared across however long the
        // previous rung took to send. nextPending only returns what is due this
        // instant, so the loop drains them one at a time — send one, nothing due
        // for three seconds, send the next.
        //
        // Announcing that three-second gap is what turned a working ladder into
        // a crawl. The block below is a log line, a SYNCHRONOUS fsync
        // (saveCampaignNow) and two full buildState() rebuilds — eight SQL
        // aggregates including a three-table join — and on the 775-contact run
        // in production it fired 340 times for 549 retry sends. The rung took
        // hours instead of minutes, and the ladder's deadlines then cascaded
        // past midnight, which is the other half of the bug below.
        //
        // Nothing an operator can act on happens in a wait this short, so it is
        // spent silently: same sleep, no phase flap, no fsync, no broadcast.
        const wake = retryWaitStale(S.currentRunId, retry.at);
        if (retry.at - Date.now() <= ANNOUNCE_WAIT_MS) { await sleepUntil(retry.at, wake); continue; }
        S.phase = 'waiting';
        // "In progress", not "Waiting". The ladder runs for up to a day now, and
        // an operator who reads this as stalled presses Stop — which abandons
        // precisely the contacts the ladder exists to recover.
        // Dated, and with the end in sight. Stored in campaign.json and read on
        // the next boot, so absolute — never "tomorrow".
        const fin = finishEstimate(S.currentRunId);
        S.pauseReason = `In progress — retrying ${retry.count} contact${retry.count === 1 ? '' : 's'}, next attempt ${istDateTime(retry.at)}`
          + (fin ? `. If Meta keeps refusing, the last retries are due about ${istDateTime(fin.at)}.` : '');
        log('info', S.pauseReason);
        saveCampaignNow(); broadcast();
        await sleepUntil(retry.at, wake);
        // Stop and Pause are handled at the top of the loop; falling through
        // with the phase still 'waiting' would strand it there.
        if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
        continue;
      }
      const f = funnelForRun(S.currentRunId);
      log('info', `Done — ${f.total} contacts: ${f.delivered} delivered, ${f.sent} awaiting confirmation, `
        + `${f.failed} failed, ${f.unreachable} could not be reached, ${f.optedOut} opted out`);
      S.phase = 'done'; saveCampaignNow(); broadcast(); break;
    }
    // null is "no cap at all": the warm-up ladder is complete (or off) and the
    // operator has set no number of their own, so how much this number may send
    // today is Meta's business and the loop does not park for it.
    //
    // Compared against capCount(), not today's count: while the warm-up rung is
    // the cap in force it is counted over Meta's rolling 24 hours, and your own
    // cap over the IST day — warmup.js:capWindow says which, and why.
    const cap = effectiveCap();
    if (cap !== null && capCount() >= cap) {
      // When a slot comes back depends on the window. A day frees everything at
      // IST midnight. The rolling window frees one contact at a time, 24 hours
      // after their latest send, so the next send is due when the earliest of
      // those leaves — hours before midnight, or long after it. The fallback only
      // guards the two queries disagreeing (every counted send leaving the window
      // between them): a short silent wait, then the count is asked again.
      //
      // The rung itself moves at IST midnight — a new sending day climbs one,
      // and graduation lifts it after the top rung — so a rolling park wakes at
      // whichever comes first and lets the wake re-derive the cap. Sleeping to
      // the seat alone slept through the climb: a window filled at 20:00 waited
      // until 20:00 the next day while the new rung had room from midnight.
      const rolling = capWindow() === '24h';
      const midnight = nextIstMidnight();
      const slot = rolling ? (slotFreesAt() ?? Date.now() + ANNOUNCE_WAIT_MS) : null;
      const until = rolling ? Math.min(slot, midnight) : midnight;
      // Yesterday's contacts leave the rolling window as far apart as they were
      // sent — seconds, at campaign pace — so a loop at the ceiling parks once
      // per freed slot. Announcing each of those is the slowdown described at
      // the `waiting` branch above: a log line, a broadcast and a phase flap per
      // send. Same rule as there: a wait this short is slept, silently.
      if (until - Date.now() <= ANNOUNCE_WAIT_MS) { await sleepUntil(until); continue; }
      // The sentence names the ceiling that said no and the window it counts,
      // because "why did the campaign stop at 50" has two answers now.
      S.phase = 'paused';
      S.pauseReason = rolling
        ? `Warm-up ceiling: ${cap} people in the last 24 hours (day ${warmupDay()}). Next send at ${istDateTime(slot)}`
          + `${midnight < slot ? ' — sooner if the new day\'s rung is higher' : ''}.`
        : `Daily cap reached (${cap}/day). Resumes at ${istDateTime(until)}.`;
      log('info', S.pauseReason);
      broadcast();
      // sleepUntil, not sleep: this wait is up to a full day. A bare sleep here
      // meant a Stop set stopFlag that nothing read until tomorrow — and since
      // `flags.running` stays true until the loop exits, campaignBlocker()
      // refused every Start and every CSV upload for those hours with "still
      // stopping, try again in a second".
      await sleepUntil(until);
      // The rating before the rung: the next capCount() check is asked of it.
      // The flags are read again after the await — a Stop or a Pause that lands
      // while Meta is answering must not be painted over with 'running'.
      if (!flags.stopFlag && !flags.pauseFlag) await refreshQuality();
      if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
      continue;
    }
    // A contact is { name, dialStr } to everything below; run_recipients stores
    // the same two fields under SQL names.
    const contact = { name: c.name, dialStr: c.phone };
    // Read ONCE, before the await, and used for every write about this send.
    // /api/reset sets S.currentRunId to null synchronously, and it can land while
    // the loop is inside sendTemplate() — so reading S.currentRunId again after
    // the await gave the queue stamp a null run (matching no row, leaving the
    // contact pending) while the message row was filed under run_id NULL, which
    // is the bucket inbox replies live in and the one countsForRun(null) exists
    // to keep clean. One template send, mis-filed, and one contact who would be
    // messaged twice on a resume. The run this message belongs to was decided
    // when nextPending returned it.
    const runId = S.currentRunId;
    // Re-checked here, not only at run build: a customer can tap "Stop
    // promotions" while the run this row belongs to is halfway through it.
    // Swept with everyone else switched off since, then a yield: this branch sends nothing, so it never awaited anything.
    if (isDisabled(contact.dialStr)) {
      // The row by itself if the sweep somehow missed it, or nextPending would hand it back forever.
      if (!sweepDisabled(runId)) recordRecipientSkipped(runId, contact.dialStr, 'disabled', c.error_code ?? null);
      await sleep(0);
      continue;   // no delay: nothing was sent
    }
    const p = progressForRun(runId);
    // Contacts attempted, this one included. `p.attempted` already counts a row
    // the ladder put back, so a contact on their second go must not be added a
    // second time — untried is the only state that has not been counted yet,
    // and `skipped_reason` is what nextPending's two halves are told apart on.
    // This is why the index cannot pass the total, and why it never counts down.
    const n = `[${p.attempted + (c.skipped_reason ? 0 : 1)}/${p.total}]`;

    // ── Quiet hours, asked of the clock rather than of the deadline ───────────
    // scheduleRetry defers the retry_after it WRITES, and that is right, but a
    // deadline is a promise about when a contact becomes sendable — not about
    // when the loop gets to them. A rung due at 21:30 that the loop only reaches
    // at 00:02 sends at 00:02, and production did exactly that: 113 marketing
    // templates went out between midnight and 01:00 IST on a run whose every
    // retry_after had been correctly deferred.
    //
    // Same function as the scheduler uses, so there is one definition of night.
    // It applies to the first pass too: a campaign started at 23:30 is the same
    // notification at the same hour, and the quality rating that gates the
    // messaging tier does not care which rung woke the recipient up.
    //
    // Announced as a NIGHT PAUSE with the resume time — the one park an
    // operator most needs named: a campaign that stops at 23:00 and says only
    // "paused" reads as broken. The sentence is absolute (stored, logged);
    // S.nightPauseUntil carries the instant so the screens can say "today,
    // 5:00 am" at read time.
    const gate = deferIfQuiet(Date.now());
    if (gate > Date.now()) {
      S.phase = 'paused';
      S.nightPauseUntil = gate;
      S.pauseReason = `Night pause — campaigns send only ${quietSentence()}. Sending resumes at ${istDateTime(gate)}.`;
      log('info', S.pauseReason);
      saveCampaignNow(); broadcast();
      await sleepUntil(gate);
      S.nightPauseUntil = null;
      if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
      continue;
    }
    // ── A throttle on the NUMBER, not on this contact ─────────────────────────
    // 131048 fails every send while it is in force. The loop used to park only
    // the contact who met it and walk straight on to the next — on a long list,
    // hundreds of guaranteed failures at full tempo, each burning a rung and
    // feeding the spam signal that raised the throttle. The deadline is the
    // latest live 131048 rung on this run's queue, written by either ladder
    // entrance; when it passes, the next contact is the probe, and a probe that
    // fails again gets its own rung and parks the loop again. One probe per rung,
    // never a walk. No pauseFlag: like the cap, this is the loop's own pause, so
    // /resume refuses with the sentence and a crash resumes it on the next boot.
    // ponytail: the sentence names 131048 because it is the only SENDER_LEVEL
    // code; a second one would need the query to return which code it found.
    const throttle = senderThrottleUntil(runId);
    if (throttle) {
      S.phase = 'paused';
      S.pauseReason = `Meta is limiting this number over spam signals [131048] — sending pauses until ${istDateTime(throttle)}. Contacts already reached are unaffected.`;
      log('warn', S.pauseReason);
      saveCampaignNow(); broadcast();
      await sleepUntil(throttle);
      if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
      continue;
    }
    // `attempt` is on the line because the index in front of it moves BACKWARDS
    // when the webhook ladder un-stamps a wamid, and a reader with no other
    // signal reads that as the loop starting over.
    const attempt = (c.attempts || 0) + 1;
    // Keyed on the contact AND the attempt: a contact the ladder hands back hours later gets its inline backoff again.
    const rateKey = `${contact.dialStr}:${attempt}`;
    if (rateLimited.key !== rateKey) rateLimited = { key: null, n: 0 };
    log('info', `${n} ${contact.name ? `${contact.name} ` : ''}${displayId(contact.dialStr)}${attempt > 1 ? ` — attempt ${attempt}` : ''}`);
    // The run's own values, read with the run id: S.config can be resized by a re-adopt or written by a page load.
    const set = runParams(runId) ?? paramSet();
    const result = await sendTemplate(contact, { set, tag: callbackTag(runId, c.seq, attempt), runId });
    rateParks = result.rateLimit ? rateParks + 1 : 0;
    // ── A Stop that landed while this send was on the wire ────────────────────
    // /stop and /reset close the queue out synchronously and do not wait for
    // this await. A success falls through and is recorded as sent — it went out,
    // and truth beats the close-out. A failure the campaign would have answered
    // by trying again (the ladder, a halt, a rate limit or network backoff) is
    // recorded as 'stopped' with Meta's code instead: the try is real and the
    // report should say what came back, but there is no "again" after a Stop,
    // and writing 'retry' here is how a stopped person ends up back in the
    // queue. A failure that is final on its own merits — a 131026, a
    // code never retried, a ladder already spent — falls through to its
    // ordinary branch below, because that is the truth about them whether or
    // not the operator had stopped.
    if (!result.ok && flags.stopFlag && wouldTryAgain(result, c)) {
      recordRecipientStopped(runId, contact.dialStr, result.errorCode);
      log('warn', `${n} ${who(contact)} — [${result.errorCode}] ${result.error}. Not retried: the campaign was stopped.`);
      // A held report still settles it as sent, and a held failure still applies an opt-out.
      if (result.unknown) { const early = claimHeldFor(runId, c.seq); if (early) handleDeliveryFailure(early); }
      continue;
    }
    // A fault that fails EVERY send the same way — an expired token, a billing
    // hold, a template Meta paused. Walking on would write the identical
    // failure once per remaining contact, burn the whole list into a skip
    // report of one fact, and charge each row an attempt. Park the campaign
    // instead, with THIS contact still pending: pauseFlag keeps the loop awake
    // and answering, and /api/resume (allowed because the flag is set) retries
    // the same contact first — so a fixed fault costs nobody anything.
    // Which codes qualify is lib/errors.js:haltsCampaign, a whitelist beside
    // skipDisposition, and deliberately not every 'fix' code: a bad CSV value
    // is one row's problem and must not stop the other nine hundred.
    if (!result.ok && haltsCampaign(result.errorCode, result.subcode)) {
      // A Stop or the operator's own Pause can already have landed while this
      // send was in flight — both routes write S.phase/S.pauseReason
      // synchronously, so painting over either here is a real bug, not just
      // untidy. Over a Stop (already idle, pauseReason already null) it would
      // repaint 'paused' and persist it with saveCampaignNow(): a crash in the
      // gap before the loop's own stopFlag check runs again on the very next
      // iteration would leave that paused state on disk, and
      // resumeIfInterrupted would resurrect a campaign the operator stopped.
      // Same class as the rate-limit branch's own M2 fix below: the loop's
      // flag check owns what happens next, so this branch defers to it rather
      // than writing an answer of its own.
      if (flags.stopFlag) continue;
      // Already parked — by the operator's own Pause, or by an earlier halt
      // (this same branch on a previous contact, or handleDeliveryFailure on
      // the webhook thread). Mirrors that function's own webhook entrance:
      // flags.pauseFlag is the signal both share, and gating on
      // S.pauseReason === USER_PAUSE alone left an earlier halt's reason just
      // as overwritable as no pause at all — a second fault replaced the
      // FIRST one's reason with its own, and painted over USER_PAUSE turned it
      // into a reason resumeIfInterrupted treats as the LOOP's own, silently
      // auto-resuming on the next boot a campaign the operator asked to stay
      // paused. The fault is still one more contact it reached, so it is
      // logged, not swallowed — without touching pauseReason.
      if (flags.pauseFlag) {
        log('warn', `${n} [${result.errorCode}] ${result.error}${result.hint ? ` — ${result.hint}` : ''}`
          + ' — the campaign is already paused, so nothing else changes.');
        continue;
      }
      flags.pauseFlag = true;
      S.phase = 'paused';
      S.pauseReason = `Campaign paused — ${result.hint || result.error} [${result.errorCode}]`;
      log('error', `${n} [${result.errorCode}] ${result.error} — campaign paused, nobody was skipped. Fix the cause, then press Resume.`);
      if (result.hint) log('error', `   ↳ ${result.hint}`);
      saveCampaignNow(); broadcast();
      continue;
    }
    // Recipient-level codes neither count nor break the run; a success or another code starts it again.
    if (result.ok) streak = { code: null, phones: new Set() };
    else if (!result.rateLimit && tripsBreaker(result.errorCode)) {
      if (streak.code !== result.errorCode) streak = { code: result.errorCode, phones: new Set() };
      streak.phones.add(contact.dialStr);
    }
    const tripped = streak.phones.size >= BREAKER_RUN ? streak.code : null;
    if (result.ok) {
      markWarmupDay();
      markMessaged(contact.dialStr);
      // One transaction for the queue stamp and the message row; the window left is Meta's accept before it commits.
      const early = recordCampaignSend({ runId, phone: contact.dialStr, wamid: result.messageId, name: contact.name,
                       body: renderBody(S.config.templateBody, result.params) ?? `[template: ${S.config.templateName}]`,
                       assetId: result.assetId });
      if (early) handleDeliveryFailure(early);   // its failure webhook beat this send's response
      // Re-read rather than a count plus one: the message row is already written,
      // and asking again is what keeps this line and the cap check reading the
      // same number — over the same window — even when a failure webhook landed
      // mid-send.
      log('success', `${n} accepted — ${capWindow() === '24h' ? 'last 24h' : 'today'}:${capCount()}/${cap ?? 'no cap'}`);
    } else if (result.skip) {
      // Not about this attempt: Meta could not deliver to the number (131026),
      // or it is the person's own choice, having turned our marketing off in
      // WhatsApp (131050, switched off as an opt-out). Retrying is never right,
      // and left enabled it burns a send slot on every run, forever. The other
      // skippable codes are about the moment, so they change nothing.
      suppressIfPermanent(contact.dialStr, result.errorCode, contact.name, n);
      // 131049 lands here: the per-person marketing cap is about the moment, so
      // it goes back on the queue rather than out of the run.
      if (!scheduleRetry(contact, c, result, n, runId)) {
        recordRecipientSkipped(runId, contact.dialStr, 'skipped', result.errorCode);
        log('warn', `${n} skipped — ${result.hint || result.error} [${result.errorCode}]`);
      }
    } else if (result.unknown) {
      // Meta may have sent it. Parked for the confirm window, never re-sent now; its status webhook settles the row.
      if (!scheduleRetry(contact, c, result, n, runId)) {
        // Nothing closed means Meta's report of an earlier try settled the row while this one was on the wire.
        if (recordRecipientSkipped(runId, contact.dialStr, 'failed', result.errorCode).changes) {
          log('error', `${n} ${who(contact)} — no answer from Meta and no tries left; reported, not re-sent [-2]`);
        } else log('info', `${n} ${who(contact)} — no answer from Meta, but an earlier try was confirmed sent; not sending again.`);
      }
      const early = claimHeldFor(runId, c.seq);
      if (early) handleDeliveryFailure(early);
    } else if (result.rateLimit) {
      // The account's limit, not this contact's: park the loop on them, row untouched, until Meta's time or rateWait's.
      if (flags.pauseFlag || flags.stopFlag) continue;   // a pause or Stop that landed mid-send wins
      const until = Date.now() + rateWait(rateParks, result.retryAfter);
      S.phase = 'paused';
      S.pauseReason = `Meta's rate limit for this account [${result.errorCode}] — sending resumes at ${istDateTime(until)}. Nobody was skipped.`;
      log('warn', `${n} ${S.pauseReason}`);
      saveCampaignNow(); broadcast();
      await sleepUntil(until);
      if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
      continue;   // the same contact, first
    } else if (result.transient && rateLimited.n < RATE_LIMIT_RETRIES) {
      // A request that never left, retried in place a few times; past the ceiling it falls through to the ladder.
      rateLimited = { key: rateKey, n: rateLimited.n + 1 };
      const what = 'Network problem';
      log('warn', `${what} — backing off ${Math.round(result.retryAfter / 1000)}s (${rateLimited.n} of ${RATE_LIMIT_RETRIES}). ${result.hint || result.error} [${result.errorCode}]`);
      // A Pause, a halt or a Stop that landed while this send was in flight
      // wins: painting "auto-resuming" over it promised a resume that never
      // comes — and over the operator's Pause, a reason other than USER_PAUSE
      // made the next boot resume it. The contact is still pending, so the
      // Resume that lifts the pause retries them first.
      if (flags.pauseFlag || flags.stopFlag) continue;
      S.phase = 'paused'; S.pauseReason = `${what} — auto-resuming`; broadcast();
      // Same reason as the daily cap above: Meta's retry-after is minutes, not
      // seconds, and a Stop must not wait it out.
      await sleepUntil(Date.now() + result.retryAfter);
      if (!flags.stopFlag && !flags.pauseFlag) { S.phase = 'running'; S.pauseReason = null; broadcast(); }
      continue; // retry same contact
    } else if (!scheduleRetry(contact, c, result, n, runId)) {
      // Not every permanent code arrives with result.skip set — Meta can return
      // one as a plain rejection — and a number nothing will ever deliver to has
      // to be switched off whichever branch learns it. No-op for every other code.
      suppressIfPermanent(contact.dialStr, result.errorCode, contact.name, n);
      // Recorded ONLY on the queue row. There is no counter to bump: the row is
      // what the dashboard counts, so a network blip that is about to be retried
      // cannot show up as a failure and a restart cannot forget one that is.
      recordRecipientSkipped(runId, contact.dialStr, 'failed', result.errorCode);
      S.failLog.push({ time: istDateTime(Date.now()), phone: contact.dialStr, name: contact.name, error: result.error, code: result.errorCode, hint: result.hint, attempts: (c.attempts || 0) + 1 });
      if (S.failLog.length > 50) S.failLog.shift();
      log('error', `${n} failed [${result.errorCode}] ${result.error}`);
      if (result.hint) log('error', `   ↳ ${result.hint}`);
    }
    // This contact's row is written; the pause lands before the next one is tried.
    if (tripped != null && !flags.stopFlag) { streak = { code: null, phones: new Set() }; breakerPause(tripped); }
    saveCampaign();   // debounced — only pacing state; the queue is already on disk
    broadcast();
    if (!flags.pauseFlag && !flags.stopFlag && nextPending(runId)) {
      await sleep(S.config.delaySec * 1000);
    }
  }
  flags.running = false;
}

// ── Restart recovery ───────────────────────────────────────────────────────────
// A campaign interrupted mid-flight resumes on its own, and the point it
// resumes at is a QUERY over what was actually sent — not a counter that a
// crash can leave ahead of reality. The queue stamp and the message row commit
// together, so the worst case is a crash between Meta's accept and that commit:
// the row still reads pending for a send that did go out — one duplicate. The old failure mode was the
// opposite and far worse: an index too high silently skipped people, and
// nothing downstream could tell.
//
// The grace period gives the network and Meta's API time to come back first.
// It is a parameter below only so test.js can drive the timer without waiting
// ten real seconds; server.js always takes the default.
const RESUME_GRACE_MS = 10000;

function resumeIfInterrupted({ graceMs = RESUME_GRACE_MS } = {}) {
  const saved = loadCampaign();
  if (!saved) return;
  const p = progressForRun(S.currentRunId);
  // A run the operator stopped has nothing left to resume — its queue was closed
  // out — but the stamp is asked as well as the count, because a campaign.json
  // that missed the Stop's own write (a crash in the gap) would otherwise be
  // the one thing deciding whether people the operator chose not to message get
  // messaged. A restart never undoes a Stop.
  if (runStopped(S.currentRunId)) {
    if (S.phase !== 'idle') { S.phase = 'idle'; S.pauseReason = null; }
    log('info', `Campaign restored — it was stopped, so nothing resumes`);
    return;
  }
  // 'waiting' resumes exactly like 'running': the backoff deadline is a column
  // on the queue row, so the wait carries on across the restart by itself — the
  // loop simply re-derives how long is left.
  //
  // 'paused' resumes too, unless the operator is the one who paused it. Every
  // other pause is the loop's own — the daily cap, a rate limit, quiet hours —
  // and each of them re-derives its condition on the next iteration, so
  // resuming costs nothing and NOT resuming was a trap: the run sat at 'paused'
  // with no loop behind it, and 'paused' is in ACTIVE_PHASES, so
  // campaignBlocker() then refused every Start and every CSV upload with "a
  // campaign is paused part-way through" until someone thought to press Stop.
  //
  // A campaign.json written BEFORE this field existed carries no pauseReason at
  // all, and the truthiness check is what makes that case fail closed: the first
  // boot after upgrading must not restart a campaign the operator had paused on
  // purpose, just because the file cannot say who paused it. Every file written
  // from now on carries the field, so this only ever applies once.
  // The breaker's pause waits for the operator across a restart: resuming it would spend five more contacts on the same fault.
  if (saved.phase === 'paused' && String(saved.pauseReason || '').startsWith(BREAKER_REASON) && p.pending > 0) {
    flags.pauseFlag = true;   // so Resume, which accepts a flag-held pause, still works after the restart
    log('warn', `Campaign restored — still paused: ${saved.pauseReason}`);
    return;
  }
  const autoResumable = saved.phase === 'paused'
    && !!saved.pauseReason && saved.pauseReason !== USER_PAUSE;
  if (!(['running', 'waiting'].includes(saved.phase) || autoResumable) || p.pending <= 0) {
    log('info', `Campaign restored — ${p.attempted}/${p.total} tried, phase ${S.phase}`);
    return;
  }
  // The exact sentence, kept: it is how the timer below knows nobody has acted
  // on the announcement since.
  const graceReason = `Server restarted — resuming ${p.pending} remaining contacts in ${graceMs / 1000}s`;
  S.phase       = 'paused';
  S.pauseReason = graceReason;
  // A restart during the night: the loop will park until 05:00 the moment the
  // grace ends, so say so from the first second rather than show a plain
  // "Paused" with a Resume the server refuses. startLoop clears it.
  const gate = deferIfQuiet(Date.now());
  S.nightPauseUntil = gate > Date.now() ? gate : null;
  // Attempted, not sent + skipped: the webhook ladder un-stamps a requeued
  // contact out of `sent`, so that sum read "5/9" on a run where all nine had
  // been tried — the loop seeming to start over.
  log('warn', `Campaign was interrupted at ${p.attempted}/${p.total} tried — auto-resuming in ${graceMs / 1000}s`);
  setTimeout(async () => {
    // Stop, Pause and Reset each change the phase or the reason, and an operator
    // who answers the "resuming in 10s" banner with one of them meant it.
    // Resuming anyway erased the command — startLoop() clears both flags — and
    // sent a campaign the operator had just ended. Nothing resurrects a
    // campaign the operator ended: that rule binds this timer exactly as it
    // binds the webhook ladder. `flags.running` covers anything that already
    // started a loop in the window, so this can never put a second one on the
    // queue.
    const untouched = () => S.phase === 'paused' && S.pauseReason === graceReason && !flags.running;
    if (!untouched()) return;
    await refreshQuality();   // the rating may have changed while the server was down, and it sets today's rung
    // A header file lost while the server was down parks the run here, with Resume, instead of in the first contact's send.
    const fault = await headerPreflight();
    if (!untouched()) return;
    if (fault) {
      flags.pauseFlag = true;
      S.pauseReason = `Campaign paused — ${fault} Then press Resume.`;
      log('error', S.pauseReason);
      saveCampaignNow(); broadcast();
      return;
    }
    S.phase = 'running'; S.pauseReason = null;
    log('info', `Auto-resumed — ${progressForRun(S.currentRunId).pending} contacts left`);
    broadcast();
    startLoop();
  }, graceMs).unref();
}

// Open a run and stage its queue in one step, so no caller can create one
// without the other. `disabled` rows are written rather than omitted: the skip
// report's whole job is saying who was not messaged and why, and a row that
// was never inserted cannot say anything.
function stageRun(contacts, label = S.config.templateName) {
  // Staging over a run that was itself only staged discards it — otherwise its
  // untouched rows survive as a run nothing points at and the Dashboard's
  // stranded-contacts banner reports people who were never in a campaign.
  // A run the loop has walked at all is kept: that is history.
  discardUnstartedRun(S.currentRunId);
  const runId = startRun(label);
  buildRun(runId, contacts, phone => (isDisabled(phone) ? 'disabled' : null));
  return runId;
}

module.exports = {
  CONTACT_FIELDS, buildParams, missingParams, missingExtras, paramSet, testSendBlocker, TEST_SENDS_PER_HOUR, snapshotRunParams, sendTemplate, stageRun, suppressIfPermanent,
  startLoop, sleepUntil, saveCampaign, saveCampaignNow, clearCampaignFile, loadCampaign, resumeIfInterrupted,
  campaignActive, campaignBlocker, scheduleRetry, handleDeliveryFailure, RETRY_BACKOFF_MS,
  RETRY_LADDERS, backoffFor, MAX_RETRIES_TOTAL, ladderPosition,
  USER_PAUSE, RATE_LIMIT_RETRIES, BACKOFF, rateWait, refreshQuality, headerPreflight, forgetHeaderFaults,
};
