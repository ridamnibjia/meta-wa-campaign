'use strict';
const { CFG, LIMITS, OPT_OUT_LABEL, PRICES } = require('../config');
const { S, emit, log, todayKey } = require('../state');
const { W, WARMUP_PLAN, warmupStep, warmupCap, effectiveCap, graduated, dailyCount,
        capCount, capWindow } = require('./warmup');
const { counts: contactCounts } = require('./contacts');
const { countsForRun, progressForRun, funnelForRun, nextPending, billableForRun,
        nextRetryForRun, finishEstimate, lastRunSummary, strandedWork } = require('./messages');
const { rateFor, estimateCost, spentCost } = require('../lib/pricing');
const inbox = require('./inbox');
const { serviceMonth } = require('./servicecount');

// The single snapshot every client renders from. The counters are a GROUP BY
// over the current run rather than four integers kept in step by hand — which
// is what removes the drift class of bug: there is no number here that can
// disagree with the messages it counts.
function buildState() {
  const rate     = rateFor(S.config.templateCategory);
  const known    = contactCounts();
  const c        = countsForRun(S.currentRunId);
  // The queue is the source of truth for every progress number now. `billable`
  // is asked against the CURRENT enabled flags rather than the snapshot taken
  // when the queue was staged, so disabling someone moves the estimate straight
  // away instead of only once the loop reaches them.
  const p        = progressForRun(S.currentRunId);
  // Asked once and used twice: the tiles and the breakdown card must not be two
  // different reads of a table that a webhook can change between them.
  const f        = funnelForRun(S.currentRunId);
  const billable = billableForRun(S.currentRunId);
  const next     = nextPending(S.currentRunId);
  const retry    = nextRetryForRun(S.currentRunId);
  // Only asked once the first pass is over — every pending row is a retry row —
  // which is also the only time it can answer (messages.js:finishEstimate).
  // Skipping it otherwise keeps a running campaign's per-send rebuild as cheap
  // as it was.
  const finish   = p.retrying > 0 && p.pending === p.retrying ? finishEstimate(S.currentRunId) : null;
  const today    = dailyCount();
  return {
    phase:          S.phase,
    // Contacts ATTEMPTED, not contacts resolved. It was `p.sent + p.skipped`,
    // which the webhook ladder walked backwards: a failure webhook nulls the
    // wamid, the contact drops out of `sent`, and the progress bar on two
    // screens slid to the left while the run was still going forwards. What is
    // still owed to those people is `retrying`, which both screens already
    // render beside this number — the bar is not the place to say it twice.
    currentIdx:     p.attempted,
    total:          p.total,
    // The MESSAGE-TABLE view of this run: every outbound row stamped with it,
    // which includes test sends (/api/test-send stamps the current run but
    // stages no recipient). Kept because "what has this number actually sent"
    // is a real question and countsForRun is the only thing that answers it —
    // but no screen renders these. The tiles and the breakdown card both read
    // `funnel` below, so they cannot disagree with each other the way a tile
    // sourced here disagreed with the card under it.
    accepted:       c.accepted,
    delivered:      c.delivered,
    read:           c.read,
    // One source, not two added together. This was `S.failed + c.failed`: an
    // in-memory counter the loop incremented, plus a count over the message
    // rows. The same contact could be inside both — an API refusal is written to
    // the queue AND bumped the counter — so the tile over-reported, and a
    // restart zeroed the counter while the rows still remembered. `f.failed` is
    // the queue's own answer: contacts attempted, given up on, and not
    // undeliverable-by-number. Those are `f.unreachable`, beside it.
    failed:         f.failed,
    unreachable:    f.unreachable,
    skipped:        p.skipped,
    // Contacts a moment-based failure put back on the queue. They are neither
    // sent nor skipped, and a run is not finished while any remain — which is
    // why this is its own number rather than folded into either.
    retrying:       p.retrying,
    // Every contact in the run, in exactly one bucket, summing to `total` — the
    // one number set on this screen that is safe to add up. The counters above
    // come from two different tables and famously are not (see CLAUDE.md), which
    // is why "how many were delivered, failed, retried, never attempted" gets
    // its own derived object rather than being assembled in the browser.
    funnel:         f,
    nextRetry:      retry,
    // When the last retry comes due if Meta keeps refusing — "done by about".
    // null until everyone has had a first try; see finishEstimate for why.
    finish,
    // Contacts a PREVIOUS run still owes a message to. Nothing walks an old
    // run's queue, so these people are never reached and no other number on this
    // screen counts them — the funnel is scoped to the current run by design.
    // One aggregate over an indexed grouping, and it is normally an empty
    // result: the common case is a run that finished with nothing left in it.
    stranded:       strandedWork(S.currentRunId),
    // What the last send actually did, read from campaign_runs rather than from
    // the current run — so it still answers the question after a Reset, which
    // is exactly when it gets asked.
    //
    // Handed the four aggregates already computed above. The last run IS the
    // current run except in the moments after a Reset, and this function runs on
    // every broadcast — once per message sent — so re-asking was four queries
    // per send, one of them a three-table join, for numbers sitting in scope.
    lastRun:        lastRunSummary({ runId: S.currentRunId, progress: p, counts: c, funnel: f, nextRetry: retry, finish }),
    dailyCount:     today,
    // The count the cap IN FORCE is compared against, and the window it counts
    // over (contract C1). While the warm-up rung governs that is the last 24
    // hours — Meta's own window — and a different number from `dailyCount`,
    // which stays the IST day and means "today" wherever it is shown. Published
    // rather than left to the client, so the tile cannot rebuild the rule.
    capCount:       capCount(today),
    capWindow:      capWindow(),
    // null means no ceiling at all — the ladder is finished (or off) and no cap
    // of the operator's own is set. The UI must render that as "no cap", never
    // as 0: `num(null)` is "0", which reads as a number that blocks every send.
    dailyCap:       effectiveCap(),
    quality:        S.quality,
    warmup: {
      enabled: W.enabled,
      plan:    WARMUP_PLAN,
      step:    warmupStep(),
      cap:     warmupCap(),
      daysSent: W.days.length,
      sentToday: W.days.includes(todayKey()),
      // The ladder has been walked and quality held: this number is out of
      // warm-up and Meta's messaging tier is the real limit.
      graduated: graduated(),
    },
    // Estimate is what the whole list would cost; spent counts only delivered
    // messages, because that is what Meta actually charges for.
    //
    // `f.delivered`, not `c.delivered`: both count delivered contacts, but the
    // funnel counts them on the QUEUE and countsForRun counts them in the
    // messages table — which also holds test sends, stamped with the current run
    // by /api/test-send but never staged as recipients. Billing five test sends
    // against the campaign's spend overstated it against an estimate derived
    // from the queue, so the two halves of this object disagreed about which
    // people they were describing.
    pricing: {
      currency:  PRICES.currency,
      rate,
      rates:     { MARKETING: PRICES.MARKETING, UTILITY: PRICES.UTILITY, AUTHENTICATION: PRICES.AUTHENTICATION },
      category:  S.config.templateCategory,
      billable,
      estimate:  estimateCost(billable, rate),
      spent:     spentCost(f.delivered, rate),
      remaining: estimateCost(Math.max(0, billable - f.delivered), rate),
    },
    // This IST month's service messages (replies, inbox files, forwards): one covering range seek, asserted on the plan.
    service:        serviceMonth(),
    // unreadCount, never summary(): buildState runs once per message sent, and
    // summary() builds the whole thread list to answer one integer.
    inboxUnread:    inbox.unreadCount(),
    pauseReason:    S.pauseReason,
    // The instant a night pause ends (05:00 IST), or null — so every screen can
    // say "Night pause — sending resumes today, 5:00 am" in the reader's terms.
    nightPauseUntil: S.phase === 'paused' ? S.nightPauseUntil : null,
    config:         S.config,
    configured:     !!(CFG.phoneNumberId && CFG.accessToken),
    // Media headers need Meta's Resumable Upload API, which keys on the app id.
    // Surfacing it here is what lets the composer grey the option out rather
    // than accepting an upload and failing at submit time.
    mediaHeadersAvailable: !!CFG.appId,
    currentContact: next ? { name: next.name, dialStr: next.phone } : null,
    limits:         LIMITS,
    // OPT_OUT_LABEL stays: it builds the quick-reply button and matches the
    // inbound reply. The COUNT is now every disabled contact, whatever turned
    // them off — an opt-out, an operator, or an undeliverable number.
    contacts:       known,
    disabledCount:  known.disabled,
    optOutLabel:    OPT_OUT_LABEL,
  };
}

// ── Coalesced, because buildState() is not cheap and every caller is a firehose ─
// One buildState() is eight aggregates over four tables, one of them a
// three-table join. It is called after every send, after every webhook envelope,
// after every phase change and after every queue write — and Meta batches
// statuses, so a busy minute is hundreds of full rebuilds pushed down the socket
// to render numbers that changed by one. A browser paints once either way.
//
// Leading edge fires straight away, so a single event still feels instant. The
// trailing edge is what makes this safe rather than lossy: a broadcast dropped
// inside the window is not dropped, it is deferred to the end of it, so the LAST
// state is always delivered. Nothing here is a cache — every send is a fresh
// derivation, so a client can never be shown a stale number, only a slightly
// late one.
//
// unref'd: a pending repaint must never be the reason the process stays alive.
//
// The window STRETCHES with the cost of the rebuild it follows. A fixed 250 ms
// was sized by event rate alone, and buildState() grows with the run: ~3 ms at
// 775 contacts, a third of a second at 100k. Once one rebuild outlasts the
// window, rebuilding state is all the event loop does, and webhook ACKs queue
// behind it. Four times the last rebuild holds rebuilding to about a quarter of
// the loop at any size; below ~62 ms the floor wins, so a run of today's size
// never sees a difference.
const MIN_BROADCAST_MS = 250;
const coalesceDelay = buildMs => Math.max(MIN_BROADCAST_MS, 4 * buildMs);

// One coalescer around one `send`. A factory only so test.js can drive the real
// window with a rebuild it controls; the app has exactly one, below.
function coalesce(send) {
  let timer = null, missed = false, stretched = false;
  return function fire() {
    if (timer) { missed = true; return; }
    const t0 = performance.now();
    send();
    const took = performance.now() - t0;
    const wait = coalesceDelay(took);
    // Once, the first time: the operator learns this ceiling exists months
    // before it hurts, and a log line per stretch would be its own firehose.
    if (wait > MIN_BROADCAST_MS && !stretched) {
      stretched = true;
      log('warn', `A state rebuild took ${Math.round(took)}ms — live updates now coalesce every ${Math.round(wait)}ms so sends and webhooks stay responsive`);
    }
    timer = setTimeout(() => {
      timer = null;
      if (missed) { missed = false; fire(); }
    }, wait);
    timer.unref?.();
  };
}

const broadcast = coalesce(() => emit('state', buildState()));

module.exports = { buildState, broadcast, coalesce, coalesceDelay };
