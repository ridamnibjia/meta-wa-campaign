'use strict';
const { maskPhones } = require('./lib/mask');
const { CFG } = require('./config');

// ── Campaign state ─────────────────────────────────────────────────────────────
// Counters and the send queue. Persisted by services/campaign.js and
// services/messages.js — this module only owns the shape.
// The send queue is NOT here. It lives in run_recipients, keyed on the current
// run, and the resume point is derived from it — see services/messages.js. What
// is left is pacing state a database row has no opinion about.
const S = {
  // 'waiting' is running-but-idle: every contact left is on the retry ladder and
  // the loop is asleep until the earliest of them comes due. It is deliberately
  // not 'paused' — nobody paused it, and it resumes itself.
  phase:      'idle',   // idle | running | waiting | paused | done
  // `failed` is gone too, and for the same reason as the two below. It was an
  // integer the loop incremented for a send the Graph API refused, and
  // buildState added it to a count over the message rows — two sources for one
  // number, with the same contact inside both (an API refusal is ALSO written to
  // the queue as skipped_reason='failed'). The tile over-reported, and a restart
  // zeroed the integer while the rows still remembered. The queue answers it now:
  // services/messages.js:funnelForRun.
  // dailyCount and dailyDate are deliberately gone. Today's send count is a
  // query over the message rows — services/warmup.js:dailyCount() — so a send
  // Meta accepted and then refused stops counting against the cap the moment
  // the failure webhook lands, and there is no integer left that a restart, a
  // midnight rollover or a webhook can leave disagreeing with the rows.
  currentRunId: null,   // campaign_runs.id — scopes every derived counter
  failLog:    [],       // last 50 failures
  quality:    null,     // last quality_rating seen from Meta — gates the warm-up climb
  config: {
    delaySec:         2,
    // 0 is "no limit of mine" — Meta's messaging tier, and the warm-up ladder
    // while it is still running, are the ceilings. It shipped as 1000, which is
    // a number nobody chose: it survived in campaign.json long after the warm-up
    // ladder had graduated, so the screen said "Meta's tier is the limit now"
    // over a cap this file had invented, and campaigns stopped at a thousand
    // with nothing anywhere naming what stopped them. A cap the operator wants
    // is one they can type; a cap they never asked for should not exist.
    dailyCap:         0,
    templateName:     CFG.templateName,
    templateLanguage: CFG.templateLanguage,
    templateCategory: CFG.templateCategory,
    templateStatus:   null,   // APPROVED | PENDING | REJECTED — gates /api/start
    // Set by adoptTemplate when the body or header carries a named variable
    // ({{first_name}}) — this app only fills positional {{1}}, {{2}}…, and
    // /api/start reads this to refuse with a sentence instead of sending the
    // placeholder text verbatim. null otherwise.
    templateUnsupported: null,
    paramCount:       0,      // number of {{n}} in the active template body
    paramValues:      [],     // one per {{n}}: { source: 'name' | 'fixed', value }
    templateBody:     null,   // the approved, UNRENDERED body — snapshotted onto each run
    headerFormat:     null,   // null | 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT'
    headerAssetId:    null,   // media_assets.id sent as this campaign's header
    // Route MARKETING template sends through Meta's Marketing Messages API
    // (/marketing_messages) instead of /messages — delivery-time optimisation
    // on Meta's side, measurably fewer refusals. Off by default: it needs a
    // one-time ToS acceptance on the WABA, and until that is done Meta routes
    // the send back through the Cloud API anyway (CLOUD_API_FALLBACK), so
    // turning it on early is safe but pointless.
    mmLite:           false,
    // How many times an ordinary retryable failure is retried, three hours
    // apart, and how many times a 131049 (Meta's per-person marketing cap) is,
    // one day apart. Two settings on purpose — see lib/errors.js above
    // backoffFor. Whole numbers 0–10; these defaults are how the app shipped.
    retriesDefault:   5,
    retries131049:    3,
    // Forwarding (Settings › Forwarding, services/forward.js): every inbound
    // message is copied to one person's own WhatsApp. Off until an operator
    // turns it on with a number. forwardTo is the normalised wa_id, '' when
    // unset. forwardRemindMins is how long before that person's 24-hour window
    // closes the free "reply to keep forwarding on" reminder goes out; 0 = none.
    forwardEnabled:    false,
    forwardTo:         '',
    forwardRemindMins: 120,
    // When forwarding was last switched on. A redelivered or replayed message
    // older than this is not queued — turning it on must not forward history —
    // while one newer than it is, which is what recovers a message whose
    // enqueue a crash interrupted.
    forwardEnabledAt:  0,
  },
  pauseReason: null,
  // When the loop is parked for the night, the instant it resumes (05:00 IST).
  // In memory only, beside pauseReason: the screens render it as "today, 5:00
  // am" at read time, which a stored sentence cannot do. null otherwise.
  nightPauseUntil: null,
  logs:        [],
};

// The loop's control flags. Kept together so routes can flip them without
// importing the loop itself.
const flags = { running: false, stopFlag: false, pauseFlag: false };

// The configured ladder counts, as the object every lib/errors.js ladder
// function takes. One builder, so the send entrance, the webhook entrance, the
// finish estimate and the report all ask with the same numbers.
const retryCounts = () => ({ retriesDefault: S.config.retriesDefault, retries131049: S.config.retries131049 });

// Which phases mean "a campaign is under way". It lives here, next to S.phase,
// because three modules ask the question and two of them had grown their own
// copy of the list — and this list is load-bearing: 'waiting' is the retry
// phase, it is what campaignBlocker() refuses a second Start on, and dropping
// it from one copy is how a second loop gets onto one queue.
const ACTIVE_PHASES = ['running', 'waiting', 'paused'];

// `flags.running` is in the test deliberately, and it is the half that matters:
// a Stop sets the phase to idle immediately, but the loop is still inside an
// await for up to a second afterwards.
const campaignActive = () => flags.running || ACTIVE_PHASES.includes(S.phase);

// ── Socket registry ────────────────────────────────────────────────────────────
// server.js hands the io instance over once it exists. Every module emits
// through here rather than importing express/socket.io, which keeps the service
// layer free of transport concerns.
let io = null;
const setIO = instance => { io = instance; };
const emit = (event, payload) => { if (io) io.emit(event, payload); };

// Every line is masked here, once, so no caller can forget (owner decision: numbers hidden in logs).
function log(level, msg) {
  msg = maskPhones(msg);
  const entry = { level, msg, time: new Date().toLocaleTimeString('en-IN', { hour12: false, timeZone: 'Asia/Kolkata' }) };
  S.logs.push(entry);
  if (S.logs.length > 500) S.logs.shift();
  emit('log', entry);
  console.log(`[${entry.time}] [${level.toUpperCase().padEnd(7)}] ${msg}`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function todayKey() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); }

module.exports = { S, flags, retryCounts, ACTIVE_PHASES, campaignActive, setIO, emit, log, sleep, todayKey };
