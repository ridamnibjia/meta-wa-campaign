'use strict';
const express = require('express');
const { CFG, LIMITS, PRICES } = require('../config');
const { S, log, campaignActive } = require('../state');
const { getAsset } = require('../services/media');
const { buildState, broadcast } = require('../services/status');
const { fetchAccountInfo } = require('../services/graph');
const { CONTACT_FIELDS, USER_PAUSE, snapshotRunParams, paramSet } = require('../services/campaign');
const { runParams } = require('../services/messages');
const { W, saveWarmup, warmupCap, warmupStep, graduated, adoptQuality } = require('../services/warmup');
const { missingParams, saveCampaignNow } = require('../services/campaign');
const { parseRetryCount, RETRY_COUNT_MAX } = require('../lib/errors');
const diagnostics = require('../services/diagnostics');
const { replayUnprocessed } = require('../services/ingest');
const { templateLocked } = require('../services/templates');
const { normalizePhone, canonicalPhone, isBsuid } = require('../lib/phone');
const forward = require('../services/forward');
const { confirmPassword } = require('../middleware/auth');
const { parseRemindMins, REMIND_MAX_MINS } = forward;

const router = express.Router();

router.post('/config', (req, res) => {
  const { phoneNumberId, accessToken, wabaId, templateName, templateLanguage,
          templateCategory, delaySec, dailyCap, prices } = req.body;
  // A campaign reads S.config.templateName/templateLanguage on every send, so
  // switching either while one is running sends the rest of the list a
  // different message. templateLocked is vacuously null when neither field is
  // present (a request that only touches, say, dailyCap), so this is safe to
  // call unconditionally. Checked FIRST, before anything below is written —
  // spec 6.1 is "a refused request mutates nothing", and accessToken/
  // phoneNumberId/wabaId used to be assigned above this check, so a request
  // refused for its template half had already landed its credential half.
  const templateLockMsg = templateLocked(templateName, templateLanguage);
  if (templateLockMsg) return res.json({ ok: false, error: templateLockMsg });
  // The attachment is locked the same way, for the same reason. sendTemplate
  // reads S.config.headerAssetId on every send, so changing it mid-campaign
  // sends the rest of the list a different file — and History, which counts
  // the files actually sent, would show one campaign as two. Running, waiting
  // or paused: a paused campaign resumes with whatever is picked. Before
  // anything is written, like the template check above. Re-sending the same
  // pick is not a change and passes.
  // The retry counts (Settings › Retries). Validated together and up front, so a
  // refused request writes nothing: Number(), a whole number, 0–10, and
  // anything else is refused with the range — never coerced, because every
  // coercion here spends money ("abc" → 0 retries, 2.7 → 2, 99 → 99 attempts at
  // a capped person Meta has told us to leave alone). Blank is "not sent", the
  // way the other fields treat it. Allowed mid-campaign: each contact's NEXT
  // failure is ladder-checked against these, and deadlines already stored are
  // left as they are.
  const counts = {};
  for (const [key, what] of [['retriesDefault', 'Retries for ordinary failures'],
                             ['retries131049', 'Retries for Meta\'s per-person marketing limit (131049)']]) {
    // Absent is "not sent". PRESENT but blank is a mistake, and skipping it
    // flashed "Retries saved" over an unchanged value — refused like any other.
    if (!(key in req.body)) continue;
    const n = parseRetryCount(req.body[key]);
    if (n === null) {
      return res.json({ ok: false, error: `${what} must be a whole number from 0 to ${RETRY_COUNT_MAX}. Use 0 to never retry them.` });
    }
    counts[key] = n;
  }

  // Forwarding: typed input is read like a CSV cell, but the stored value sent back is kept, never re-guessed (B1).
  const fwd = {};
  if ('forwardTo' in req.body) {
    const raw = String(req.body.forwardTo ?? '').trim();
    if (raw === '') fwd.forwardTo = '';
    else {
      const n = isBsuid(raw) ? null
        : S.config.forwardTo && canonicalPhone(raw) === S.config.forwardTo ? S.config.forwardTo : normalizePhone(raw);
      if (!n) return res.json({ ok: false, error: 'Forwarding number is not a phone number WhatsApp can reach. Type it with its country code, e.g. +91 98xxx xxxxx.' });
      fwd.forwardTo = n;
    }
  }
  if ('forwardRemindMins' in req.body) {
    const n = parseRemindMins(req.body.forwardRemindMins);
    if (n === null) return res.json({ ok: false, error: `Reminder must be a whole number of minutes from 0 to ${REMIND_MAX_MINS}. Use 0 for no reminder.` });
    fwd.forwardRemindMins = n;
  }
  if ('forwardEnabled' in req.body) {
    if (typeof req.body.forwardEnabled !== 'boolean') return res.json({ ok: false, error: 'Forwarding on/off must be true or false.' });
    fwd.forwardEnabled = req.body.forwardEnabled;
  }
  const nextTo = 'forwardTo' in fwd ? fwd.forwardTo : S.config.forwardTo;
  const nextOn = 'forwardEnabled' in fwd ? fwd.forwardEnabled : S.config.forwardEnabled;
  if (nextOn && !nextTo) return res.json({ ok: false, error: 'Add the number to forward to before turning forwarding on.' });

  if ('headerAssetId' in req.body && campaignActive()) {
    const next = req.body.headerAssetId ? Number(req.body.headerAssetId) : null;
    const now  = S.config.headerAssetId ?? null;
    if (next !== now) {
      const name = now != null ? getAsset(now)?.filename : null;
      return res.json({ ok: false, error: name
        ? `A campaign is sending with “${name}” attached right now — stop it before changing the attachment.`
        : 'A campaign is sending right now — stop it before changing the attachment.' });
    }
  }
  // Where and how every remaining send goes: the number, the Marketing Messages switch, the category.
  if (campaignActive()) {
    const changes = [
      phoneNumberId && phoneNumberId !== CFG.phoneNumberId && 'the Phone Number ID',
      typeof req.body.mmLite === 'boolean' && req.body.mmLite !== !!S.config.mmLite && 'the Marketing Messages API switch',
      templateCategory && templateCategory !== S.config.templateCategory && 'the template category',
    ].filter(Boolean);
    if (changes.length) return res.json({ ok: false, error: `A campaign is sending right now — stop it before changing ${changes.join(' or ')}.` });
  }
  // Validated before anything is written; an hour is the ceiling, past which a campaign never visibly moves.
  const hasDelay = delaySec !== undefined && delaySec !== null && String(delaySec).trim() !== '';
  const delayN = hasDelay ? Number(String(delaySec).trim()) : null;
  if (hasDelay && !(Number.isInteger(delayN) && delayN >= 1 && delayN <= 3600)) {
    return res.json({ ok: false, error: 'Delay between sends must be a whole number of seconds from 1 to 3600 (one hour).' });
  }
  // Checked here, before the first write below, so a refused cap cannot follow a credential that already landed.
  const hasCap = dailyCap !== undefined && dailyCap !== null && String(dailyCap).trim() !== '';
  const capN = hasCap ? Number(String(dailyCap).trim()) : null;
  if (hasCap && !(Number.isInteger(capN) && capN >= 0)) {
    return res.json({ ok: false, error: 'Daily cap must be a whole number. Use 0 for no cap of your own.' });
  }
  // A change that swaps credentials or redirects messages needs the password again, so a stolen session cannot make it (C9).
  const guarded = [
    accessToken && accessToken !== CFG.accessToken && 'the access token',
    phoneNumberId && phoneNumberId !== CFG.phoneNumberId && 'the Phone Number ID',
    wabaId && wabaId !== CFG.wabaId && 'the WABA ID',
    fwd.forwardTo && fwd.forwardTo !== S.config.forwardTo && 'the forwarding number',
  ].filter(Boolean);
  if (guarded.length) {
    const c = confirmPassword(req, guarded.join(' and '));
    if (!c.ok) return res.status(c.status).json({ ok: false, error: c.error, needsPassword: !!c.needsPassword, authRequired: !!c.authRequired });
  }
  if (phoneNumberId)    CFG.phoneNumberId    = phoneNumberId;
  if (accessToken)      CFG.accessToken      = accessToken;
  if (wabaId)           CFG.wabaId           = wabaId;
  if (templateName)     { CFG.templateName     = templateName;     S.config.templateName     = templateName; }
  if (templateLanguage) { CFG.templateLanguage = templateLanguage; S.config.templateLanguage = templateLanguage; }
  if (templateCategory) { CFG.templateCategory = templateCategory; S.config.templateCategory = templateCategory; }
  // parseInt is not a validator: "abc" became no delay or no cap, both towards MORE sending, so both are refused above.
  if (hasDelay) S.config.delaySec = delayN;
  // 0 is a legitimate value and means "no cap of mine"; `if (dailyCap)` could not express it.
  if (hasCap) S.config.dailyCap = capN;

  // After every refusal above, so a request refused for its delay or its cap
  // has not already changed the retries.
  Object.assign(S.config, counts);
  if (Object.keys(fwd).length) {
    // The moment it went from off to on: a redelivered message older than
    // this is history and is not forwarded (services/forward.js:enqueue).
    if (fwd.forwardEnabled && !S.config.forwardEnabled) fwd.forwardEnabledAt = Date.now();
    // Only a new number or a flipped switch is a fresh start: re-saving the
    // same settings must not lift a window Meta just refused, which would
    // spend a probe send to be told the same thing.
    const fresh = ('forwardTo' in fwd && fwd.forwardTo !== S.config.forwardTo)
      || ('forwardEnabled' in fwd && fwd.forwardEnabled !== S.config.forwardEnabled);
    Object.assign(S.config, fwd);
    log('info', S.config.forwardEnabled
      ? `Forwarding ON — every new inbound message is copied to +${S.config.forwardTo}`
        + (S.config.forwardRemindMins ? `, reminder ${S.config.forwardRemindMins} min before the window closes` : ', no reminder')
      : 'Forwarding OFF — new inbound messages are not copied');
    // A number or a switch just changed: a fresh start for the window latch
    // and the stop reason, and anything waiting may now be sendable.
    if (fresh) forward.settingsChanged(); else forward.kick();
  }

  // Boolean, checked by type: a checkbox posts true or false and nothing else
  // may flip where marketing sends are routed.
  if (typeof req.body.mmLite === 'boolean') S.config.mmLite = req.body.mmLite;

  // Checked with `in` rather than truthiness so null can clear it. The
  // template's own approval example is restored on the next adoptTemplate, so
  // clearing is never destructive.
  if ('headerAssetId' in req.body) {
    S.config.headerAssetId = req.body.headerAssetId ? Number(req.body.headerAssetId) : null;
  }

  // Session-only rate overrides. The .env values are the defaults every restart
  // returns to — nothing here writes to disk, matching how credentials behave.
  if (prices && typeof prices === 'object') {
    for (const k of ['MARKETING', 'UTILITY', 'AUTHENTICATION']) {
      // Blank is skipped, the same way dailyCap above treats it: an untouched
      // empty form field serialises as '', and Number('') is 0 — a valid price
      // this loop would otherwise adopt, silently zeroing every spend figure.
      const raw = prices[k];
      if (raw === undefined || raw === null || String(raw).trim() === '') continue;
      const v = Number(raw);
      if (Number.isFinite(v) && v >= 0) PRICES[k] = v;
    }
    if (typeof prices.currency === 'string' && prices.currency.trim()) {
      PRICES.currency = prices.currency.trim().slice(0, 4);
    }
    log('info', `Pricing updated — marketing ${PRICES.currency}${PRICES.MARKETING} per delivered message`);
  }

  // Persisted now rather than at the campaign's next save: S.config lives in
  // campaign.json, and a setting that only reached the disk once a campaign
  // happened to save would be lost by a restart in between.
  if (Object.keys(counts).length) {
    log('info', `Retries set — ordinary failures ${S.config.retriesDefault}× three hours apart, `
      + `131049 ${S.config.retries131049}× a day apart. Applies from each contact's next failure.`);
  }
  saveCampaignNow();
  broadcast();
  // The IDs (never the token) go back so the form re-seeds from what was saved, not the sign-in copy.
  res.json({ ok: true, configured: !!(CFG.phoneNumberId && CFG.accessToken), phoneNumberId: CFG.phoneNumberId, wabaId: CFG.wabaId });
});

// Set what goes into each {{n}} for this campaign. Values are validated here and
// sanitized again at send time, since this endpoint is the trust boundary for
// text that ends up in a message to a real customer.
// Locked while a campaign is live; the operator's own Pause is the one door, and that edit re-snapshots the run.
router.post('/params', (req, res) => {
  const incoming = req.body?.paramValues;
  if (!Array.isArray(incoming)) return res.json({ ok: false, error: 'paramValues must be an array' });
  const operatorPaused = S.phase === 'paused' && S.pauseReason === USER_PAUSE;
  if (campaignActive() && !operatorPaused) {
    return res.json({ ok: false, error: 'A campaign is sending with these values right now. Pause it to change them, or stop it first.' });
  }
  const was = runParams(S.currentRunId) ?? paramSet();

  S.config.paramValues = Array.from({ length: (S.config.paramCount || 0) + (S.config.extraSlots || []).length }, (_, i) => {
    const p = incoming[i] || {};
    const source = CONTACT_FIELDS.includes(p.source) ? p.source : 'fixed';
    return { source, value: source === 'fixed' ? String(p.value ?? '').slice(0, LIMITS.paramValue) : '' };
  });
  if (operatorPaused) snapshotRunParams(S.currentRunId, was);
  saveCampaignNow();
  broadcast();
  res.json({ ok: true, paramValues: S.config.paramValues, missing: missingParams() });
});

router.get('/account-info', async (req, res) => {
  try {
    const info = await fetchAccountInfo();
    adoptQuality(info.qualityRating);   // 'UNKNOWN' is shown, never adopted — it would lift a held rung
    res.json(info);
  } catch (e) { res.json({ error: e.message }); }
});

router.post('/warmup', (req, res) => {
  if (typeof req.body.enabled === 'boolean') { W.enabled = req.body.enabled; saveWarmup(); }
  broadcast();
  res.json({ ok: true, enabled: W.enabled, cap: warmupCap(), step: warmupStep(),
             daysSent: W.days.length, graduated: graduated() });
});

// ── Diagnostics ────────────────────────────────────────────────────────────────
router.get('/diagnostics', (req, res) => {
  try { res.json(diagnostics.snapshot()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// The only state-changing thing on that page. Replay is idempotent by
// construction — messages dedupes on its primary key, applyStatus only moves a
// status forward, and disable() is a no-op when the contact is already off for
// that reason — so pressing it twice costs nothing but a little work.
router.post('/diagnostics/replay', (req, res) => {
  const r = replayUnprocessed({ limit: req.body?.limit });
  broadcast();
  res.json({ ok: true, ...r });
});

// The Settings › Forwarding card's live line: is the mirror's window open, until
// when, and how much is waiting. Its own endpoint rather than a field on
// buildState(), which runs once per message sent and has no business counting
// a queue only one card reads.
router.get('/forwarding', (req, res) => res.json(forward.status()));

router.get('/state',   (req, res) => res.json(buildState()));
router.get('/logs',    (req, res) => res.json(S.logs));
router.get('/faillog', (req, res) => res.json(S.failLog));

module.exports = router;
