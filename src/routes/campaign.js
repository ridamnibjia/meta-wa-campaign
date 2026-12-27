'use strict';
const express = require('express');
const { CFG } = require('../config');
const { S, flags, retryCounts, log } = require('../state');
const { broadcast } = require('../services/status');
const { isDisabled, markMessaged, getRow } = require('../services/contacts');
const { W, effectiveCap, graduated, capWindow, warmupDay, adoptQuality } = require('../services/warmup');
const { recordOutbound, progressForRun, skippedForRun, listRuns, runDetail,
        closeOutRun, runStopped, runWalked, discardUnstartedRun,
        restampRun, runTemplate, usUntriedCount } = require('../services/messages');
const { normalizePhone, displayId } = require('../lib/phone');
const { validateTemplate, adoptTemplate, renderBody } = require('../services/templates');
const { fetchAccountInfo } = require('../services/graph');
const { getAsset } = require('../services/media');
const { skipDisposition, explainFor, usMarketingPause, retryPosition, retryReason, retryExplanation } = require('../lib/errors');
const { istDateTime } = require('../lib/schedule');
const {
  sendTemplate, missingParams, missingExtras, startLoop, saveCampaignNow, clearCampaignFile,
  campaignBlocker, campaignActive, suppressIfPermanent, USER_PAUSE,
  handleDeliveryFailure, snapshotRunParams, testSendBlocker, headerPreflight, forgetHeaderFaults,
} = require('../services/campaign');

const router = express.Router();

// Fire the active template at a few numbers right now, outside the campaign loop but inside the cap in force,
// to confirm delivered/read webhooks arrive before committing a whole list to it.
router.post('/test-send', async (req, res) => {
  const raw = [].concat(req.body.numbers || []).slice(0, 5);
  if (!raw.length) return res.json({ ok: false, error: 'Give at least one number' });
  if (!CFG.accessToken || !CFG.phoneNumberId) return res.json({ ok: false, error: 'Credentials not configured' });
  const blocked = testSendBlocker();
  if (blocked) return res.json({ ok: false, error: blocked });

  const check = await validateTemplate(S.config.templateName).catch(e => ({ error: e.message }));
  // The language travels with the name, exactly as in /start: of two language
  // variants of one template, a test send must adopt the one the operator chose
  // rather than whichever Meta lists first — or testing would switch the
  // campaign's language under them.
  adoptTemplate(S.config.templateName, check, S.config.templateLanguage);
  if (check.error) return res.json({ ok: false, error: `Could not verify template: ${check.error}` });
  if (S.config.templateStatus !== 'APPROVED') {
    return res.json({ ok: false, error: `Template "${S.config.templateName}" is ${S.config.templateStatus || 'not found'} — only APPROVED templates can be sent` });
  }
  // Same door, same refusal as /start: a body with a slot this app cannot fill.
  if (S.config.templateUnsupported) return res.json({ ok: false, error: S.config.templateUnsupported });
  // Same guard as /start: a media-header template sent with no file attached
  // fails at Meta with a code the operator has to look up. Refuse it here with
  // the fix instead.
  if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(S.config.headerFormat) && !S.config.headerAssetId) {
    return res.json({ ok: false, error: 'This template has a media header — choose the file to send in step 2, then test again.' });
  }
  // A blank link suffix or header would go out as the fallback word "there".
  const blank = [...missingParams().map(n => `{{${n}}}`), ...missingExtras()];
  if (blank.length) return res.json({ ok: false, error: `Fill in a value for ${blank.join(', ')} before sending` });

  const results = [];
  for (const n of raw) {
    const dialStr = normalizePhone(n);
    if (!dialStr) { results.push({ input: n, ok: false, error: 'Not a valid phone number' }); continue; }
    // A disabled contact is disabled even when you are only testing.
    if (isDisabled(dialStr)) {
      const why = getRow(dialStr)?.disabled_reason || 'disabled';
      results.push({ input: n, dialStr, ok: false,
        error: why === 'opt_out' ? 'This number has opted out' : `This contact is disabled (${why})` });
      continue;
    }
    // Asked again per number: five numbers can fill the last slots of a cap or of the hour.
    const full = testSendBlocker();
    if (full) { results.push({ input: n, dialStr, ok: false, error: full }); continue; }
    const contact = { name: req.body.name || 'there', phone: n, dialStr };
    log('info', `test send → ${displayId(dialStr)}`);
    const r = await sendTemplate(contact);
    if (r.ok) {
      // Stamped with the current run and counted by the cap, but flagged `test`: not a warm-up sending day (A9).
      markMessaged(dialStr);
      const early = recordOutbound({ wamid: r.messageId, waId: dialStr, name: contact.name,
                       body: renderBody(S.config.templateBody, r.params)
                             ?? `[template: ${S.config.templateName}]`,
                       runId: S.currentRunId, assetId: r.assetId, test: true });
      if (early) handleDeliveryFailure(early);   // its failure webhook beat this send's response
      log('success', `test send accepted — ${displayId(dialStr)}`);
    } else {
      log('error', `test send failed — ${displayId(dialStr)} [${r.errorCode}] ${r.error}`);
      if (r.hint) log('error', `   ↳ ${r.hint}`);
      // A test send is the cheapest place to learn that Meta cannot deliver to a number,
      // and the campaign loop already acts on it. Not doing the same here meant
      // the operator had to be told twice before the contact was switched off.
      suppressIfPermanent(dialStr, r.errorCode, contact.name);
    }
    results.push({ input: n, dialStr, ok: !!r.ok, error: r.error || null, hint: r.hint || null });
  }
  broadcast();
  res.json({ ok: results.some(r => r.ok), results });
});

router.post('/start', async (req, res) => {
  // One campaign at a time, checked before anything else. On the server rather
  // than only in the UI: a second tab, a stale page or a curl is otherwise
  // enough to start a second walk over the same queue, and two loops sharing
  // one run means duplicate sends to whoever they both reach.
  //
  // First, ahead of the credential checks, because it is the more useful answer
  // when both are true — "your campaign is still going" is what the operator
  // needs to hear, not a config note about a server that is evidently sending.
  const blocked = campaignBlocker();
  if (blocked) return res.json({ ok: false, error: blocked });
  if (!CFG.phoneNumberId) return res.json({ ok: false, error: 'Phone Number ID not configured' });
  if (!CFG.accessToken)   return res.json({ ok: false, error: 'Access Token not configured' });
  // The run every check below is about, read once before the awaits — the same
  // capture-before-await rule the loop follows for S.currentRunId.
  const runId  = S.currentRunId;
  const staged = progressForRun(runId);
  if (!staged.total) return res.json({ ok: false, error: 'Upload a CSV first' });
  // Stop is final, and Start is not a way round it. Pause is the "carry on
  // later" control; a stopped list is history, and the people it left are
  // named in it. Ahead of the pending check so the sentence says WHY.
  const stopped = runStopped(runId);
  if (stopped) {
    return res.json({ ok: false, error: `This campaign was stopped on ${istDateTime(stopped.at)} — a stopped campaign does not continue. Upload a list to start a new one.` });
  }
  // A run that has already sent is history for the template it sent. Carrying
  // it on with a different one would split one campaign across two messages,
  // and History could only name one of them. Rare now that Stop is final —
  // a paused run is resumed, not started — but an idle run with people left on
  // it can still exist, and it must not change what it is mid-list.
  if (runWalked(runId)) {
    const was = runTemplate(runId);
    const differs = was?.name && (was.name !== S.config.templateName
      || (was.language && S.config.templateLanguage && was.language !== S.config.templateLanguage));
    if (differs) {
      return res.json({ ok: false, error: `This campaign was started with ${was.name}${was.language ? ` (${was.language})` : ''} — switch back to ${was.name} to continue it, or upload the list again to send ${S.config.templateName}.` });
    }
  }
  if (!staged.pending) return res.json({ ok: false, error: 'Every contact in this run has already been attempted. Upload a CSV to start a new one.' });

  // Re-check with Meta rather than trusting the client. A stale browser tab
  // could otherwise launch a campaign against a template that was since rejected.
  try {
    const r = await validateTemplate(S.config.templateName);
    // The selected language, so of two variants of one name the one the
    // operator picked is the one adopted — not whichever Meta lists first.
    adoptTemplate(S.config.templateName, r, S.config.templateLanguage);
    if (r.error) return res.json({ ok: false, error: `Could not verify template: ${r.error}` });
    if (S.config.templateStatus !== 'APPROVED') {
      return res.json({ ok: false, error: `Template "${S.config.templateName}" is ${S.config.templateStatus || 'not found'} — only APPROVED templates can be sent` });
    }
  } catch (e) {
    return res.json({ ok: false, error: `Could not verify template: ${e.message}` });
  }

  // A template this app cannot fill — named {{first_name}} variables, which
  // adoptTemplate has just re-read from Meta's copy (contract C6). Every contact
  // would fail at Meta on the slot nobody can fill, so refuse with the sentence
  // that names the fix. Checked after the adopt, so it is today's verdict.
  if (S.config.templateUnsupported) return res.json({ ok: false, error: S.config.templateUnsupported });

  // A media-header template with no file chosen would go out with no header
  // component at all, and Meta refuses that per contact — a whole run of
  // identical failures. The UI blocks this too, but the server is the one that
  // counts, and adoptTemplate above has just refreshed both fields.
  if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(S.config.headerFormat) && !S.config.headerAssetId) {
    return res.json({ ok: false, error: 'This template has a media header — choose the file to send in step 2, then start again.' });
  }

  // adoptTemplate just resized the slots from Meta's current copy of the body,
  // so an empty one here means the template really does have a variable nobody
  // filled in — not a stale count from a previously selected template.
  const missing = [...missingParams().map(n => `{{${n}}}`), ...missingExtras()];
  if (missing.length) {
    return res.json({ ok: false, error: `Fill in a value for ${missing.join(', ')} before sending` });
  }

  // Quality gates the warm-up climb, so read it fresh rather than trusting a
  // value cached from whenever the dashboard last loaded — adopted only if it
  // is a real rating: 'UNKNOWN' would lift a held rung (warmup.js:adoptQuality).
  const info = await fetchAccountInfo().catch(() => ({}));
  adoptQuality(info.qualityRating);
  // The file is uploaded (or its media id confirmed) now, so a missing or refused one is a sentence here, not a halt later.
  const headerFault = await headerPreflight();
  if (headerFault) return res.json({ ok: false, error: `${headerFault} Then press Start again.` });

  // Two awaits above, and no loop is running during them, so a CSV upload in
  // another tab passes its own campaignBlocker() here and stages a new run.
  // Starting now would send THAT list — with no Start pressed for it and none of
  // the checks above made against it. Refused rather than restarted: the
  // operator has not seen the list that is now staged.
  if (S.currentRunId !== runId) {
    return res.json({ ok: false, error: 'The staged list changed while starting — check it and press Start again.' });
  }
  // The header was checked before those awaits, and nothing holds the file
  // while no campaign is live (media.js:busyNow) — a delete in that window
  // would be silently nulled by restampRun's pickedHeader(), and a
  // media-header template would go out headerless and be refused for every
  // contact. Asked again, here, with the fix named.
  if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(S.config.headerFormat)) {
    const a = S.config.headerAssetId != null ? getAsset(S.config.headerAssetId) : null;
    if (!a || a.deleted_at) {
      return res.json({ ok: false, error: 'The file chosen for this template\'s header was deleted while starting — choose a file in step 2, then start again.' });
    }
  }
  // The same window lets a second Start through: another tab's Start passed the
  // same blocker and launched the loop — which may already have parked, or been
  // paused by the operator — and carrying on here wiped the log, cleared
  // pauseFlag and painted 'running' over that park. Asked again, with the
  // blocker's own sentence.
  const busy = campaignBlocker();
  if (busy) return res.json({ ok: false, error: busy });

  // The queue was staged at upload and is NOT rebuilt here. Rebuilding would
  // reset every wamid, and /start after a pause would re-send to everyone who
  // had already received the message.
  // No failure counter to clear — the queue rows are the count now, and a Start
  // must not appear to erase failures that really happened.
  S.failLog = []; S.logs = [];
  forgetHeaderFaults();
  // The first Start is when the campaign's identity is decided, not the upload:
  // History names what was sent (messages.js:restampRun). A no-op once walked.
  restampRun(runId);
  // The values the loop will send; nothing but an operator-paused edit changes them from here.
  snapshotRunParams(runId);
  // `running` is NOT cleared here. It means "a loop is executing" and only the
  // loop may set it — clearing it from a route was what let startLoop() spawn a
  // second walk over one queue while the first was still inside an await.
  flags.stopFlag = false; flags.pauseFlag = false;
  S.phase = 'running'; S.pauseReason = null; saveCampaignNow(); broadcast();
  const cap = effectiveCap();
  if (W.enabled && !graduated()) {
    // "In any 24 hours", because that is how the loop counts the rung: Meta's
    // window is rolling, and a count that reset at midnight let two days' rungs
    // into one of them. A lower cap of your own is a daily number and says so.
    log('info', capWindow() === '24h'
      ? `Warm-up on — day ${warmupDay()}: at most ${cap} people in any 24 hours`
      : `Warm-up on — day ${warmupDay()}, but your own cap of ${cap} a day is lower, so it applies instead`);
  } else {
    log('info', cap === null
      ? `No daily cap — this number has ${W.enabled ? 'finished its warm-up' : 'warm-up switched off'} and no cap of your own is set, so Meta's messaging tier is the only limit`
      : `Warm-up complete — today's ceiling is your own cap of ${cap}`);
  }
  // Said before the first send, not discovered in the report: these sends will come back refused.
  const us = S.config.templateCategory === 'MARKETING' ? usUntriedCount(runId) : 0;
  if (us) log('warn', `${us} contact${us === 1 ? ' has a US number' : 's have US numbers'} — Meta does not deliver marketing templates to US numbers, so ${us === 1 ? 'it' : 'they'} will come back refused (131049) and will not be retried. Genuine utility messages and your replies still reach them.`);
  startLoop();
  res.json({ ok: true });
});

// USER_PAUSE, not a literal: this exact string is what resumeIfInterrupted reads
// on the next boot to tell an operator's pause from one the loop gave itself.
// Only a live campaign pauses: a "paused" idle run is a pause the next boot would try to honour.
router.post('/pause',  (req, res) => {
  if (!campaignActive()) return res.json({ ok: false, error: 'No campaign is sending, so there is nothing to pause.' });
  flags.pauseFlag = true;  S.phase = 'paused'; S.pauseReason = USER_PAUSE; saveCampaignNow(); broadcast(); log('info', 'Paused'); res.json({ ok: true });
});
router.post('/resume', (req, res) => {
  // Only a pause resumes: on an idle run this started the loop without one of the checks Start makes.
  if (S.phase !== 'paused') {
    return res.json({ ok: false, error: S.phase === 'idle' || S.phase === 'done'
      ? 'Nothing is paused — press Start to send this list.' : 'Nothing is paused — the campaign is already sending.' });
  }
  // A pause the loop gave itself — daily cap, quiet hours, rate limit — is a
  // condition Resume cannot beat: the loop is asleep in sleepUntil(), which
  // only wakes on stop/pause flags, so flipping the phase here painted
  // "Sending" over hours of silence and deleted the one sentence (pauseReason)
  // that explained it. Refuse with that sentence instead. Only the operator's
  // own pause (USER_PAUSE) is theirs to resume.
  // A halt pause is the exception: the loop parks itself on an account- or
  // template-level failure with pauseFlag SET, exactly like the operator's own
  // pause, so it is awake and listening — and Resume is how the operator says
  // "I fixed it, try again". The flag is the test: the loop's sleepUntil pauses
  // (cap, quiet hours, rate limit) never set it.
  if (S.phase === 'paused' && S.pauseReason && S.pauseReason !== USER_PAUSE && !flags.pauseFlag) {
    return res.json({ ok: false, error: S.pauseReason });
  }
  // Stop is final, and Resume is no more a way round it than Start is.
  const stopped = runStopped(S.currentRunId);
  if (stopped) {
    return res.json({ ok: false, error: `This campaign was stopped on ${istDateTime(stopped.at)} — a stopped campaign does not continue. Upload a list to start a new one.` });
  }
  // A value blanked during the pause would go out as the fallback word "there" to everyone left, so Resume asks what Start asks.
  const blank = [...missingParams().map(n => `{{${n}}}`), ...missingExtras()];
  if (blank.length) return res.json({ ok: false, error: `Fill in a value for ${blank.join(', ')} before resuming` });
  forgetHeaderFaults();   // Resume is the operator saying the file is fixed: one more re-upload is theirs to ask for
  flags.pauseFlag = false; S.phase = 'running'; S.pauseReason = null; saveCampaignNow(); broadcast(); log('info', 'Resumed'); if (!flags.running) startLoop(); res.json({ ok: true });
});
// stopFlag is a request, not a fact: the loop reads it within a second and then
// clears `running` itself. Setting `running = false` from here was a lie the loop
// had not yet caught up with, and campaignBlocker() believed it — long enough for
// a Start or a CSV upload to slip in beside a loop that was still sending.
//
// Stop is FINAL. Everyone the run still owed a message to — never tried, or
// waiting on the ladder — is closed out here, synchronously, with the run id read
// before anything else changes, and listed as "Not sent — campaign stopped".
// It used to leave them as they were, and the screen went on calling 72 people
// "retrying" for a month about a campaign that had ended. The loop is not waited
// for: a send already in flight records its own outcome (services/campaign.js,
// right after sendTemplate). Pause is the control for "carry on later".
//
// Only a run that is live, or that the loop has walked, is closed out. A list
// uploaded and never started is not a campaign yet — Stop has nothing to end,
// and the operator can still press Start on it.
router.post('/stop',   (req, res) => {
  const runId = S.currentRunId;
  const live  = campaignActive();
  // Stamped even when nobody is left to close: Stop means "end it", and a
  // finished run left unstamped is one a late 131049 can requeue after a
  // restart, onto a queue nothing walks.
  const { closed } = (live || runWalked(runId)) ? closeOutRun(runId, { stamp: true }) : { closed: 0 };
  flags.stopFlag = true; flags.pauseFlag = false; S.phase = 'idle'; S.pauseReason = null;
  saveCampaignNow(); broadcast();
  log('info', closed ? `Stopped — ${closed} ${closed === 1 ? 'person' : 'people'} not sent, and none will be` : 'Stopped');
  res.json({ ok: true, closed });
});

router.post('/reset',  (req, res) => {
  // Read FIRST: the assign below drops it, and everything about what a Reset
  // leaves behind is about this run.
  const runId = S.currentRunId;
  const live  = campaignActive();
  // A list staged and never started is not history. Its queue rows go —
  // exactly what re-staging does (discardUnstartedRun) — or they sit there as
  // a run nothing points at, all pending, and the Dashboard's "never reached"
  // banner counts every one of them: the phantom "festival" run, 697 people who
  // were never in a campaign. Only when nothing is live: a Start pressed a
  // moment ago has a send in flight whose queue row must still be there to
  // stamp, and that run is closed out below like any other.
  //
  // A run that WAS walked is closed out the way Stop closes one, noted 'Reset'
  // ("Stopped by Reset" in History), because a Reset ends the campaign just as
  // surely — and its leftovers used to be stranded as "mid-retry" forever.
  if (!(!live && discardUnstartedRun(runId))) closeOutRun(runId, { note: 'Reset', stamp: live });
  flags.stopFlag = true; flags.pauseFlag = false;
  // A reset abandons the current run rather than deleting it: campaign_runs and
  // run_recipients are history, and the counters were never the history.
  // Today's send count is deliberately NOT reset: it is a query over the message
  // rows, and a Reset is an operator tidying their screen, not a claim that the
  // messages already sent today never went out. Zeroing it used to hand back a
  // day's worth of allowance the number had genuinely spent.
  Object.assign(S, { phase: 'idle', logs: [], failLog: [],
                     pauseReason: null, currentRunId: null });
  clearCampaignFile();
  broadcast(); log('info', 'Reset'); res.json({ ok: true });
});

// ── The skip report ────────────────────────────────────────────────────────────
// After a run: who did not get the message, and what — if anything — you can do
// about it. Two questions, and they have different answers, which is why this is
// grouped by disposition rather than by error code.
//
// The grouping is lib/errors.js:skipDisposition. A code that function does not
// name lands in `unclassified`, which the report says plainly rather than
// guessing on the operator's behalf — a wrong "retry these" is a list of people
// you message again for no reason, and a wrong "give up on these" is customers
// you quietly stop talking to.
// One plain sentence per contact: how many times we tried, what came back, and
// what it means. Composed here rather than in the browser so the log, the API
// and the screen cannot end up telling three versions of the same story.
// `active` matters: a row on the retry ladder is only going to be tried again if
// a campaign is still walking the queue. After a Stop the same row is a person
// left un-messaged, and telling the operator "next attempt 01:21" about a
// campaign that ended an hour ago is the report lying to them.
//
// `stop` is the run's own stamp ({ at, note } or null). A closed-out row says
// when the campaign was stopped, with its date — the sentence is read days
// later, and "stopped before the next attempt" with no when is the report
// leaving out the one fact that explains it.
function stoppedSentence(stop) {
  if (!stop) return 'the campaign was stopped';
  return `the campaign was ${stop.note === 'Reset' ? 'reset' : 'stopped'} on ${istDateTime(stop.at)}`;
}

function detailFor(r, active, stop = null) {
  if (r.skipped_reason === 'stopped') {
    // attempts is the tries actually made, for a stopped row (see
    // services/messages.js:markStoppedTry), so zero means nobody ever sent to
    // them — and nothing was billed.
    const n = r.attempts || 0;
    const last = n && r.error_code != null
      ? ` The last try came back: ${explainFor(r.error_code, r.phone) || `code ${r.error_code}`}` : '';
    return n
      ? `Tried ${n}×, then ${stoppedSentence(stop)} — not tried again.${last}`
      : `Never sent — ${stoppedSentence(stop)} before the campaign reached them. Nothing was billed.`;
  }
  if (r.skipped_reason === 'disabled') {
    // attempts > 0 means the ladder reached this contact BEFORE they were
    // switched off — the loop parks them as 'disabled' when their retry comes
    // due. "Nothing was attempted" about someone this run really messaged
    // would be the report lying; the count is `attempts` exactly, because each
    // completed try already incremented it and the next one never happened.
    return (r.attempts || 0) > 0
      ? `Tried ${r.attempts}×, then the contact was switched off before the next attempt.`
      : 'Switched off before this run was built — nothing was attempted, and nothing was billed.';
  }
  const meaning = explainFor(r.error_code, r.phone)
    || `Meta returned code ${r.error_code ?? 'none'}, which this app has no description for. Look it up in Meta's error reference before deciding what to do.`;
  // "Try 2 of 4 · next Wed 21 Oct, 1:55 pm · Meta's per-person marketing
  // limit" for a contact the ladder will reach again. The count is on the
  // current code's ladder (lib/errors.js:retryPosition), with the overall
  // total added only when it differs — a code switch must never read "Try 5
  // of 4".
  const pos = r.skipped_reason === 'retry' ? retryPosition(r, retryCounts()) : null;
  const tried = r.skipped_reason !== 'retry' ? `Tried ${(r.attempts || 0) + 1}×`
    : active ? `Try ${pos.n} of ${pos.of}${pos.overall !== pos.n ? ` (${pos.overall} tries in all)` : ''}`
        + ` · next ${r.retry_after ? istDateTime(r.retry_after) : 'shortly'}`
        + ` · ${retryReason(r.ladder_code ?? r.error_code)}`
    : `Tried ${r.attempts || 1}×, then the campaign was stopped before the next attempt`;
  // A full stop, not a third dash: `meaning` already carries a "what — what to
  // do" dash of its own, and three in one line stops being a sentence.
  // Beside "Try N of M" the tries left are derived, never META_ERRORS' fixed
  // "up to three more times", which is false from try 3 on.
  return `${tried}. ${pos && active ? retryExplanation(r, retryCounts()) : meaning}`;
}

router.get('/campaign/skips', (req, res) => {
  const runId = req.query.run ? Number(req.query.run) : S.currentRunId;
  const rows  = skippedForRun(runId);
  // Only meaningful for the CURRENT run: an old run's rows are never picked up
  // again whatever the loop is doing now.
  const active = campaignActive() && runId === S.currentRunId;
  const stop   = runStopped(runId);

  const groups = {};
  for (const r of rows) {
    // Three cases that are not a disposition at all:
    // `disabled` — nobody attempted anything, so it belongs in neither "try
    // again" nor "give up"; and `retry` — the contact is still queued, on the
    // backoff ladder, and reporting them as not-messaged would be premature.
    // And `stopped` — closed out by Stop or Reset. Not a disposition either:
    // what Meta said (if anything) is not why they went un-messaged; the
    // operator ending the campaign is.
    const key = r.skipped_reason === 'disabled' ? 'disabled'
              : r.skipped_reason === 'retry'    ? 'waiting'
              : r.skipped_reason === 'stopped'  ? 'stopped'
              : usMarketingPause(r.error_code, r.phone) ? 'usPause'
              : skipDisposition(r.error_code);
    (groups[key] ||= []).push({
      phone: r.phone, name: r.name,
      reason: r.skipped_reason, code: r.error_code,
      explanation: explainFor(r.error_code, r.phone),
      detail: detailFor(r, active, stop),
      // A disabled row is usually never sent to — attempt count zero — except
      // one the ladder reached first and the opt-out interrupted, whose count
      // is `attempts` exactly, like a retrying row (see detailFor above).
      attempts: r.skipped_reason === 'disabled' ? (r.attempts || 0)
              : r.skipped_reason === 'retry'    ? (r.attempts || 0)
              : r.skipped_reason === 'stopped'  ? (r.attempts || 0)
              : (r.attempts || 0) + 1,
      retryAt: r.skipped_reason === 'retry' ? r.retry_after : null,
      at: r.attempted_at,
    });
  }

  res.json({
    runId,
    active,
    stoppedAt: stop?.at ?? null, stopNote: stop?.note ?? null,
    progress: progressForRun(runId),
    total: rows.length,
    // Named so the UI does not have to know the vocabulary, and so an empty
    // group is still a group the operator can see is empty.
    groups: {
      waiting:      groups.waiting      || [],
      stopped:      groups.stopped      || [],
      retry:        groups.retry        || [],
      usPause:      groups.usPause      || [],
      fix:          groups.fix          || [],
      permanent:    groups.permanent    || [],
      disabled:     groups.disabled     || [],
      unclassified: groups.unclassified || [],
    },
  });
});

// ── History ────────────────────────────────────────────────────────────────────
// Read-only, both of them. Mounted after /webhook like everything else here, so
// requireAuth already covers them without saying so.
router.get('/runs', (req, res) => res.json({ runs: listRuns({ limit: req.query.limit }) }));

// 404, never the current run. A bookmark to a campaign that no longer exists
// must not quietly render a different one — the operator would read that as an
// answer and act on it.
router.get('/runs/:id', (req, res) => {
  const detail = runDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: 'No campaign with that id' });
  res.json(detail);
});

module.exports = router;
