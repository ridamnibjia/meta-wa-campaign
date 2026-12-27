'use strict';
const { isUsNumber } = require('./phone');

// ── Meta error codes → plain English + what to actually do ─────────────────────
// Meta returns bare numbers and a terse message. Without this table a failure log
// reads "(131042) Business eligibility payment issue", which tells you nothing
// about where to click. Only codes reachable from this app's flows are listed;
// anything unlisted falls through to Meta's own message.
const META_ERRORS = {
  // -1 is OURS, not Meta's: fetch threw, so there is no Meta response to have a
  // code in. It is listed here because everything downstream — the skip report,
  // the failure list — looks a code up in this table, and without an entry the
  // report told the operator to look -1 up in Meta's error reference, which does
  // not mention it and never will.
  '-1':   ['Could not reach Meta from this server',   'A network problem on the machine running this server — DNS, TLS, no outbound access, or credentials that are not set. Nothing is wrong with the contact, and a running campaign retries the send on its own.'],
  // Ours too: the request may have reached Meta, so it is never blindly re-sent.
  '-2':   ['No answer from Meta — it may have sent this one', 'The request timed out or the connection dropped after it went out, so Meta may already have delivered it. The campaign waits 30 minutes for Meta\'s delivery report and tries again only if none arrives. If this keeps happening, check this server\'s connection to graph.facebook.com.'],
  // Ours: the header file is missing, deleted or refused at upload, so no send could carry it.
  '-3':   ['The header file could not be attached', 'Every send in this campaign carries the same file, so the campaign pauses rather than fail the whole list. Restore or re-upload the file named in the message, then press Resume.'],
  0:      ['Meta could not authenticate this app',     'The access token is invalid or was revoked. Generate a fresh System User token and update ACCESS_TOKEN, then press Resume.'],
  1:      ['Meta reported an unknown API error',       'Usually temporary on Meta\'s side, and the campaign retries on its own. If every send fails, check metastatus.com.'],
  2:      ['Meta\'s API is temporarily unavailable',   'Temporary on Meta\'s side, and the campaign retries on its own. If it lasts, check metastatus.com.'],
  4:      ['App hit its hourly API call limit',        'The loop backs off on its own. If it repeats, raise "Delay between sends".'],
  10:     ['Permission denied for this action',        'The token is missing whatsapp_business_messaging or whatsapp_business_management. Regenerate it with both.'],
  33:     ['Phone Number ID not found',                'PHONE_NUMBER_ID is wrong, or the token belongs to a different app. Recheck WhatsApp → API Setup.'],
  100:    ['Invalid parameter in the request',         'Usually a template name/language mismatch. Re-run Check Template.'],
  190:    ['Access token expired or invalid',          'Generate a fresh System User token (Business Settings → System Users → Generate Token) and update ACCESS_TOKEN.'],
  200:    ['Permission error on the WABA',             'The System User needs admin access to this WhatsApp Business Account. Add it under Business Settings → Users.'],
  80007:  ['WABA rate limit reached',                  'Slow down. Raise the delay, or lower the daily cap.'],
  130429: ['Throughput rate limit reached',           'Sending faster than the number is allowed to. The loop retries this contact automatically.'],
  // Meta holds back a slice of recipients from marketing messages to measure the
  // effect of the rest. This is that holdout. It is a fact about the RECIPIENT
  // and about the experiment window — nothing on our side caused it, nothing on
  // our side fixes it, and the number is perfectly fine.
  //
  // Deliberately NOT in RETRY. An experiment window is measured in days or
  // weeks, so every attempt the default ladder gives, hours apart, would all
  // land inside the same holdout and all fail — five guaranteed-useless sends
  // per contact, and a report that says "retrying" about people who will not be
  // reached today. It is also NOT permanent: switching the contact off over a
  // temporary holdout would drop a real customer from every future campaign.
  // Left unclassified on purpose, which is exactly "reported, never retried,
  // never written off" — this entry is here so that report is a sentence rather
  // than a bare number.
  // A policy about WHERE this business may send, not about the number or the
  // moment — typically marketing templates to US numbers. Deliberately not in
  // RETRY (every attempt inside the block fails the same way) and not PERMANENT
  // (the block can lift, and the number is fine): unclassified is exactly
  // "reported, never retried, never written off".
  130497: ['Meta blocks this business from messaging users in that country', 'Typically marketing templates to US numbers. Not retried — every attempt fails the same way while the block stands — and the contact stays on your list, because the block can lift and nothing is wrong with the number.'],
  130472: ['Meta held this one back for an experiment', 'This recipient is in a Meta marketing-message holdout group — a slice of users Meta excludes to measure how the rest respond. Not your error, nothing is wrong with the number, and nothing on your side fixes it. It is not retried, because these windows run for days or weeks and every attempt inside one fails the same way. Include them in a later campaign.'],
  131000: ['Meta-side error, cause unspecified',      'Transient. Retry the campaign; if every send fails, check status at metastatus.com.'],
  131005: ['Access denied',                           'The token does not have permission for this phone number or WhatsApp Business Account. Regenerate it with whatsapp_business_messaging and whatsapp_business_management, then press Resume.'],
  131037: ['This number needs an approved display name', 'Get the display name approved in WhatsApp Manager → Phone numbers, then press Resume.'],
  131008: ['A required parameter was missing',        'Template variables do not match the approved template. Re-run Check Template.'],
  131009: ['A parameter value was rejected',          'Usually a variable containing a newline, tab, or 4+ spaces. Check the CSV cell.'],
  131016: ['WhatsApp service temporarily unavailable','Transient on Meta\'s side. Pause and resume in a few minutes.'],
  131021: ['Sender and recipient are the same number','You are messaging your own business number. Remove it from the CSV.'],
  131026: ['Message undeliverable',                   'Meta names three reasons and does not say which: the number is not on WhatsApp, WhatsApp\'s new terms are not accepted on that phone, or the WhatsApp there is too old. First ask the person in another way than WhatsApp, such as a call, to send you a message on WhatsApp: that shows whether the number is on it. If they cannot, check the number. Also ask them to update WhatsApp and to accept the terms under Settings › Help. Later campaigns skip this contact: once this is put right, press Enable beside it under Contacts.'],
  368:    ['Account restricted for a policy violation', 'Meta has restricted this WhatsApp Business Account. Check Policy Enforcement under Business Support Home. Sending stays blocked until it is resolved.'],
  131031: ['Account locked for a policy violation',   'Check Business Support Home in Business Manager. Sending stays blocked until resolved.'],
  131042: ['Billing not set up for this business',    'Add or fix the payment method: Business Settings → Billing & Payments. Sends stay blocked until it clears.'],
  131045: ['Phone number has a registration problem',  'Re-register the number under WhatsApp → API Setup. Sends stay blocked until it clears.'],
  131047: ['Outside the 24-hour customer service window', 'Only approved templates can open a conversation. Confirm you are sending the template, not free text.'],
  131048: ['Meta has temporarily limited this number over spam signals', 'The campaign pauses itself and tries one contact again after four hours; if this keeps happening, review the template\'s quality and who is on the list.'],
  // Deliberately no longer suggests re-sending this as UTILITY. The category is
  // about what the message IS, not about which cap it dodges: UTILITY is for
  // transactional content the customer is expecting — an order update, an
  // appointment reminder. Re-submitting promotional copy under it is category
  // misuse, which Meta re-categorises or rejects, and repeat offences cost the
  // quality rating that gates the messaging tier. The retry ladder is the
  // answer, and it is already running.
  131049: ['Meta chose not to deliver this one',      'This recipient hit their per-user marketing limit — a rolling, per-person cap Meta applies across every business messaging them. Not your error, and nothing on your side fixes it. The campaign retries them automatically once a day, as many times as Settings › Retries allows — Meta itself asks for at least 24 hours between attempts, and retrying sooner extends the block.'],
  // The PERSON's choice, made inside WhatsApp — not a fact about the number, and
  // not something a retry changes. Switched off as an opt-out (disableReasonFor
  // below), so the report files them with the people who asked us to stop.
  131050: ['This person turned off marketing messages from your business inside WhatsApp', 'They have been switched off like an opt-out, so later campaigns skip them. Re-enable them only if they opt back in.'],
  131051: ['Unsupported message type',                'The template was changed after approval. Re-run Check Template.'],
  // About a file the customer sent, not one of ours. FIX and HALT below keep it beside 131053, should a send ever come back with it.
  131052: ['A file the customer sent could not be downloaded', 'WhatsApp could not download the file in a message this customer sent to you, so nothing is wrong with a file of yours. Ask them to send it another way, by email for example.'],
  131053: ['The media file could not be uploaded',    'Meta refused the file — usually an unsupported type or a corrupt upload. Re-export it and upload again.'],
  131056: ['Too many messages to this same person in a short window', 'A per-recipient pacing limit. Only this contact is affected; the campaign retries them automatically.'],
  131057: ['The account is in maintenance mode',      'Usually a throughput upgrade on Meta\'s side. Temporary — the campaign retries on its own.'],
  133004: ['Meta\'s server is temporarily unavailable', 'Temporary on Meta\'s side, and the campaign retries on its own.'],
  // Unclassified: a retry meets the same refusal, and nobody is written off for it, as their phone number can still be messaged.
  131062: ['This kind of message cannot go to a user ID', 'This person is known here only by their user ID (BSUID), and Meta does not send this kind of message to one: it needs a phone number. Ask them for theirs, then message that number instead. Not retried, and the contact stays on your list.'],
  // Unclassified: a country rule, so every retry fails the same way, and the number itself is fine.
  131065: ['Meta does not support this message\'s pricing setting in the recipient\'s country', 'Not retried — every attempt to that country fails the same way — and the contact stays on your list.'],
  // From March 2027 Meta sends this in place of 131049 where the template's quality or its price is the reason. It is not the
  // per-person cap, which stays with 131049, but it is retried on the same day-apart rungs.
  131066: ['Meta chose not to deliver this one',      'Meta names two reasons: the quality of the template or, for a template with a maximum price, the price. A better quality (more people read it, click and answer) or a higher maximum price can help the next time. Neither is a promise. The campaign retries them automatically once a day, as many times as Settings › Retries allows for the marketing limit.'],
  // Inbound only: what the customer's WhatsApp shows for a message type this app cannot receive.
  131060: ['A message from this customer is not available to this app', 'WhatsApp shows it to them as "message currently unavailable". Ask them to send it again as text, a photo or a document.'],
  131064: ['Utility messages are capped for this account',  'Meta limited UTILITY sends for at least 7 days because utility templates were used for promotions. The campaign is paused rather than walked into the cap. Send promotional copy under a MARKETING template; keep UTILITY for transactional messages a customer expects.'],
  131063: ['Marketing templates are disabled on the Cloud API for this account', 'This WABA is set to send marketing only through the Marketing Messages API. Turn on "Marketing Messages API" in Settings, or clear disable_marketing_messages_on_cloud_api on the WABA.'],
  132000: ['Wrong number of template variables',      'The approved template expects a different variable count than the CSV supplies. Re-run Check Template.'],
  132001: ['Template not found in that language',     'Name or language code does not match an APPROVED template. Check spelling and the language code (en vs en_US).'],
  132005: ['Filled-in template text is too long',     'A CSV value is pushing the body past 1024 characters. Shorten the longest values.'],
  132007: ['Template content policy violation',       'Meta rejected the formatting. Rewrite the body and resubmit.'],
  132012: ['Template variable format mismatch',       'A value does not match the sample you submitted for approval.'],
  132015: ['Template is paused for low quality',      'Too many blocks or reports. Wait for the pause to lift, or submit a new template. Do not retry.'],
  132016: ['Template is disabled',                    'Permanently disabled by Meta. Create and submit a new template.'],
  133010: ['Phone number is not registered',          'Register the number under WhatsApp → API Setup before sending.'],
  2388023:['Template is missing example values',      'Meta requires a sample for every variable. Fill in the sample fields and resubmit.'],
};

// Returns "what — action", or null when the code is unknown to us.
function explainError(code) {
  const e = META_ERRORS[code];
  return e ? `${e[0]} — ${e[1]}` : null;
}

// Meta pauses marketing templates to US numbers and reports it as the per-person cap, 131049; no retry lifts it. 131066 counts
// too, as it takes over a part of 131049 from March 2027.
const US_PAUSE_CODES = new Set([131049, 131066]);
const usMarketingPause = (code, phone) => US_PAUSE_CODES.has(Number(code)) && isUsNumber(phone);
const US_PAUSE_EXPLAINED = 'Meta does not deliver marketing templates to US numbers — this is a US number (+1 with a US area code), '
  + 'and Meta has paused marketing templates to those since 1 April 2025, so it is not retried. Genuine utility messages (order updates, '
  + 'invoices) and your replies within 24 hours of their last message still reach them; promotions sent as utility are re-categorised by Meta.';
// explainError, told who the message was for: a US number's 131049 is the US pause, not the per-person cap.
const explainFor = (code, phone) => (usMarketingPause(code, phone) ? US_PAUSE_EXPLAINED : explainError(code));

// ── The skip report's classifier ───────────────────────────────────────────────
// After a run, the operator gets two lists: people worth trying again, and
// people Meta will refuse no matter how many times you ask. This function is
// what sorts one from the other, and it is a POLICY call rather than a lookup —
// which is why it is a function with a table in front of it rather than another
// column in META_ERRORS.
//
// The distinction that matters is about the FUTURE, not the past:
//
//   'retry'      — the send failed because of this moment. A rate limit, a Meta
//                  outage, a per-user marketing cap that resets. Trying again
//                  on another day is reasonable and may well work.
//   'permanent'  — the send failed because of this NUMBER, or because of the
//                  person's own choice: Meta could not deliver to it (131026),
//                  or marketing is turned off inside WhatsApp. No retry of ours
//                  changes that, and the contact has already been disabled, with
//                  the reason disableReasonFor gives.
//   'fix'        — the send failed because of something on OUR side that a
//                  human can correct: a template that needs re-approval, a
//                  billing problem, a bad variable. Retrying unchanged repeats
//                  the failure; fixing the cause makes the whole list sendable.
//
// Codes worth thinking about, with their meanings from META_ERRORS above:
//   131026 undeliverable · 131049 per-user marketing cap · 131047 outside the
//   24h window · 130429 / 80007 / 4 rate limits · 131000 / 131016 transient
//   Meta faults · 132000 / 132001 / 131008 template mismatches · 132015 /
//   132016 template paused or disabled · 131042 billing · 131031 policy lock
//
// The table below is the policy. It is deliberately a whitelist in both
// directions: a code has to be named to be retried, and a code has to be named
// to be given up on. Anything unlisted is 'unclassified', which the loop treats
// as "do not retry" and the report renders with the raw code rather than a
// guess — a Meta code we have never seen must not silently cost re-sends, and
// must not silently write someone off either.
const SKIP_DISPOSITIONS = ['retry', 'permanent', 'fix', 'unclassified'];

// About the MOMENT. Trying the same number again later is reasonable.
//   -1     is ours, not Meta's: fetch threw. DNS, TLS, no outbound network, or
//          the header asset failed to upload. The single most common reason a
//          contact used to be dropped from a run forever — one blip at #340.
//   131049 is the per-user marketing cap, counted across every business
//          messaging that person. Nothing on our side caused it or fixes it.
//   131000 / 131016 are Meta faults it tells you are transient.
//   130429 / 80007 / 4 are rate limits. The loop already sleeps and re-sends
//          these without touching the queue; they are listed so that one which
//          survives the in-loop backoff still lands in "try again" rather than
//          in a bucket that reads as final.
//   131048 is the sender-level spam throttle and 131056 the per-recipient
//          pacing limit — both lift on their own, on a scale of hours. 131048
//          is also SENDER_LEVEL (below): it parks the whole loop, not one row.
//   131057 is Meta's own maintenance mode.
//   -2     is ours: no answer after the request may have arrived; its rungs are the confirmation wait.
//   1 / 2 / 133004 are Meta saying its own service failed; 131066 takes over a part of 131049 from March 2027.
const RETRY = new Set([-2, -1, 1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131049, 131056, 131057, 131066, 133004]);

// About the NUMBER — or, for 131050, about the person's own choice. No amount of
// retrying changes the answer, and campaign.js:suppressIfPermanent has already
// switched the contact off, with the reason disableReasonFor gives.
//   131026 undeliverable: not on WhatsApp, WhatsApp's new terms not accepted there, or a WhatsApp that is too old. Meta never says which.
//   131050 they turned off marketing messages from this business in WhatsApp.
const PERMANENT = new Set([131026, 131050]);

// WHY a permanent code switches the contact off. 131050 is the person saying
// stop, so it is an opt-out — filed with the people who asked us to stop, never
// as "could not be reached", which would be the report inventing a fact about their
// number. Every other permanent code is about the number: 'failed_hard'. The
// funnel splits its buckets on this same answer (messages.js:bucketOf for the
// attempted half, the disabled_reason it writes for the never-attempted half),
// so a code cannot be an opt-out on one screen and unreachable on another.
const disableReasonFor = code => (Number(code) === 131050 ? 'opt_out' : 'failed_hard');

// About US. A human can correct the cause, and doing so makes the whole
// remaining list sendable — which is why these are not 'retry': retrying
// unchanged just reproduces the failure once per contact.
const FIX = new Set([
  0, 10, 33, 100, 190, 200, 131005, // token / permissions / wrong id
  131037,                           // display name not approved
  131008, 131009, 131021, 131047,   // bad variable, own number, wrong message type for the window
  368, 131031, 131042, 131045, 133010, // policy restriction, billing, registration
  131051, 132000, 132001, 132005,   // template drifted from what was approved
  132007, 132012, 132015, 132016, 2388023,
  131052, 131053,                   // the media this send pointed at is broken
  131063,                           // marketing disabled on Cloud API — a setting, not a contact
]);

function skipDisposition(code) {
  const n = Number(code);
  if (RETRY.has(n))     return 'retry';
  if (PERMANENT.has(n)) return 'permanent';
  if (FIX.has(n))       return 'fix';
  return 'unclassified';
}

// ── Faults that fail EVERY send the same way ───────────────────────────────────
// A subset of FIX. Nothing about the CONTACT caused these — an expired token, a
// billing hold, a template Meta paused — so walking on writes the identical
// failure once per row and turns a 1000-contact list into a 1000-line report of
// one fact, each line costing a send attempt. The loop pauses the campaign on
// the first of these instead, with the contact still PENDING, so a Resume after
// the fix loses nobody and skips nobody.
//
// Deliberately NOT here: 131009 / 132005 / 132012 (a bad value from one CSV
// cell), 131021 (one contact is our own number), 100 (ambiguous — Meta uses it
// for bad templates and bad recipients alike). Those are one row's problem, and
// pausing a whole campaign over one row is the opposite failure.
const HALT = new Set([
  0, 10, 33, 190, 200, 131005,         // token / permissions / wrong id
  368, 131031, 131037, 131042, 131045, 133010, // account: policy, display name, billing, registration
  131008, 131051, 132000, 132001, 132007, 132015, 132016, 2388023, // template-level
  131052, 131053, -3,                  // the header file every send carries is broken
  131063,                              // marketing disabled on Cloud API
  131064,                              // utility sends capped for category misuse: every utility send fails for days
]);

// 100 carrying subcode 33 is Meta's "object does not exist": a wrong PHONE_NUMBER_ID, which fails every send.
const haltsCampaign = (code, subcode = null) => HALT.has(Number(code)) || (Number(code) === 100 && Number(subcode) === 33);

// ── The circuit breaker ────────────────────────────────────────────────────────
// The same code on this many different contacts in a row pauses the campaign, whatever its class.
const BREAKER_RUN = 5;
// About each recipient, so a long run of them is a list's shape, not an account fault.
const RECIPIENT_LEVEL = new Set([131026, 131047, 131049, 131050, 131056, 131062, 131065, 131066, 130472, 130497, 131021]);
const tripsBreaker = code => code != null && !RECIPIENT_LEVEL.has(Number(code));

// ── Faults about the SENDING NUMBER rather than the recipient ──────────────────
// Still 'retry' to skipDisposition — the contact who met one is owed another
// go — but every send fails while one is in force, so the loop parks instead of
// walking the list into it: hammering 131048 feeds the very signal that raised
// it. services/messages.js builds the park's query from this set, so the loop
// and the query cannot disagree about which codes stop everything.
const SENDER_LEVEL = new Set([131048]);
const isSenderLevel = code => SENDER_LEVEL.has(Number(code));

// ── The retry ladders ──────────────────────────────────────────────────────────
// Here, beside RETRY, rather than in services/campaign.js where they are walked:
// they are pure data, and two modules have to read the same rungs — the loop
// that schedules them and the finish estimate that projects them
// (services/messages.js), which services/campaign.js imports through status.js
// and so could not import back.
//
// One DNS blip while sending to contact #340 used to drop that person from the
// run permanently, and the only way to reach them again was re-uploading the CSV
// — which opens a new run and messages everyone a second time. That is the leak
// this closes.
//
// HOW MANY rungs the two ordinary ladders have is the operator's, in Settings
// (owner decision, 2026-10 — it overrides the earlier "do not change the
// ladders" note): S.config.retriesDefault and S.config.retries131049, persisted
// in campaign.json. This file must not read state, so every function below
// takes the counts as an argument — services pass state.js:retryCounts() — and
// both ladder entrances and the finish estimate ask with the same object, so
// none of them can walk a ladder the others do not see.
//
//   retriesDefault  — every retryable failure EXCEPT 131049 and 131048: a
//                     network blip, a Meta fault, a throughput limit. That many
//                     retries, three hours apart. Default 5 (six attempts in all
//                     is how the app shipped). 0 means never retry these.
//   retries131049   — Meta's per-person marketing cap, its OWN count, one rung a
//                     day. Default 3. 0 means a capped person is reported and
//                     not retried.
//   131048          — the sender-level spam throttle — is not configurable: its
//                     4h/12h/24h rungs are how long the whole run parks, and
//                     shortening them feeds the signal that raised it.
//
// Both counts are whole numbers 0–10, validated at /api/config (reject, never
// coerce). Counts that arrive here malformed — a hand-edited campaign.json —
// fall back to the shipped default rather than to a number nobody chose.
//
// Any deadline landing in the night is pushed to 05:00 IST by
// lib/schedule.js:deferIfQuiet. WHICH failures come back at all is
// skipDisposition above, not a list kept here: a code has to be named 'retry'
// there to get a second attempt.
const HOUR_MS = 3600000;
const RETRY_STEP_MS = 3 * HOUR_MS;            // between ordinary retries
const CAP_STEP_MS   = 24 * HOUR_MS;           // between 131049 retries
const RETRY_COUNT_MAX = 10;
const DEFAULT_RETRY_COUNTS = Object.freeze({ retriesDefault: 5, retries131049: 3 });
const validRetryCount = n => Number.isInteger(n) && n >= 0 && n <= RETRY_COUNT_MAX;
// What /api/config accepts as a count: a JS integer, or a string of digits.
// Number() alone took "0x5", "1e1" and [3] as numbers nobody typed.
const parseRetryCount = raw => {
  if (typeof raw === 'number') return validRetryCount(raw) ? raw : null;
  if (typeof raw === 'string' && /^\d{1,2}$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return validRetryCount(n) ? n : null;
  }
  return null;
};
const retryCountsOf = (counts = DEFAULT_RETRY_COUNTS) => ({
  retriesDefault: validRetryCount(counts?.retriesDefault) ? counts.retriesDefault : DEFAULT_RETRY_COUNTS.retriesDefault,
  retries131049:  validRetryCount(counts?.retries131049)  ? counts.retries131049  : DEFAULT_RETRY_COUNTS.retries131049,
});

// 131049 is Meta's per-user marketing cap: a ROLLING per-person window counted
// across every business that messages that person. It used to walk the default
// ladder — five retries inside fifteen hours — and Meta's own per-user-limits
// page says two things that make that actively harmful: wait AT LEAST 24 hours
// before resending, and repeated resends inside a 24-hour window can extend the
// block by up to another 24 hours. So its rungs stay a day apart whatever count
// the operator picks — the count is theirs, the spacing is Meta's warning. The
// industry norm is a few days (WATI retries every 24h for up to 7 days;
// Gallabox 24h/12h/12h; WANotifier and QuickReply 3×24h).
//
// No ladder reaches zero on 131049: the cap belongs to the recipient, not to
// the attempt. Reaching a capped person reliably means the 24-hour service
// window — a template that invites a reply, then a free-form send — which is
// what services/inbox.js sendMedia exists for.
//
// 131048 is the sender-level spam throttle: it lifts on its own, on a scale of
// hours, and hammering it feeds the very signal that raised it. Because it is
// about the NUMBER, the loop also parks on these rungs (senderThrottleUntil in
// campaignLoop) — so they are how long the whole run waits, not just one row.
const SENDER_LADDER_MS = Object.freeze([4, 12, 24].map(h => h * HOUR_MS));

// How long a send with no answer waits for Meta's status webhook before it is tried again.
const CONFIRM_WAIT_MS = 30 * 60 * 1000;

// One place answers "how long until this code's next go" for BOTH entrances —
// the send response and the failure webhook — so they cannot walk two ladders.
function backoffFor(code, counts) {
  const c = retryCountsOf(counts);
  const n = Number(code);
  if (n === 131048) return SENDER_LADDER_MS;
  if (n === -2)     return Array(c.retriesDefault).fill(CONFIRM_WAIT_MS);
  if (n === 131049 || n === 131066) return Array(c.retries131049).fill(CAP_STEP_MS);
  return Array(c.retriesDefault).fill(RETRY_STEP_MS);
}

// The ceiling over every ladder a contact climbs in one run. Each code's rung
// count restarts when a different code interrupts it, so a contact whose sends
// alternate between a network blip and a 131049 refusal never finishes either
// ladder — without a cap on the TOTAL they would be retried, and billed,
// forever. DERIVED from the configured counts, never a fixed number: a fixed 8
// silently cut a ten-rung default ladder short at eight. It is EVERY ladder
// back to back — default, 131049 and 131048 — because every rung of every
// ladder increments `attempts`: leaving 131048 out meant three throttle rungs
// first ate three of a 5/0 contact's five ordinary retries, while the screen
// still said "Try 3 of 6". With the sum, no single ladder is ever cut short,
// whatever order the codes arrive in. 11 at the shipped counts (it was 8).
const maxRetriesTotal = counts => {
  const c = retryCountsOf(counts);
  return c.retriesDefault + c.retries131049 + SENDER_LADDER_MS.length;
};

// The shipped shapes, for code and tests that want "the default" by name.
const RETRY_BACKOFF_MS = backoffFor(0);
const RETRY_LADDERS = { 131049: backoffFor(131049), 131048: SENDER_LADDER_MS };
const MAX_RETRIES_TOTAL = maxRetriesTotal();

// A contact's position on the ladder for THIS code, asked by both entrances so
// they cannot disagree about which rung someone is on. `attempts` is the total —
// what the report shows as "tried N×" — and never resets; `ladder_attempts` is
// the rung of `ladder_code`'s ladder, so a contact who burned three network
// blips still gets all of 131049's day-spaced rungs. Number() on both sides
// because a code can come back from SQL or a webhook as text; the null check
// because Number(null) is 0, and a fresh row must not match code 0.
//
// Asked with the counts in force NOW: a count lowered mid-campaign applies from
// each contact's next failure, and one already past the new count is
// exhausted on that failure — never retried, never rewritten in advance.
function ladderPosition(row, code, counts) {
  const ladder = backoffFor(code, counts);
  const made = row.ladder_code != null && Number(row.ladder_code) === Number(code)
    ? (row.ladder_attempts || 0) : 0;
  return { ladder, made,
           exhausted: made >= ladder.length || (row.attempts || 0) >= maxRetriesTotal(counts) };
}

// ── Where a waiting contact stands, in words an operator reads ─────────────────
// "Try 2 of 4" for a row parked on the ladder: N is the next try on the CURRENT
// code's ladder (ladder_attempts retries so far, plus the first send), M is that
// ladder's whole length plus the first send. Both from the ladder of
// `ladder_code` — never mixed with the overall total, because a contact who had
// three network blips and then met 131049 is on try 2 of 131049's 4, and
// "Try 5 of 4" is what mixing them printed. The overall count rides beside it
// as `overall`, for the screen to mention only when it differs.
// The total ceiling is deliberately not in M: it is derived as the two ladders
// back to back, so it never binds before a single ladder ends.
//
// M follows the counts in force now, and never reads below N: a count lowered
// under a contact's rung makes the try they are waiting for their LAST one
// ("Try 4 of 4"), not "Try 4 of 3".
//
// M is N plus the tries left after it, counted by the SAME rule ladderPosition
// decides with (triesLeftAfterNext: the ladder's end AND the total ceiling), so
// "Try N of M" can never promise a try the decision will refuse.
function retryPosition(row, counts) {
  const onThis = row.ladder_code != null ? (row.ladder_attempts || 0) : (row.attempts || 0);
  const n = onThis + 1;
  return { n, of: n + triesLeftAfterNext(row, counts), overall: (row.attempts || 0) + 1 };
}

// The short "why" beside a waiting contact. META_ERRORS' titles are written for
// a failure list ("Meta chose not to deliver this one"), which reads oddly as a
// reason somebody is queued; these are the codes that actually queue people.
// Anything else falls back to the title, then to the bare code.
const RETRY_REASON = {
  '-2':   'no answer from Meta — waiting for its delivery report',
  '-1':   'a network problem on this server',
  4:      'the app\'s hourly API limit',
  80007:  'Meta\'s rate limit for this account',
  130429: 'Meta\'s throughput limit',
  1:      'a fault on Meta\'s side',
  2:      'a fault on Meta\'s side',
  133004: 'a fault on Meta\'s side',
  131000: 'a fault on Meta\'s side',
  131016: 'WhatsApp was briefly unavailable',
  131048: 'Meta\'s spam limit on this number',
  131049: 'Meta\'s per-person marketing limit',
  131066: 'the template\'s quality or price',
  131056: 'too many messages to this person at once',
  131057: 'Meta maintenance',
};
const retryReason = code =>
  (code == null ? null : RETRY_REASON[code] || META_ERRORS[code]?.[0] || `Meta code ${code}`);

// The explanation beside a waiting contact, with the tries LEFT derived from the
// ladder rather than read from META_ERRORS. That table's 131049 action says "up
// to three more times", which is true at the first refusal and false from try 3
// on — printed under "Try 3 of 4" it contradicted the line above it. So a
// waiting row gets the title (what happened) and a count computed with
// ladderPosition's own stop rule (what is left). explainError is unchanged for
// the failure log, where it is read at the first refusal and is true.
function triesLeftAfterNext(row, counts) {
  const ladder = backoffFor(row.ladder_code ?? row.error_code, counts);
  const cap = maxRetriesTotal(counts);
  let made = row.ladder_code != null ? (row.ladder_attempts || 0) : (row.attempts || 0);
  let total = row.attempts || 0, left = 0;
  while (made < ladder.length && total < cap) { made++; total++; left++; }
  return left;
}
function retryExplanation(row, counts) {
  const code = row.ladder_code ?? row.error_code;
  const what = META_ERRORS[code]?.[0] || retryReason(code) || 'Meta refused the last try';
  const left = triesLeftAfterNext(row, counts);
  return left === 0
    ? `${what} — this is the last try; if Meta refuses it too, the app stops trying.`
    : `${what} — if Meta refuses the next try too, the app makes ${left} more ${left === 1 ? 'try' : 'tries'}, then stops.`;
}

// When the LAST try for a waiting contact comes due if Meta refuses every one
// of them: its deadline, then each rung still left on its own ladder, each
// pushed past the night by `defer` exactly as the deadline writers push it —
// stopping where ladderPosition would declare the ladder exhausted. Pure, and
// `defer` injected, so test.js can project the quiet-hours shift while the
// suite runs with quiet hours off (services/messages.js passes deferIfQuiet).
//
// "About", never "at the latest": the daily cap, the send-time quiet-hours
// gate, a 131048 park and webhook latency can each push a real try later than
// this, and a failure webhook arrives after the try it is about. It is the
// shape of the ladder, not a promise.
function lastTryIfRefused(row, defer = t => t, counts) {
  const ladder = backoffFor(row.ladder_code ?? row.error_code, counts);
  const cap = maxRetriesTotal(counts);
  let at = row.retry_after;
  let made = row.ladder_code != null ? (row.ladder_attempts || 0) : (row.attempts || 0);
  let total = row.attempts || 0;
  while (made < ladder.length && total < cap) {
    at = defer(at + ladder[made]);
    made++; total++;
  }
  return at;
}

// ── Did a failed request ever reach Meta? ──────────────────────────────────────
// Only these prove it did not, so only these may be re-sent at once; ECONNRESET and a timeout cannot say.
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH',
                            'UND_ERR_CONNECT_TIMEOUT', 'EPROTO', 'DEPTH_ZERO_SELF_SIGNED_CERT',
                            'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
function requestNeverSent(err) {
  if (err?.beforeSend) return true;
  const c = err?.cause;
  const code = String(c?.code ?? c?.errors?.[0]?.code ?? err?.code ?? '');
  return NEVER_SENT.has(code) || /^ERR_(TLS|SSL)_/.test(code);
}

// Retry-After as delay-seconds or an HTTP-date; null when absent or unreadable.
function retryAfterMs(header, now = Date.now()) {
  const raw = String(header ?? '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

module.exports = { META_ERRORS, explainError, explainFor, usMarketingPause, US_PAUSE_EXPLAINED, requestNeverSent, BREAKER_RUN, tripsBreaker, retryAfterMs, CONFIRM_WAIT_MS, skipDisposition, SKIP_DISPOSITIONS, haltsCampaign,
                   SENDER_LEVEL, isSenderLevel, disableReasonFor,
                   RETRY_BACKOFF_MS, RETRY_LADDERS, backoffFor, MAX_RETRIES_TOTAL, ladderPosition,
                   maxRetriesTotal, retryCountsOf, validRetryCount, parseRetryCount, DEFAULT_RETRY_COUNTS, RETRY_COUNT_MAX,
                   RETRY_STEP_MS, CAP_STEP_MS, SENDER_LADDER_MS,
                   retryPosition, retryReason, retryExplanation, lastTryIfRefused };
