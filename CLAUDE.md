# CLAUDE.md

A self-hosted WhatsApp Cloud API campaign manager for one business. Node 22.5+,
four dependencies, no build step.

Every session starts cold without this file. It records the decisions that are
not visible in the code, and the ones that look like they could be changed but
should not be.

## Running it

```bash
npm start          # node server.js
npm test           # node test.js — no framework, no fixtures
npm run dev        # node --watch server.js
```

`npm test` is the whole suite and takes about twenty seconds — it drives the
real campaign loop and real HTTP servers. Run it before every commit. It is
hermetic: an in-memory database, temp directories for uploads, media and every
state file (`WA_DATA_DIR`), fake Meta credentials set before the app loads, and
test servers bound to `127.0.0.1` — so it never touches the repo's own state
files, never reaches Graph with a real token, and passes in a fresh clone, a
worktree and CI (`.github/workflows/test.yml`).

## Layering

```
routes → services → lib → config
```

Enforced by convention and worth keeping: **nothing in `lib/` knows about
Express, nothing in `services/` knows about HTTP, and `config.js` imports
nothing.** That is what lets `test.js` call the real logic with no server and no
mocks.

`lib/` must not import `lib/db`. When a pure helper needs a database answer, pass
it in — `billableCount(contacts, isDisabled)` takes a predicate for exactly this
reason.

`server.js` is wiring only. It re-exports the service surface so `test.js`
imports from one place.

## The database

`node:sqlite`, built into Node 22.5+. **Not `better-sqlite3`** — two previous
Linux deploys of this project were broken by npm native bindings, and a
self-hoster hitting a native compile failure has no way to diagnose it.

Schema lives in one `SCHEMA` string in `src/lib/db.js`, every statement
`IF NOT EXISTS`, so boot is idempotent and a schema addition is a line of code
rather than a migration framework. New columns on existing tables go through
`addColumn()`, which reads `PRAGMA table_info` first because SQLite has no
`ADD COLUMN IF NOT EXISTS`.

`SCHEMA` is a JavaScript template literal. **Do not put backticks in the SQL
comments** — they terminate the string, and the error you get points at the
comment rather than at the cause.

Pragmas: `journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`.
WAL is not about in-process concurrency — there is one `DatabaseSync`
connection on one thread. It buys one WAL fsync per commit under FULL (the
rollback journal pays two) and lets external readers, such as the nightly
`VACUUM INTO` backup, read without blocking the app.
FULL rather than NORMAL is deliberate: NORMAL fsyncs at checkpoints only, so a
committed webhook survives a process crash but not a power loss — and a lost
webhook cannot be re-fetched from Meta's push-only API, which would make the
200 OK a lie.

### Tables

| Table | Holds |
|---|---|
| `webhook_events` | Raw envelopes, written before the 200 OK. `processed_at IS NULL` means it needs replay. |
| `threads` | One per `wa_id`. `last_inbound_at` drives the 24-hour window. |
| `messages` | Both directions. `wamid` primary key is the dedupe. |
| `media` | Inbound descriptors, and bytes once an operator asks (or at once, `WA_MEDIA_AUTOSAVE`). `provisional` = previewed, not yet kept. `deleted_at` = deleted here on purpose. |
| `media_assets` | Operator uploads — template headers and inbox sends, deduped on sha256. Never swept. |
| `templates` | What we submitted. Meta stays the source of truth for `status`. |
| `contacts` | The customer list and the one `enabled` switch. |
| `suppressed` | The opt-out, kept apart from the contact it is about, so it outlives a deleted row. |
| `csv_uploads` | Provenance: what each upload did, including rows it could not read. |
| `campaign_runs` | One per upload/start. Scopes every derived counter. Re-stamped at the first Start; `stopped_at`/`stop_note` when Stop or Reset ended it. |
| `run_recipients` | The send queue on disk. Resume point is derived from it. |
| `forwards` | Forwarding queue to the mirror number, one row per inbound wamid. Pending = `sent_at IS NULL AND gave_up_at IS NULL`. |
| `forward_reminders` | One claim row per mirror window, so the pre-close reminder goes once. |
| `known_devices` | SHA-256 of each browser's `wa_device` cookie, issued on a correct password. Signs nobody in; it skips the login queue a flood builds. |
| `forward_links` | A private 24-hour download link per forwarded file WhatsApp will not carry. Only the token's SHA-256 is stored. |
| `forward_cap_notes` | One claim row per sender per hour, so the "sent N more files" note goes once. |
| `service_notices` | One claim row per month per threshold (800, 1,000), so each service-count warning is logged once. |
| `audit_log` | Who did what: every state-changing request and every export, with session, device and IP. Kept 365 days. |
| `repairs` | One row per one-time data repair that has run, with its summary. The marker is what stops it running twice. |
| `template_events` | What Meta changed about a template, in order: `category`, `category_soon`, `status`, `quality`. `seen_at` is the banner's dismissal, never a delete. |
| `template_seen` | The last category, status and quality this server saw per (name, language), so a change found by polling is a change. |

## Decisions that look changeable but are not

**Counters are derived, never incremented.** `countsForRun()` is a `GROUP BY`
over `messages`. There is no integer anywhere that can disagree with the rows it
counts. Do not add one back.

**`campaign_runs` has no `ended_at` and no `status` column, deliberately.**
Ended-at is `max(attempted_at)` over that run's `run_recipients`; status is
derived from what is left pending — `in-progress`, `completed`, `incomplete`. A
stored `ended_at` would need writing on the normal finish, on Stop, on the ladder
exhausting and after a crash-and-resume: four places to forget, and a forgotten
one shows a campaign that never ended. Same rule as the counters, and there is a
test asserting neither column ever appears. The one stored fact about an ending
is `stopped_at` (+ `stop_note`), the upgrade this paragraph used to name for the
day "stopped" drove a decision — it does now (see "Stop is final" below). It is
written by `/stop` and `/reset` alone, never cleared, and status stays derived: a
stopped run's queue is closed out, so it reads `completed`, and the history line
under it says who ended it. `incomplete` now means only pending rows on a run
nothing walks — a superseded run, or one stopped before Stop closed queues out.

**`runDetail` returns null for an unknown id, never the current run.** A stale
bookmark that quietly renders a different campaign reads as an answer, and the
operator acts on it. The route turns null into a 404.

**The read count undercounts, and the UI must keep saying so.** WhatsApp only
sends a `read` status when the recipient has read receipts switched on. Presented
as a plain open rate it is a number an operator would make real decisions on, and
it is not that number — delivered is. `STATUS_RANK` already counts a `read` that
arrives with no preceding `delivered` as both, because Meta does not promise
status order. Do not remove the caveat from the History view to tidy it up.

**`countsForRun` counts people, not rows.** It used to be `count(*)` over
`messages`, which was the same thing while one contact meant one outbound row per
run. The webhook retry ladder below breaks that: a contact Meta accepted and then
refused gets a second send, so `accepted` read 6 on a run of 5 and the recovered
contact sat in `failed` beside their own `delivered`. The query groups by `wa_id`
and takes each contact's best outcome, with `failed` ranked *below* every other
status — the opposite of `STATUS_RANK`, deliberately. That rank is about one
wamid, where a failure is terminal and a later `delivered` for it is a stale
redelivery; this one is about one person across several attempts, where any
attempt that landed is the answer.

**The bucket rule is ONE SQL string, and the list is filtered on it.**
`BUCKET_CASE` in `services/messages.js` is interpolated into both `funnelQ` (the
counts) and `recipientsQ` (the contacts), and the half SQL cannot express —
`gaveUp` splitting into `failed` vs `unreachable` by `skipDisposition` — is
`bucketOf()`, which both call. So clicking "12 failed" in History filters on the
identical rule that produced the 12. A second hand-written CASE, or the view
re-deriving an outcome from `skipped_reason` and `status` the way `history.jsx`
used to, is how a list quietly stops matching the number above it. The Funnel
component asserts both invariants on screen: the buckets summing to `total`, and
each opened list's length matching its own count. There is a test that groups
`recipientsForRun` by bucket and compares it to `funnelForRun` field by field.

**`S.failed` is gone — Failed comes from the queue only.** It was an in-memory
integer the loop incremented, and `buildState` did `S.failed + c.failed`: a
counter plus a count over `messages`, with the same contact inside both, because
an API refusal is ALSO written to the queue as `skipped_reason = 'failed'`. The
tile over-reported, and a restart zeroed the integer while the rows still
remembered. `buildState().failed` is now `funnel.failed`, with `unreachable`
beside it rather than folded in. That does mean the tile counts only contacts
that have a `run_recipients` row: a failed *test send* is not a campaign contact
and no longer appears there, which is correct. Do not add the counter back.

**The app must not suggest re-sending marketing copy as UTILITY.** Both
`errors.js` (131049) and the skip report used to. The category describes what the
message IS — transactional content the customer is expecting — not which cap it
avoids; promotional copy submitted under it is category misuse, which Meta
re-categorises or rejects, and repeat offences cost the quality rating that gates
the messaging tier. The retry ladder is the answer to 131049 and it is already
running. Say that instead.

**`funnelForRun` is the one set of numbers on screen that DOES add up.** Every
row in `run_recipients` lands in exactly one bucket — `delivered`, `sent`,
`pending`, `retrying`, `stopped`, `failed`, `unreachable`, `optedOut` — and they
sum to `total`, which is the CSV. It exists because the stat tiles could not answer
"what happened to my list": `failed` and `retrying` sat side by side with no way
to tell whether one contained the other (it does not), and there was nowhere at
all for the contacts nothing would even attempt. `read` is deliberately shown
*inside* `delivered` rather than beside it, and is the only figure on the card
that is a subset rather than a slice — counting it as its own bucket would make
the rows miss `total` by exactly the number of people with read receipts on. The
Dashboard and History both render it from `ui.jsx:Funnel`, and that component
asserts the sum out loud rather than trusting it. `unreachable` gathers both
halves of one fact: a contact attempted here who came back `131026`, and one an
*earlier* run already switched off with `failed_hard` and so was never attempted.
Which codes qualify is `skipDisposition`, never a second list.

**Today's send count is a query, and a refused send hands its slot back.**
`S.dailyCount` is gone. `warmup.js:dailyCount()` is `sentSince(startOfIstDay())`,
a `GROUP BY wa_id` over `messages` that drops any contact whose every send today
is `failed`. Meta accepts most sends with a 200 and refuses minutes or hours
later over the status webhook — that is how 131049 and most quality blocks
actually arrive — and the incremented counter had already spent that slot
permanently: a day of 800 accepts with 200 refusals parked the loop overnight on
600 real messages. Counted per CONTACT, not per row, because the retry ladder
writes a second outbound row for the same person and Meta's own limit is on
unique recipients per 24h. It filters `type = 'template'`: `services/inbox.js`
writes free-form replies into the same table, those go out inside the 24-hour
service window, are not marketing, and Meta does not count them against the
messaging tier this cap exists to respect — answering a customer must not spend a
campaign's allowance. `sendingDays()` filters the same way for the same reason.
`/api/reset` deliberately does **not** zero the count: a Reset is an operator
tidying their screen, not a claim that today's messages never went out.

**The warm-up ladder ENDS, and graduation is asked of the RUNG, not the day
count.** `graduated()` is `rawStep() >= WARMUP_PLAN.length && quality is not
RED/YELLOW`, and `warmupCap()` then returns null. It was
`W.days.length >= WARMUP_PLAN.length`, which was off by a whole rung:
`markWarmupDay()` appends today after the FIRST send of the day, so on the top
rung's own day the length reached the plan length one message in and the ceiling
lifted for the rest of that day — the real ladder was 20 → 50 → 100 → 250 → 500
→ uncapped, which is not the ladder the README documents. `rawStep()` is
`warmupStep()` before the clamp, and it is unclamped precisely so the value past
the last rung can distinguish "the top rung, today" from "the ladder is behind
us"; clamping first made those two indistinguishable. There is a test for the top
rung holding for its whole day. The ladder's job is to prove a
new number sends steadily; once it has, Meta's messaging tier is the real limit
and a homemade 1000 on top of it refuses campaigns the account is entitled to
send, with nothing on screen saying which cap said no. It is re-checked every
call, not persisted, so a quality slip puts the number back — falling quality is
exactly when volume should come down. Nothing about it is per-account: every
install still walks the full ladder from rung one, and there is no business's
number written down anywhere in this repo. `S.config.dailyCap = 0` is the
operator's own "no cap", and `effectiveCap()` returns null when neither applies —
**null is no ceiling, not zero**, and every view must render it as such, because
`num(null)` is `"0"` and reads as a cap that blocks every send. The config route
uses an explicit presence check rather than `if (dailyCap)` for the same reason.

**The app ships with `dailyCap: 0`, and the tile names the cap actually in
force.** The default was `1000` — a number this repo invented, not one any
operator chose — and `campaign.json` persists it on the first save, so it
outlived the warm-up ladder it was shadowing. Production ran for weeks showing
`0 / 1,000` under the caption "Warm-up complete — Meta's tier is the limit now":
two true sentences and one impossible screen, with campaigns stopping at a
thousand and nothing anywhere naming what stopped them. `effectiveCap()` was
right throughout; the caption printed the warm-up sentence whatever the number
above it was. `dashboard.jsx` now derives `capSource` from `config.dailyCap`
against the published cap and says which ceiling won — your own cap (the only one
that screen can turn off), today's warm-up rung, or none at all. There is a test
that re-requires `src/state.js` from a pristine module cache to assert the
shipped default, because every other test writes to the shared `S`. A cap the
operator never chose is a cap they cannot find to turn off.

**`warmup.json` is reconciled against the message rows at every boot.**
`reconcileWarmupDays()` merges the distinct IST send-days in `messages` into
`W.days`. That file is the smallest and most losable thing in a deployment — it
is not in the database backup a self-hoster actually takes — and losing it put a
number that had been sending for months back on rung one at 20 a day, with
nothing explaining why every campaign suddenly stopped at 20. It merges rather
than replaces (either source knowing about a day is evidence the day happened)
and is idempotent. A day whose every send Meta refused is not a sending day: it
is no evidence the number sends steadily, which is the only thing the ladder
measures.

**One place decides that a number is undeliverable.**
`campaign.js:suppressIfPermanent()` is called by all three paths that can learn
it — the send response, the delivery-failure webhook, and a test send — so none
of them can grow its own idea of which codes mean "could not be reached". It routes
through `skipDisposition() === 'permanent'` and `disable(…, disableReasonFor(code))`
— `'failed_hard'` for a number that cannot receive, `'opt_out'` for 131050 —
which writes both the `contacts` row and the `suppressed` row and is a no-op when
the contact is already off for that reason, so webhook redeliveries and envelope
replays cost nothing. The suppression outlives the contacts row, so re-uploading
the CSV brings the person back already switched off.

**Pause / Resume / Stop live in a sticky bar at the top of the Campaign screen,
and are not repeated in step 3.** They used to exist only at the bottom of a
column that grows a template composer, a preview and a skip report above them —
a scroll away from the one control an operator wants in a hurry, and "I could not
find Stop" is measured in messages sent. Two copies would be two things to keep
in step; the bar renders only while a campaign is actually under way.

**Every number on a screen comes from the funnel, and `countsForRun` renders
nowhere.** The Dashboard tiles and the breakdown card under them used to be
split — `accepted`/`delivered`/`read` from `countsForRun` (the `messages` table)
beside `failed`/`unreachable` from `funnelForRun` (the queue) — so a tile could
disagree with the row directly beneath it, and did. The everyday way in is a test
send: `/api/test-send` stamps its message row with the current run *deliberately*,
so the operator watches accepted → delivered → read in front of them, but it
stages no `run_recipients` row. That moved the top three tiles and nothing else.
`pricing.spent` had the same split against an estimate derived from the queue.
Both now read the funnel. `buildState` still publishes `accepted`/`delivered`/
`read` because "what has this number actually sent" is a real question and
`countsForRun` is the only thing that answers it — but nothing renders them, and
nothing new should. `Funnel`'s `live` prop is the same rule for wording: a parked
retry row looks identical whether a loop is about to pick it up or the campaign
was stopped an hour ago, so History passes `status === 'in-progress'` rather than
letting the card guess.

**Never add a message count to a queue count.** `countsForRun` counts contacts in
`messages`; `progressForRun` counts contacts in `run_recipients`. The same
failure appears in both — a webhook failure is inside `accepted` *and* inside
`failed`; an API refusal is inside
`S.failed` *and* inside `skipped`, because it is written to the queue as
`skipped_reason = 'failed'`. The dashboard summed them and read "74 of 57
processed, 130%". Anything meaning "contacts attempted" reads `currentIdx`
(`p.attempted`) — one table, one question.

**`currentIdx` counts contacts ATTEMPTED, and that is the only figure here that
cannot go down.** It was `p.sent + p.skipped`, which the webhook ladder walks
backwards: `requeueAfterDelivery` nulls the wamid so `nextPending` can see the
row again, the contact leaves `sent`, and the `[663/775]` in the log and the
progress bar on two screens counted *down* while the run was going forwards —
which reads as the loop starting over. `progressForRun().attempted` is
`sent + skipped + retrying`, and it is monotonic because a row leaves "never
tried" exactly once and can never return to it. The loop's own index adds one
only for an untried row (`c.skipped_reason` is what `nextPending`'s two halves
are told apart on), so a contact on their second go is not counted twice and the
index can never pass the total. What is still owed to a requeued contact is
`retrying`, which every screen already renders beside this number — do not fold
it into the bar as well, and do not "fix" the bar back to counting resolutions.

**`countsForRun(null)` returns zeroes.** `run_id IS NULL` is not "no campaign" —
it is the bucket inbox replies and migrated legacy rows deliberately land in.
Querying it for a null run reports every reply as campaign traffic.

**The resume point is a query, not a counter.** `run_recipients` is walked with
`WHERE wamid IS NULL AND (skipped_reason IS NULL OR (skipped_reason = 'retry' AND
retry_after <= ?)) ORDER BY seq LIMIT 1`. The queue stamp and the message row
commit in ONE transaction once Meta answers (`messages.js:recordCampaignSend`),
so neither can exist without the other; the residual risk is one duplicate — a
crash between Meta's accept and that commit — never an omission. A request that
timed out unanswered is not that case: it is parked as `-2` and settled by its
status webhook (see "Sends that never answered" below). The previous design saved
an index, and an index a crash leaves ahead of reality silently skips people.

**The retry deadline is a column, not a timer.** A failure `skipDisposition()`
calls `retry` gets `skipped_reason = 'retry'` plus `retry_after`, and becomes
pending again by widening the query above — not by a second queue the loop has to
merge, and not by a `setTimeout` that a restart forgets. `attempts` is
incremented in SQL for the same reason: read-modify-write in JS hands the contact
a free extra attempt on every crash. The rung heights come from
`backoffFor(code)` — three hours apart by default, a day apart for 131049.
`retrying` is counted apart from `skipped` — folding it in would report a run
finished with people still owed a message, which is the leak the ladder exists to
close.

**Two ladders, not one, and 131049's is day-scale.** The ladder was five rungs
of three hours for every retryable code, and for 131049 that was actively
harmful: **131049 is Meta's per-user marketing cap — a rolling, per-person
window counted across every business that messages that person**, and Meta's
own per-user-limits page says wait AT LEAST 24 hours before resending AND that
repeated resends inside a 24-hour window can extend the block by up to another
24 hours. Five retries in fifteen hours was hammering the cap it was retrying.
`backoffFor(code, counts)` in `lib/errors.js` hands BOTH entrances the
code's own ladder: 131049 gets rungs of 24h (the industry norm — WATI retries
daily for up to 7 days, Gallabox 24/12/12, WANotifier and QuickReply 3×24h),
131048 (the sender-level spam throttle) gets 4h/12h/24h, and everything else
gets rungs of three hours. HOW MANY rungs the default and 131049 ladders have is
the operator's, in Settings — see "Retry counts are the operator's" below, an
owner decision that supersedes the old "do not shorten either ladder". What is
not negotiable is the spacing: 131049's rungs stay a day apart whatever the
count, and no count zeroes 131049 — the cap belongs to the recipient, not to
the attempt. Reaching capped people reliably means the 24-hour service
window — a template that invites a reply, then a free-form send — which is what
`sendMedia` exists for.

**The ladder has two entrances, and the webhook one is the busy entrance.** Meta
answers most sends with HTTP 200 and a wamid and only refuses to deliver minutes
or hours later, over a `statuses[].status = 'failed'` webhook. `scheduleRetry`
only ever saw the send-time half, so the code the ladder was lengthened *for*
almost never reached it: the run closed "5 of 5 sent, 1 failed" and that contact
was never tried again. `applyStatus` now returns a descriptor on the transition
into `failed` and `services/ingest.js` hands it to `handleDeliveryFailure` in
`services/campaign.js` — the descriptor, not the decision, because
`services/messages.js` does not import the loop. It un-stamps the `wamid` so
`nextPending` can see the row again, which is the only thing that makes a
resolved row pending. It runs on the webhook thread and never interrupts the
loop: a campaign still sending reaches everyone untouched first and picks the
parked failures up when their deadline comes due. A run that already ended is
restarted, gated on `S.phase === 'done'` — the one phase that means the loop ran
out of work by itself. A Stop leaves `idle` and a Reset drops the run id, and a
webhook must not resurrect a campaign the operator ended.

**The ladder only reopens the CURRENT run.** `handleDeliveryFailure` returns
`stale` when `runId !== S.currentRunId`, before it touches the queue. Only
`S.currentRunId` has anything walking it: a campaign finishes, the operator
uploads a new CSV — which opens a new run and makes it current — and then a late
failure webhook arrives for the old one. Requeuing there un-stamped a wamid
nothing would ever re-send, so the finished run flipped from `completed` to
`incomplete`, the contact moved out of `delivered`/`sent` into `retrying`, and
the breakdown card promised an attempt that had no loop to make it. The failure
is still recorded on the message row by `applyStatus` — the send really did fail
— which is the honest outcome for a run that is over. A stopped run is over in the
same sense, and gets `'stopped'` for the same reason, current or not.

**Both webhook writes are guarded on something that changes.** The requeue is
`WHERE run_id = ? AND phone = ? AND wamid = ?` and only fires on the transition
*into* `failed`. Meta redelivers statuses and the Diagnostics replay button
re-runs stored envelopes, so an unguarded version would walk a contact down the
whole ladder without a single extra attempt being made — and would un-send a
newer attempt when a stale failure for an older wamid arrived late.

**A fault that fails every send pauses the campaign; one row's fault skips one
row.** `haltsCampaign()` in `lib/errors.js` is a whitelist beside
`skipDisposition` — token/permission, billing, account restriction, template
codes, 131063 — and the loop checks it before every other branch on a failed
send: it sets `pauseFlag` (so the loop stays awake, and `/api/resume` treats a
flag-parked pause as operator-resumable — the sleepUntil pauses never set the
flag), phase `paused`, and a `pauseReason` naming the code, with the contact
left PENDING. Before this, an expired token burned the whole remaining list
into identical `failed` rows at delaySec intervals — a thousand-line report of
one fact, each line costing an attempt. Deliberately not every `fix` code:
131009 / 132005 / 132012 / 131021 are one row's problem, and pausing a campaign
over one bad CSV cell is the opposite failure. A crash during the halt is fine:
`pauseReason ≠ USER_PAUSE`, so `resumeIfInterrupted` retries once, hits the
same fault, and re-pauses — the probe costs one send.

**The Marketing Messages API switch is on for a fresh install, off for an
upgrade that never chose, and only for MARKETING.** Marketing over plain
`/messages` ends on 13 Apr 2027 for new accounts and 13 Oct 2027 for everyone, so
`state.js` ships `mmLite: true`; `loadCampaign` sets it false for a saved
campaign.json that has no `mmLite` key, because flipping an existing deployment's
routing on upgrade is a change nobody chose. It is locked while a campaign is live.
`S.config.mmLite` routes template sends to `/PHONE_NUMBER_ID/marketing_messages`
when the adopted template's category is MARKETING — the endpoint rejects every
other category, so the gate lives in `sendTemplate`, the one door both the loop
and test sends pass through. Meta's default `product_policy` is
`CLOUD_API_FALLBACK`: a WABA that never signed the MM Lite ToS just keeps Cloud
API routing, which is why the Settings switch is safe to expose. It is
delivery-time optimisation on Meta's side (their A/B: ~9% delivery lift), NOT
an exemption from the per-user cap. The webhook's `pricing.category` becomes
`marketing_lite`; nothing here reads it. 131063 is what Meta returns when
marketing is disabled on Cloud API, and its `META_ERRORS` entry names this
switch as the fix.

**Quiet hours are asked TWICE — of the deadline, and of the clock.**
`lib/schedule.js` pushes any deadline landing 23:00–05:00 IST to 05:00. Night
notifications are what recipients block and report, and that feeds the quality
rating which gates the messaging tier. It is applied inside `scheduleRetry`
before `retry_after` is stored, because that column is both what `nextPending`
compares against and what the operator is shown — nudging the deadline anywhere
else leaves the queue and the screen disagreeing. There is no grace hour any
more (owner decision, 2026-10, below): the window opens at 05:00 and a night of
deferred retries comes due then, released at the loop's own pace. The
wrap-across-midnight branch is load-bearing — a plain range check is wrong, and
there is a test for a non-wrapping window that proves it.

That was only half the guard, and the missing half shipped: **a deadline is a
promise about when a contact becomes SENDABLE, not about when the loop gets to
them.** A rung due at 21:30 that a backlog only reaches at 00:02 sends at 00:02,
and production did exactly that — 113 marketing templates between midnight and
01:00 IST on a run whose every `retry_after` had been correctly deferred.
`campaignLoop` now asks the same function of `Date.now()` before every send and
parks until 05:00 if the answer moves, announced as "Night pause — … Sending
resumes at <date>, 5:00 am" with `S.nightPauseUntil` published for the screens
to render as "tomorrow, 5:00 am". It gates the first pass too: a campaign
started at 23:30 is the same notification at the same hour, and the quality
rating does not care which rung woke the recipient up. `QUIET_HOURS` in
`config.js` exists for `test.js`, which drives the real loop and would otherwise
park until morning for anyone running the suite at night — it is opt-OUT, env
only, and deliberately not in the UI. `QUIET.on` is the same flag as an object,
which `lib/schedule.js:deferIfQuiet` reads, so the one test of the loop's night
pause can switch the real gate on.

**The phase string is `waiting`; no label says "waiting" alone.** State and
presentation are allowed to differ. `ACTIVE_PHASES` (in `src/state.js`),
`campaignBlocker()`, `resumeIfInterrupted()`, `statusForRun()` and the
delete-while-in-use check all match on the string. Renaming it to match the label
silently changes what a second Start is refused on, which is how the
two-loops-on-one-queue double send got in before. The label changed because the
ladder now runs for up to a day, and an operator who reads "waiting" assumes the
campaign is stuck and presses Stop — abandoning exactly the contacts it exists to
recover. The labels now say "In progress — retrying" on the badge and, on the
Campaign bar, "First pass done — N waiting to retry · next … · done by about …"
— with a date on every time, because a bare "01:55 pm" that meant tomorrow is
what got Stop pressed in the first place (see "Every time names its date").

**A pause the loop gave itself resumes after a crash; the operator's does not.**
`resumeIfInterrupted` used to pick up only `running` and `waiting`, which made a
crash inside the daily-cap, rate-limit or quiet-hours pause unrecoverable: the
run sat at `paused` with no loop behind it, and `paused` is in `ACTIVE_PHASES`,
so `campaignBlocker()` then refused every Start and every CSV upload with "a
campaign is paused part-way through" until someone thought to press Stop. Every
automatic pause re-derives its own condition on the next iteration, so resuming
one costs nothing. The two are told apart by `pauseReason`, which is now in the
`campaign.json` snapshot for exactly this and is written from the `USER_PAUSE`
constant rather than a literal — `/api/pause` and the boot check have to agree on
the string or the trap comes back silently.

**`flags.running` is owned by the loop.** It means "a loop is executing", and only
`startLoop()` and the loop's own exit may write it. Routes set `stopFlag` /
`pauseFlag`, which are *requests*. Three routes used to set `running = false`
themselves, which made `campaignBlocker()` believe a loop that was still inside an
`await` had finished — long enough for a Start to put a second loop on the same
queue and message people twice. A `waiting` phase made that window hours long.

**One campaign at a time, enforced server-side.** `campaignBlocker()` guards both
`/api/start` and `/api/upload-csv`, because `stageRun` *replaces* `run_recipients`
and an upload opens a new run: uploading mid-flight orphans everyone the live run
had not reached, including everyone parked on the retry ladder. The UI says so
too, but the server is the one that counts — a second tab or a curl is otherwise
enough.

**`skipDisposition` is a whitelist in both directions.** A code has to be named
to be retried, and named to be given up on; anything unlisted is `unclassified`,
which never retries and is reported with its raw code. A new Meta code must not
silently cost re-sends, nor silently write a customer off. `-1` is ours, not
Meta's — fetch threw, so there is no Meta response to carry a code — and it sits
in `META_ERRORS` only so the report stops telling operators to look it up in
Meta's reference, which will never list it.

**The CSV upsert does not touch `enabled`.** Re-uploading a file must never
resurrect someone who opted out. The requirement is an *absence* in the
`ON CONFLICT DO UPDATE` set list, which is exactly the kind of thing a future
contributor "fixes" by adding `enabled = excluded.enabled`. There is a test.

**The CSV parser reads files as they actually arrive, and guesses out loud.**
`parseCSV` tokenizes the whole file RFC-4180 — a quoted field keeps its commas
AND its newlines, because Google Contacts and most CRMs export Notes/Address
columns with embedded newlines, and the old per-line split silently dropped a
third of such a file as "no usable phone number" (the reported symptom:
"uploaded 1000 contacts, only the old ones show"). It sniffs the delimiter from
the header line (`,` `;` tab — a `;` file split on `,` made the whole line one
field, and the name's digits fused into a plausible WRONG number), and decodes
UTF-16 by its BOM. Headers matching phone/mobile/whatsapp/"contact no" are
phone columns; when NOTHING matches, it falls back to the column whose VALUES
dial (≥90% of the first fifty non-empty cells), and a headerless bare-number
list is treated as data rather than eating its first contact as a header. Both
fallbacks come back as `guessedPhone`, which the upload route logs as a warning
— a guess that large must not be silent. A bare "Number"/"Account Number"
header still never outranks a named phone column, and the refusal for a file
with no phones at all now NAMES the columns it saw.

**The opt-out is a second table, and it outlives the contact.** `contacts.enabled`
used to be the whole record, which made "delete this contact" and "forget they
opted out" the same action — and the next CSV upload then re-created them as
`enabled = 1` and messaged them again. `disable()` writes both rows, `enable()`
deletes the `suppressed` row (an explicit re-enable must not be undone by the
next upload), `remove()` deletes only the contact, and `upsertFromCsv` re-applies
every suppression **inside the same transaction** as the inserts. `isDisabled()`
reads both tables with an OR and so fails closed. The reason the re-apply is a
statement after the loop rather than part of the upsert: the upsert cannot
re-enable anyone (`enabled` is absent from its SET list), but it can INSERT, and
an insert arrives with the column default. There is a test that deletes an
opted-out contact, re-uploads the CSV, and asserts they come back disabled.

**Nothing is deleted while it is in use, and `force` does not override that.**
Referenced-by is a fact about the past; `busyNow()` in `services/media.js` is
about this second. It refuses when either (a) a hold is out on the asset —
`holdAsset()` is taken for the whole of `ensureHandle`, `ensureMediaId` and
`sendMedia`, so it spans the awaits where bytes are actually travelling — or (b)
a campaign is live (`campaignActive()`) and that run's `header_asset`, or
`S.config.headerAssetId`, is this file. Force is the operator overruling a
judgement about history; nobody can overrule a send already in flight, so there
is deliberately no flag that skips this check. The hold is a **count**, not a
boolean: one asset can be inside a campaign send and an inbox send at once, and
the first to finish must not clear the second's hold. `sendMedia` wraps rather
than try/finally-s its body so a later early return cannot escape the release.
Deleting mid-send does not fail cleanly — the run writes an ENOENT against a
dealer's row, indistinguishable from a real Meta refusal.

**`ACTIVE_PHASES` lives in `src/state.js`, next to `S.phase`.** It had grown a
second copy in `services/messages.js` with a comment explaining the cycle that
forced it; a third consumer (`media.js`, for the check above) made that
untenable. `campaignActive()` — `flags.running || ACTIVE_PHASES.includes(phase)`
— lives there too, because the `flags.running` half is the one that matters and
it was being re-typed at each call site.

**A deleted asset that history points at becomes a tombstone, not a gap.**
**`node:sqlite` enforces FOREIGN KEY constraints by default** — an earlier
version of this file claimed the opposite, and code was written on that claim:
a dangling id bound into `messages.run_id` or `campaign_runs.header_asset`
throws `FOREIGN KEY constraint failed` at INSERT time, which is why
`loadCampaign` validates a restored `currentRunId` against `campaign_runs`,
`startRun` validates the picked header against the library, and `deleteAsset`
clears `S.config.headerAssetId` when it deletes the picked file. The tombstone
still earns its place: it is what lets history NAME what was sent, not just
survive the delete. `deleteAsset(id, { force: true })` unlinks
the bytes and stamps `media_assets.deleted_at` instead of deleting the row, so a
campaign report can still name what it sent. A plain delete still refuses. The
tombstone is invisible to `listAssets()` (picking it would build a send that
fails at Meta rather than here), weighs zero in the storage totals, is not
renameable, and every send path refuses it by name through `deletedMsg()`.
Re-uploading the same bytes **revives** the row rather than making a second one,
because `sha256` is UNIQUE and the tombstone is what history points at. It is
deliberately not a recycle bin: the bytes really are gone.

**The transcript is the conversation; a refused send is not in it.**
`services/inbox.js:VISIBLE` is `NOT (m.dir = 'out' AND m.status IS 'failed')`,
interpolated into the thread page, the list preview, the message count and both
search queries — one fragment, for the same reason `BUCKET_CASE` is one. A
message Meta refused reached nobody: the customer has never seen it, cannot
answer it, and does not know it exists, so rendering it — even tagged "Not
delivered" — puts words in our mouth that were never spoken, and an operator
skimming a thread before replying reads it as context the customer shares. Worse
once the ladder runs: a contact refused and later reached has two rows for one
message, and the thread showed the same campaign copy twice, which reads as the
business having spammed them. **The rows are not deleted and must not be** —
`countsForRun` counts them, `funnelQ` joins on them to reach the `gaveUp` bucket,
`applyStatus` needs the row so a redelivered webhook is recognised rather than
logged as unknown, and the skip report is the audit trail. Campaign history
answers "we tried and Meta refused"; the inbox answers "what did we say to each
other". The thread payload carries `undelivered` so the operator is told the
count rather than left wondering, and the per-bubble error panel is gone because
`error_code` is only ever written by `markFailed`, which also sets the status
that hides the row. What was refused does open under that count (`refused`, the
newest 20, each with its time, its text and Meta's reason), because "I never got
it" is asked about exactly those messages. It stands beside the conversation and
never in it, so both reasons above hold, and the preview, the message count and
the searches go on leaving refused messages out. `threads.last_at` is restamped
by `applyStatus` on the failure and backfilled once in `openDb`: it is stamped
when the send is *accepted*, which is the only moment available, so without that a
thread whose newest message nobody received sorted above conversations that had
actually moved.

**Everyone a message went to is a list of its own, asked for and never pushed.**
The push (`summary()`) holds only people who wrote in: with everybody in it, a
campaign to thousands would send thousands of rows to every open screen with every
reply. `everyone()` answers `GET /inbox/everyone` instead, 50 people at a time,
each with how our last message to them stands (`out`; taken by Meta and no status
yet both read as sent). It is ordered by the newest message of ANY kind, because
`threads.last_at` leaves out a refused one and is 0 for a person who got nothing
else, and that is the person somebody is looking for. The screen asks for the
newest rows again every half minute and two seconds after a push, and lays them
over the rows it has. When more came in than they cover it starts over
(`lookedAgain`): a gap in this list is a customer who seems never to have been
messaged. Every person costs one look into `idx_messages_thread` and the 50 on the
page three more, and a test reads the query plan for that: on a laptop 12 ms a page
with 5,000 people and 100,000 messages, 65 ms with 30,000 and 300,000.

**Disabled blocks campaigns only.** `services/inbox.js` does not import
`services/contacts.js` and a test asserts it never will. Someone who opted out of
promotions and then writes in with a question still deserves an answer, and
answering them is not a marketing message.

**Media risk is the worst of three signals.** `lib/filerisk.js` combines the
declared mime, the extension and the actual bytes; the worst verdict wins.
Forging a `safe` verdict requires actually being the harmless thing. `safe` is
the only tier that renders inline, and it needs positive evidence from all three.

**Inline rendering needs two gates that agree.** `effectiveRisk()` must say
`safe` *and* the mime must be on `INLINE_SAFE` in `routes/media.js`. One is
derived from evidence, the other is a list somebody wrote down, and a bug in
either alone should not put a customer's file in an `<img>` on this origin.

**PDF is the one exception, and it is deliberately narrow.** `classify()` caps a
PDF at `ok` — correctly, it is a document format with a scripting engine behind
it — so it can never reach `safe`, and operators were downloading invoices to a
desktop reader to find out whether they were the invoice. The rule that lets it
preview reads `bare === 'application/pdf' && row.risk === 'ok' && risk === 'ok'`:
the **raw** column, because a NULL tier also reads as `ok` and a row nothing ever
classified has a default rather than evidence; and the effective tier, because an
oversize scan must still take the preview away. What makes it affordable is the
`Content-Security-Policy: sandbox; default-src 'none'` this route already sent on
every response — a unique opaque origin, so the viewer cannot reach this origin's
cookies. Verified rendering in Chrome under that header. Do not widen this to
`risk === 'ok'` generally; there is a test for each edge.

**Saved media files are named by content hash**, so identical bytes from two
messages are two rows over one file. Nothing may unlink a file without checking
`pathIsShared()` first. `dropBytes()` in `services/media.js` is the only place
that unlinks inbound bytes, and it holds both guards — the sibling check and the
"does this path resolve inside MEDIA_DIR" check. Three callers need them (the
90-day sweep, the preview sweep, Discard); a second copy is a second thing to
get wrong.

**Two media stores, two lifetimes, never mixed.** `media` holds what customers
sent us, lives in `MEDIA_DIR`, and is swept at 90 days (or never, with
`WA_MEDIA_RETENTION_DAYS=forever`). `media_assets` holds what
the operator uploaded, lives in `UPLOAD_DIR`, and is **never** swept. An outbound
message links through `messages.asset_id` to `media_assets` — never through the
`media` table, which would put the operator's price list under the retention
sweep and delete it from disk with nothing anywhere to say why. There is a test
that ages an inbound file past the cutoff, runs the sweep for real, and asserts
`UPLOAD_DIR` is untouched.

**Storage is managed by the operator, and the two stores are not symmetrical.**
`services/storage.js` lists both, but what it will *do* to them differs by owner.
An upload is ours: deletable when nothing references it, renameable. A customer
file an operator chose to **Save** cannot be deleted from the Storage page at
all — the UI promised a retention window, and a promise that can be cancelled
early on a whim is not a retention window. It goes when the sweep says. The only
lever offered is running that sweep early, which removes solely what is already
past its cutoff. A **previewed** file is deletable because nothing ever committed
to it. Kept for good (`keptForGood()`) no sweep ever takes a saved file, so there,
and only there, the Storage page deletes it (`discardInbound` with `kept: true`);
the chat's Discard never does. Bulk selection is a convenience, never a way past a refusal: `removeMany`
puts every item through the same per-item guard a single delete uses and reports
per-item outcomes. Nothing in `storage.js` unlinks anything itself — it delegates
to `deleteAsset` and `discardInbound`, which hold the containment and sibling
guards.

**Renaming touches the display name and nothing else.** `sha256`, `path` and the
bytes are untouched, so dedupe still works and every campaign that already
reported sending an asset still reported the truth. Slashes and control
characters are refused because that string is sent to Meta as a document
filename. Inbound files are not renameable at all: the name is part of what the
customer sent.

**`saveUpload` runs `classify()` and refuses the `block` tier only.** The
uploader is the authenticated operator, but an authenticated operator can be
handed a file and asked to forward it, and this path reaches every dealer on the
list. Only the worst tier is refused because a PDF caps at `ok` by design and is
the most common thing this business sends — anything stricter blocks the job the
app exists to do. ClamAV deliberately does **not** run here: it runs on the
inbound path where the bytes are a stranger's, and a clamd outage must not stop
an operator sending a price list.

**`sendMedia` is a sibling of `sendReply`, not a flag on it.** Same 24-hour
window gate, same `{ ok, error }` contract, but the failure modes differ — an
asset can have been deleted and Meta's media id can have expired — and folding
them together makes one function's error handling answer for two jobs. It is
also the half of the 131049 answer the retry ladder cannot give: the per-user
marketing cap does not apply inside the service window. Outbound media is its own
key (`outMedia`) in the transcript, because inbound carries a risk verdict, a
7-day expiry and a Keep/Discard decision, and not one of those means anything
for a file the operator uploaded themselves.

**Preview and Save are the same fetch on different clocks.** `saveInbound(id,
{ provisional: true })` runs every check a Save runs — size cap, free space,
checksum, ClamAV, `classify()` — because the risk is in the file and not in the
button that asked for it. `media.provisional` changes exactly one thing: which
cutoff `sweepMedia` applies. Do not let it come to mean "less trusted", and do
not add a path that renders bytes before the scan — the reason Preview exists at
all is that an operator cannot decide whether to keep a file without seeing it,
and cannot see it while it is still on Meta's servers behind a token the browser
does not have. `ALTER TABLE` defaults it to `0` so every row that predates it
reads as kept. `discardInbound` refuses a kept file outright.

**The auto-save (`services/autosave.js`, `WA_MEDIA_AUTOSAVE=on`) is a Save nobody
clicked, and off by default.** What is still to be saved is a query, never a
queue: a `media` row with no `path`, no `deleted_at`, no malware verdict, and a
message under 7 days old. So a crash loses nothing and switching it on catches up
by itself. `deleted_at` is what keeps it from fetching back what somebody deleted
or the sweep took; every path that removes a *kept* file must set it, and a
preview that merely lapsed must not. While it is on nothing is provisional,
whoever asked first — else a forward would fetch a file and delete it a second
later — except a file that was deleted here: a forward still gets it, and it goes
again after, because only Save and Keep undo a deletion. The backup follows it
too: `copy-media.js` drops a copy with the last dated backup that has the file.
One file at a time, and a look ends at the first failure: a full disk, a
scanner that is down or Meta not answering would meet the next file too. Failures
and their waits live in memory only, and one reason is one log line however long
it lasts.

**`Number(x) || fallback` cannot express zero.** `src/config.js` has a `num()`
helper for this. `WA_MEDIA_MIN_FREE_BYTES=0` is a legitimate setting.

**Replay is idempotent by construction.** `messages` dedupes on its primary key,
`applyStatus` only moves a status forward, `disable()` is a no-op when already
off for that reason, and the retry requeue is guarded on the `failed` transition
*and* on the wamid the queue row still carries. That is the only reason the
Diagnostics replay button can exist. Do not add a non-idempotent write to
`processEnvelope`.

**The loop reads `S.currentRunId` once per contact, before the await.**
`campaignLoop` captures `const runId = S.currentRunId` and every write about that
send uses it. `/api/reset` nulls `S.currentRunId` synchronously and can land
while the loop is inside `sendTemplate()`; re-reading it afterwards gave the
queue stamp a null run — matching no row, leaving the contact pending — while the
message row was filed under `run_id NULL`, the inbox-reply bucket
`countsForRun(null)` exists to keep clean. One mis-filed template send and one
contact who would be messaged twice on a resume.

**`nextPending` is TWO queries, and the order is the point twice over.**
Untried contacts first, then retries that have come due. One `ORDER BY seq` over
both could not express that, because a retry row keeps the seq it was staged
with — so a failure at seq 12 coming due jumped ahead of six hundred people the
run had never attempted, spending the day's cap on second attempts while first
attempts waited. Reaching everyone once is what a campaign is for; the ladder is
what happens afterwards. Split, each half is also a clean index seek, which the
merged version was not: the first is exactly `idx_run_recipients_pending`
(partial, and it SHRINKS as the run drains), the second exactly
`idx_run_recipients_retry`, `ORDER BY retry_after` included. The retry half is
ordered by deadline rather than by seq, because within the ladder the honest
queue is whose turn came up first.

**An index that exists but is not chosen is worse than no index.** It costs a
write on every insert and buys nothing, and both of this app's per-message
queries regressed exactly that way. `nextPending` had a partial index carrying
`WHERE wamid IS NULL AND skipped_reason IS NULL`; the retry ladder widened the
query's WHERE into a disjunction that no longer *implied* that predicate, so
SQLite silently stopped selecting it and fell back to the primary key plus a temp
b-tree sort — a full scan of the run, once per message. It was dropped, correctly
at the time; splitting the query above makes the predicate exact again, so it is
back and `idx_run_recipients_seq` is left to the report queries that walk a whole
run in order. `sentSince` (today's cap) grouped by `wa_id`, which made SQLite prefer
`idx_messages_thread (wa_id, at)` — no way to seek on `at`, so it scanned the
whole message history on every send, a cost that grows with age rather than with
load. `idx_messages_cap` is covering, so the range seek answers it without
touching the table. All three are asserted on the **query plan** in `test.js`, not
on the schema: the schema test only proves the index exists, which is the half
that was never in doubt.

**A rung does not come due all at once, and announcing the gaps was the bug.**
Each contact's `retry_after` is written when that contact's own failure webhook
lands, so a rung of a hundred is a hundred deadlines smeared across however long
the previous rung took to send. `nextPending` returns only what is due this
instant, so the loop drains them one at a time — send one, nothing due for three
seconds, send the next. Taking the full `waiting` path for that three-second gap
is a log line, a **synchronous fsync** (`saveCampaignNow`) and two whole
`buildState()` rebuilds; on a real 775-contact run it fired **340 times for 549
retry sends**, the rung took hours instead of minutes, and the ladder's deadlines
then cascaded past midnight — which is how the quiet-hours bug above got its
backlog. Waits under `ANNOUNCE_WAIT_MS` are now spent silently: same sleep, no
phase flap, no fsync, no broadcast. Nothing an operator can act on happens in a
gap that short.

**`broadcast()` is coalesced, and the trailing edge is what makes that safe.**
One `buildState()` is eight aggregates over four tables including a three-table
join, and it is called after every send, every webhook envelope, every phase
change and every queue write — and Meta batches statuses. Leading edge fires
straight away so a single event still feels instant; a broadcast dropped inside
the window is not dropped but deferred to the end of it, so the LAST state always
arrives. Nothing is cached — every send is a fresh derivation, so a client can be
shown a slightly late number, never a stale one. The window is not fixed: it is
`coalesceDelay() = max(250 ms, 4 × the last rebuild)`, so on a run large enough
that one `buildState()` takes hundreds of milliseconds, rebuilding can never eat
more than about a quarter of the event loop. The first stretch is logged once.

## Campaign retries (2026-10) — decisions that look changeable but are not

The owner read "next attempt 01:55 pm" — a 131049 rung a day out — as overdue,
pressed Stop to unstick a working campaign, and 72 people then sat on every
screen as "retrying" for a month. The ladder was right; every screen told it
badly. Design: `docs/superpowers/specs/2026-10-29-campaign-retries-design.md`
(gitignored).

**Stop is final (D1).** `/stop` closes the run out synchronously, with the run
id read before anything else: every row still untried or on the ladder becomes
`skipped_reason = 'stopped'`, `retry_after = NULL`, in one transaction with the
`stopped_at` stamp (`messages.js:closeOutRun`). Pause is "carry on later"; a
stopped run never resumes on boot (`resumeIfInterrupted` asks `runStopped`, not
only the pending count, so a lost campaign.json write cannot undo it), never
reopens on a webhook (`handleDeliveryFailure` returns `'stopped'` before the
queue is touched, like `'stale'`), and `/start` refuses it with the date. The
loop is not waited for — the send already on the wire settles its own row: a
success is `markSent` (truth beats the close-out; it is unguarded on purpose), a
failure the loop would have tried again (`wouldTryAgain`: ladder, halt, rate
limit, network) is `'stopped'` with its code and `attempts + 1`, and a failure
final on its own merits (131026, an unclassified code, a spent ladder) is
recorded as itself. `markRetry` carries `AND skipped_reason IS NOT 'stopped'` so a
write racing the close-out is a no-op whatever the JS checked. Every Stop on a
live or walked run stamps `stopped_at`, even when it closes nobody (the run had
finished, or the Stop landed between the last send and `'done'`): Stop means
"end it", and an unstamped run is one a late 131049 requeues after a restart has
forgotten the in-memory `stopFlag` — a "retrying" contact with no loop. History
words a stamp that closed nobody as "after everyone had been tried — nobody was
waiting" rather than printing "0 not sent". A second Stop moves no stamp
(`stopped_at IS NULL` guard). `/resume` refuses a stopped run like `/start`.
Stop on a list uploaded and never started does nothing to it — there is no
campaign yet.

**Reset never leaves a phantom (D3).** Read the run id first — Reset nulls it.
A list staged and never walked, with nothing live, has its queue rows discarded
exactly as `discardUnstartedRun` does on re-staging (the `campaign_runs` row
stays, for the id-reuse reason in that function) — otherwise it sat in the
"never reached" banner as people who were never in a campaign. Anything else is
closed out like Stop with `stop_note = 'Reset'`. The discard is refused while
live, because a Start pressed a moment ago has a send in flight whose queue row
must still be there to stamp. "Walked" (`runWalked`) includes a run with any
`'stopped'` row or a `stopped_at`: Started then Stopped before its first send
(Start at 23:30 parks on quiet hours) leaves no wamid and no `attempted_at`, and
the next upload's `discardUnstartedRun` used to erase it from History.

**`stopped` is its own bucket (D7)**, ahead of the generic give-up line in
`BUCKET_CASE` — "Meta refused them" and "you ended the campaign first" are
different facts. It is inside `progress.skipped` (resolved, so `pending` drops
and the run reads `completed`), excluded from `billable` and `strandedWork` by
the predicates they already had. `attempted` subtracts stopped rows that were
never tried (`attempted_at IS NULL`), so Stop cannot jump the bar to 100%, and
keeps the ones that were, so it cannot go down either.

**Every time names its date, in IST (D4).** Server strings — pause reasons,
the blocker, log lines, the skip report — use `lib/schedule.js:istDateTime`,
"Wed 21 Oct, 1:55 pm", absolute and never "today"/"tomorrow": `pauseReason` is
stored in campaign.json and logged, and a relative word is wrong after
midnight. The browser renders from timestamps at read time through
`ui.jsx:whenIST`/`stampIST`, which may say "today"/"tomorrow" because they are
computed against the clock they are read by. Both are UTC arithmetic on an
IST-shifted instant, never `toLocaleString`, so neither depends on the host's or
the browser's zone; the client block sits inside `<ist-dates>` fences and
test.js evaluates it against the server's output. `clockTime` survives for chat
bubble times only.

**The finish estimate is the ladder's arithmetic, labelled "about" (D5).**
`finishEstimate` takes each waiting row's deadline plus the rungs left on its own
code's ladder (`lib/errors.js:lastTryIfRefused`, the same stop rule as
`ladderPosition`), each pushed through `deferIfQuiet` exactly as the writers push
it, and the latest wins. null until the first pass is done — before that the
finish depends on pacing and caps and would move on every send. It is not an
upper bound (the cap, the send-time quiet-hours gate, a 131048 park and webhook
latency all add time), so it is never "at the latest". The ladders, `backoffFor`,
`MAX_RETRIES_TOTAL` and `ladderPosition` live in `lib/errors.js`, and
`deferIfQuiet` in `lib/schedule.js`, because `messages.js` needs them and cannot
import `campaign.js`.

**"Try N of M" is on the current code's ladder (D6).** N = `ladder_attempts + 1`,
M = that ladder's length + 1 (`lib/errors.js:retryPosition`), computed server-side
on every row. Never the overall total — a contact with three network blips then a
131049 is try 2 of 4, and mixing the counts printed "Try 5 of 4"; the overall
count is shown beside it only when it differs. `MAX_RETRIES_TOTAL` is not in M:
it cannot bind on a five-rung ladder. A waiting row's explanation is
`retryExplanation` — the title plus the tries actually left, by
`ladderPosition`'s stop rule — never META_ERRORS' 131049 action, whose fixed
"up to three more times" is false from try 3 on.

**History records what was sent, not what was picked at upload (D8).** A run is
opened at CSV upload, and it used to be named from whatever template was selected
then: the second campaign is in History as "promo_a". The FIRST Start (`restampRun`, a no-op
once walked) re-stamps label, body, language, header and `started_at` from the
template `/start` has just adopted, keeping a " (server list)" suffix; a walked
run refuses to continue under a different template. `/start` re-checks the header
file after its awaits: nothing holds it while idle, and `pickedHeader()` would
silently null a file deleted in that window, sending a media-header template
headerless to every contact. Every template send writes
`messages.asset_id`, and run detail counts people per file actually sent (a GROUP
BY over non-refused outbound rows joined to the run's own recipients, so a test
send is not "someone on the list"); `header_asset` stays what the run intended.
A template send with a file therefore shows that file in the inbox thread and
counts as a reference on the Storage page — both true. The attachment is locked
while `campaignActive()`, like the template: `/api/config` refuses a changed
`headerAssetId` before writing anything, and the picker renders locked.

## Retry counts and the sending window (2026-10) — owner decisions

These are the owner's decisions and they override the earlier notes that said
the ladders and the 07:00/08:00 window must not change.

**Retry counts are the operator's, and there are TWO of them.** Settings ›
Retries holds `S.config.retriesDefault` — ordinary retryable failures, every
three hours, default 5 — and `S.config.retries131049` — Meta's per-person
marketing cap, once a day, default 3. Separate on purpose: one number for both
would either hammer the cap or give up on a network blip too soon. Whole
numbers 0–10, 0 meaning never retry; `/api/config` validates both up front with
`Number()` and refuses anything else with the range (never coerces), writes
nothing on a refusal, and saves campaign.json at once. 131048's 4h/12h/24h park
is not configurable. Meta's warning stays the reason 131049's rungs are a day
apart whatever its count: wait at least 24 hours, and resends inside 24 hours can
extend the block by up to another 24 hours. A higher count is more days of
trying, not a faster lift.

`lib/` does not read state, so every ladder function takes the counts —
`backoffFor`, `ladderPosition`, `retryPosition`, `retryExplanation`,
`lastTryIfRefused`, `maxRetriesTotal` — and every caller passes
`state.js:retryCounts()`: the send entrance (`scheduleRetry`, `wouldTryAgain`),
the webhook entrance (`handleDeliveryFailure`), the finish estimate, the funnel
rows and the skip report. One builder, so they cannot disagree. Malformed counts
reaching lib (a hand-edited campaign.json) fall back to the shipped defaults.
Settings live in campaign.json beside the run state, so `loadCampaign` restores
`config` before anything about the run (a fresh install, or a file written after
a Reset, has no `currentRunId`), and Reset rewrites the file keeping `config` —
it clears the campaign, not the operator's settings. A blank count is refused,
not skipped; only a JS integer or a string of digits parses.
Changing a count mid-campaign applies from each contact's NEXT failure; stored
`retry_after` values are never rewritten, and a contact already past a lowered
count is exhausted on that failure. "Try N of M" follows the counts in force and
never reads past its own end: M is at least N, so a lowered count shows the
waited-for try as the last ("Try 4 of 4"), not "Try 4 of 2".

**Campaigns send only 05:00–23:00 IST.** Quiet hours are [23:00, 05:00) and any
deadline or the send-time clock gate landing in them moves to 05:00 — no 08:00,
no grace hour, first pass and retries alike. `WA_QUIET_HOURS=0` remains the
opt-out. The night park is announced with its time (above, "Quiet hours are
asked TWICE"), and the Resume button is hidden for it because the server refuses
a loop-owned pause anyway.

## Forwarding to a mirror number (2026-11) — owner decisions

Dealers write to the business number and nobody watches the dashboard inbox, so
every inbound message is copied to one person's own WhatsApp (Settings ›
Forwarding: `forwardEnabled`, `forwardTo`, `forwardRemindMins`).
Design: `docs/superpowers/specs/2026-11-29-forward-to-mirror-design.md`.

**Never a template.** A forward is a free-form service message, which
Meta accepts only inside the MIRROR's 24-hour window — opened by the mirror
messaging the business number. The owner chose that over a paid template ping.
It is not free, though (2026-12 correction): since 1 Oct 2026 Meta gives only the
first 1,000 delivered service messages per number per month free, then charges
each — see "Service messages are counted" below. Never call forwards free.
While the window is closed, forwards wait in `forwards` and go out oldest first
the moment the mirror writes in. Do not add a template fallback "to make it
reliable": it is the cost the owner refused.

**The reminder is sent INSIDE the window**, so it needs no template.
`forwardRemindMins` (0–720, default 120, 0 = off) before the window closes, one
text asks the mirror to reply. Once per window: `forward_reminders` is claimed
BEFORE the send and released on failure. The 720 ceiling exists because a lead
≥ 24 h would remind on every reply to the reminder.

**Every message is OFFERED to the queue, keyed on the inbound wamid.**
`ingest.js` calls `forward.enqueue` for every message in an envelope, new or
redelivered — not only when `recordInbound` returned a row. The INSERT is OR
IGNORE, so a redelivery or a Diagnostics replay cannot forward twice (the
replay-idempotency rule above), and a message whose enqueue a crash interrupted
after `recordInbound` committed is queued by its replay. Asking only for new
messages lost that one for good. History stays out through
`S.config.forwardEnabledAt`, stamped on the off→on switch: a message written
before it is not queued. Skipped: Meta's `unsupported`/`unknown` (owner
decision), a reaction removal, and the mirror's own messages (they are what
keeps the window open; forwarding them is an echo).

**Every send to the mirror goes through `sendToMirror`, paced `PACE.gapMs`
(6 s) apart.** Meta's pair rate limit is about one message per 6 s to ONE
recipient (131056), and every forward has the same recipient — a released
backlog would trip it on the third send. Each accepted send is recorded via
`recordOutbound` as text/image/…, `run_id` NULL — never `'template'`, so the
daily cap and the campaign counts ignore it, and its status webhooks find a row
instead of filling the held-status map. Once Meta has accepted, nothing may
report the send as failed — a `recordOutbound` or `markSent` error is logged
and remembered (`acceptedUnmarked`), never turned into a re-send.

**Media is downloaded and uploaded again.** Meta documents no way to send an
INBOUND media id to someone else. `saveInbound({ provisional: true })` runs
every check a Preview runs (size, free space, checksum, ClamAV, classify) and
puts the bytes under the preview sweep, then `media.js:uploadMedia` (the one
POST to `/media`, shared with `ensureMediaId`). A `block`-tier file is never
uploaded; the mirror gets a text note naming sender and file. saveInbound
answers in sentences, so only `FILE_GONE` (malware, expired at Meta, over the
size limit) becomes a note at once; anything else — a 5xx, a scanner
restarting, a full disk — is backed off and retried, and only the last try
becomes a note. Bytes the forward itself downloaded are discarded the moment the
forward is settled (`releaseBytes`), not left the preview sweep's 24 hours —
this server is shared and small, and a burst of videos would otherwise sit on
disk for a day. Bytes an operator's Preview or Save put there are never
touched; the sweep remains the fallback after a restart or a give-up.

**Three outcomes for a failure, and none of them is silence.** `STOP` codes —
network, the window (131047), rate limits (131056/130429), the mirror cannot
receive (131026/131021), token/account — are about the mirror, not the
message: the drain stops WITHOUT charging the row, and the Settings card says
"not forwarding — <why>" even while the window arithmetic says open.
Everything else, 131000 and HTTP 5xx included, is about the message: charged in
SQL and backed off 2/10/30 minutes (`next_try_at`), and a row backing off lets
the rows behind it go — one payload Meta always refuses must not hold every
enquiry behind it. At `MAX_ATTEMPTS` (4) one plain-text notice still goes
("could not be forwarded … open the inbox"), with `NOTICE_TRIES` (2) of its own
— an outage that beat four tries usually fails the first notice too; only then
is the row given up on, and the card lists who wrote. A throw inside one forward is
charged the same way, never left to poison the head of the queue.

**A late refusal never leaves a forward "sent".** `onDeliveryFailure` (fed by
`ingest.js` for every outbound failure, and by the worker for a status that beat
its own bookkeeping — handled AFTER `markSent`, or `sent_wamid` cannot match)
re-pends the row, guarded on `sent_wamid` so redeliveries do nothing: STOP
codes uncharged, anything else charged. It never kicks — re-sending into the
fault that just refused it is an accept-refuse loop. `LATCH` codes (131047,
131026, 131021) additionally latch the window shut until a NEWER message from
the mirror (or a new number / flipped switch — re-saving the same settings
lifts nothing); a refusal about a send made before the mirror's latest message
is about a replaced window and latches nothing. Every OTHER stop code arriving
late (billing, account, throttles) pauses the whole queue — 2 min for a rate
limit, 15 otherwise — and sets the card's "not forwarding" line; nothing
latches those, so without the pause each tick re-sent into the fault.

**A refused forward is not a campaign fact.** `ingest.js` skips
`handleDeliveryFailure` for a failure with `run_id` NULL addressed to the
forwarding number: its `permanent` branch would `disable()` the owner's own
phone on a 131026, and it would then read "unreachable" in every campaign.

**Switching off keeps the queue.** Rows queued while forwarding was on are
enquiries nobody has seen yet; switching back on sends them (each carries the
time it was written). `forwardEnabledAt` only keeps out messages that arrived
while it was off.

**The worker is single-flight.** `kick()` while a pass runs asks for one more
pass rather than starting a second worker, which would read the same head row
and send it twice. A 60 s `unref`'d timer (started in `server.js` under
`require.main`) fires the reminder and retries a stopped drain. "Reminder
sent" on the card is read from `forward_reminders`, never inferred from the
clock.

## Phase 1 hardening (2026-09) — decisions that look changeable but are not

**131048 parks the loop, and the park is derived from the queue.** 131048 is a
throttle on the SENDING number: every send fails while it is in force, so
walking the list into it burned one ladder rung per remaining contact and fed
the spam signal that raised it. `senderThrottleUntil()` is `max(retry_after)`
over this run's 131048 retry rows — the rows BOTH ladder entrances already
write — so the park needs no state of its own, survives a restart, and a
replayed webhook cannot extend it. When it passes, the next untried contact is
the probe: one probe per rung, never a walk. `SENDER_LEVEL` in `lib/errors.js`
is the list.

**131050 is an opt-out, not an undeliverable number.** It is the person turning
marketing off inside WhatsApp. It is `PERMANENT` (never retried), but
`disableReasonFor(131050)` is `'opt_out'`, so the contact is suppressed as an
opt-out and `bucketOf` files it under Opted out rather than Unreachable — the
same split `BUCKET_CASE` makes for the never-attempted half through
`c.disabled_reason`. 130497 (country block) stays unclassified on purpose.

**Each error code walks its own ladder, bounded by a total.** `attempts` is the
TOTAL retry count — what "tried N×" and the report CSV render — and it never
resets. `ladder_code` / `ladder_attempts` count retries on the current code's
ladder, and `ladderPosition()` is the one helper both entrances use. The obvious
fix, `CASE WHEN error_code IS ?`, is wrong: `markSent` nulls `error_code` on
every accept, and a webhook failure (131049's usual route) arrives after that
accept, so the counter would reset to 1 forever — unbounded paid retries.
The total ceiling (`maxRetriesTotal(counts)`) stops two alternating codes
looping. It is DERIVED — every ladder back to back (default + 131049 + 131048's
three), never a fixed number: a fixed 8 cut a ten-rung default ladder at its
eighth, and leaving 131048 out let three throttle rungs eat a 5/0 contact's
ordinary retries. 11 at the shipped counts. `retryPosition`'s M applies the same
ceiling (N + `triesLeftAfterNext`), so "Try N of M" never promises a try the
decision refuses.

**While the warm-up rung is the cap in force, it counts a rolling 24 hours.**
Meta's limit is unique recipients per rolling 24h, and a calendar day let two
abutting days put up to twice the rung inside one window — on a new number,
where that matters most. `capWindow()` is `'24h'` only when the rung governs;
the operator's own cap is a daily number they chose and stays a day. The park
sleeps until the earlier of `slotFreesAt()` and IST midnight, because the rung
itself climbs at midnight. Waits under `ANNOUNCE_WAIT_MS` stay silent, or the
340-announcement slowdown returns. `dailyCount` still means "today" on screen.

**`adoptQuality()` is the only way `S.quality` changes.** It accepts GREEN,
YELLOW or RED and nothing else. `fetchAccountInfo()` maps a missing rating to
`'UNKNOWN'`, and every writer used to assign it — so a Graph answer without a
rating LIFTED a YELLOW/RED warm-up hold. The quality webhook, the cap-wake
re-read, `/start` and `/account-info` all go through it. The cap-wake re-read
abandons only on Stop, never on Pause.

**Nothing the loop paints may overwrite the operator's command.** Every
post-await repaint — the send-time and webhook halts, the crash park, the rate
limit, the cap wake — checks `flags.stopFlag` (a Stop in flight is final; the
loop exits `idle` and clears `pauseFlag`, never promotes to `done`, which a
webhook could reopen) and keeps an existing pause's reason (`USER_PAUSE` or the
first halt). A halt arriving by webhook parks the run like a send-time halt. A
crashed loop parks with `pauseFlag` set and a sentence, so Resume restarts it
from the same row instead of the dashboard claiming a send that is not
happening.

**A status can arrive before its send's bookkeeping.** `applyStatus` holds a
status for an unknown wamid (capped) instead of dropping it, and
`recordOutbound` claims it after its insert and returns the failure descriptor,
which the loop and `/test-send` hand to `handleDeliveryFailure`. `status_at` is
Meta's own timestamp, so a replay does not re-date history.

**Opt-outs are recorded under both identities.** The tap's `context.id` names the
template it answers, and that row names the number we DIALED — which for
Brazil/Mexico/Argentina can differ from the `wa_id` Meta reports. Both strings
are suppressed. `ponytail:` a typed stop word has no `context.id`.

**A campaign's template identity is locked while it runs.** The loop reads
`S.config.templateName`/`templateLanguage` per send, so `templateLocked()` refuses
a name OR language change through `adoptTemplate`, `/validate-template`,
`/config` (before anything is mutated) and `/template/create` (which still
submits to Meta, answering `adopted:false`). A language variant is chosen
explicitly; named-variable templates are refused with a sentence
(`templateUnsupported`) rather than sent empty. The header FORMAT comes from
Meta's current copy alone — the local row only remembers which file.

**Upload handles expire; media ids expire; missing bytes are named.**
`meta_handle` is reused only within `HANDLE_TTL_MS` (23h), like
`MEDIA_ID_TTL_MS`. A missing file is reported before any network call, and a
stored path that escapes its directory is refused by one containment helper,
`insideDir()`, at every read, write and unlink site.

**The open inbox refreshes once per envelope, on a message OR a refusal.**
`processEnvelope` emits `'inbox'` when an envelope carried an inbound message
or moved an outbound row INTO `failed` — never per status, because Meta batches
statuses and a thread refetch per tick is a firehose. The refusal half matters
because `VISIBLE` hides a refused send: without the emit, an open thread kept
showing a reply the customer never got. `failedTransition` comes only from
`applyStatus`'s transition descriptor, so a redelivered or replayed failure
emits nothing. So delivered and read are never pushed: an open chat and the list of
everyone look for them every half minute, while the tab is in view. The chat asks
with `?peek=1`, which answers the same page but marks nothing read and pushes
nothing, as nobody opened it. The client's `refreshNewest` must call `load()`
outside its `setData` updater — React may call an updater more than once, so it
must be pure; the updater only records that a reload is owed.

**Phone numbers: an explicit prefix is E.164, and every guess is said out loud.**
`normalize()` in `lib/phone.js` guesses India for a bare 10-digit number and for
`0` + 10 digits, and `parseCSV` sums those into `guessedCountry`, which the
upload screen prints. A `+` or a stripped `00` means the digits ARE the whole
number — so the 10-digit guess is skipped (`+45 1234 5678` is Denmark, not
`914512345678`, a stranger) and the length floor drops to E.164's 8. The
`0`-prefixed guess still applies after a `+`, because no country code starts
with 0. `+` followed by exactly 10 digits starting 6–9 is dialled as written but
counted as `shortPlus` and shown beside `guessedCountry`: it is how an Indian
mobile loses its 91, and it is also a real Singapore or New Zealand number, so
it is flagged rather than re-guessed. The operator's own list had exactly one.
Toll-free (`1800`/`1860`/`1900`) is refused twice: as raw digits only when no
`+` was given (`+1 860` is Connecticut), and as `91…` after the guess.

**Retention sweeps hourly, and `PRAGMA optimize` runs once a day inside it.**
Hourly because `previewHours` can be as low as 1: a daily tick let a preview
outlive its promise by up to a day. One `setInterval`, `unref()`ed, one clock.

**A contact mid-ladder at upgrade keeps its rung count.** `openDb` backfills
`ladder_code`/`ladder_attempts` from `error_code`/`attempts` on retry rows that
predate the columns. It is guarded on `ladder_code IS NULL`, so it runs once.
`attempts` is the TOTAL, which can only overstate a rung count — the safe
direction for a counter that exists to stop hammering 131049.

**The server binds loopback by default; everything it writes can move.**
`CFG.bindHost` is `127.0.0.1` unless `BIND_HOST` is set (Render is detected as
`0.0.0.0`; the Docker image sets it). The tunnel or reverse proxy on the same
host is the only public entrance, which is also what keeps `X-Forwarded-For`
honest under `trust proxy 1`. `WA_DATA_DIR` (default: the app directory) moves
`wa.db`, the state files and both media stores together, for a container
volume.

**Security headers are SAMEORIGIN, not DENY.** `X-Frame-Options: SAMEORIGIN` and
`frame-ancestors 'self'`, because the inbox previews PDFs in a same-origin
`<object>` and DENY would blank it. The media routes overwrite CSP with their own
`sandbox; default-src 'none'`. socket.io refuses a cross-origin handshake in
`allowRequest`, because CORS never applied to a WebSocket upgrade.

## Hardening, identity and forwarding (2026-12) — owner decisions and rules

From the 2026-12 review (the report is under `docs/review/`, gitignored). These
sit beside the older rules above and win where they differ.

**One server per business, configured from `.env`.** No invites, no tenants in
one process. A business's clock, night and country are `TZ_OFFSET`, `TZ_LABEL`,
`QUIET_START`, `QUIET_END` and `DEFAULT_COUNTRY_CODE`, parsed once in
`config.js:parseLocale`. Unset, each is India's (IST, 23:00–05:00, +91), so an
existing deployment changes nothing. A value that does not parse keeps the
default and is printed at boot — never silently used. `lib/schedule.js` keeps its
`IST_` names: they mean "the business's clock". The browser gets the same five
values from `GET /locale.js` (outside the password gate; display settings only,
never an id or a token), loaded before `ui.jsx`; the `<ist-dates>` block reads
`window.WA_LOCALE` and falls back to IST. Every screen and pause reason that names
the sending hours goes through `quietSentence()` (server) or `QUIET_SENTENCE`
(browser). `ponytail:` a fixed offset, so a zone with daylight saving changes
`TZ_OFFSET` twice a year; the upgrade is an IANA zone and `offsetAt(at)`.

**India's number rules run only for country code 91.** `normalize(raw, cc)`:
for 91, everything in "Phone numbers" above. For any other code, a leading 0 is
replaced by that code (counted as a guess) and every other number must carry its
own code — a bare 10 digits is refused, never dialled as somebody else's. `none`
guesses nothing. `shortPlus` is India's alone.

**`normalizePhone` is for what a person typed, never for a stored key (B1).** It
guesses a country, so re-applying it to a key that is already complete (a Meta
`wa_id`, a CSV dial string, our own rows) filed a Singapore or US 860 contact
under a stranger's Indian number. Stored keys are read with `personKey()` /
`canonicalPhone()`, which never guess. test.js had 341 Indian literals and never
fed a non-Indian key back in, which is why this hid; tests that use a foreign
number as a stored key are the guard. `services/repair.js` re-keyed the rows the
old code mis-filed, once, in one transaction, marked in `repairs`.

**People without a phone number (BSUIDs) are first-class.** Meta may send a
business-scoped user ID (`CC.` + letters and digits) instead of a phone number.
It is filed and replied to as itself: sends use `recipient`, never `to`
(`lib/phone.js:addressee`); it is never given a `+` (`displayId`, `whoLabel`);
`normalizePhone` refuses one rather than dialling its digits. Campaign lists stay
phone-only — export and staging skip user IDs. `user_changed_user_id` moves the
thread and any switch-off; `user_changed_number` is a visible line, never a silent
re-key. A `user_preferences` "stop" suppresses as an opt-out; "resume" re-enables
nobody and says where to do it. BSUIDs stay readable in logs — they cannot be
dialled.

**An opt-out keeps its reason and date (B13).** A later `disable()` with
`manual` or `failed_hard` does not overwrite `opt_out` in either table; only an
explicit re-enable clears it. The disabled-list download reads `suppressed`, so a
deleted contact's opt-out stays in the proof (B12).

**The CSV reader's quote and Excel rules (B5, B10).** Only a quote that opens a
field starts quoting; `4" pipes` mid-field is a character, or every row after it
vanished into one cell. `9000000001.0` drops its `.0`; scientific notation
(`9.19E+11`) has lost digits and is refused with "format the column as Text".

**Every CSV cell a spreadsheet opens is defused (C5).** A cell starting `=`,
`+`, `-` or `@` (after optional spaces) gets a leading apostrophe, unless it is a
plain number. Server: `lib/phone.js:csvField`. Browser: `ui.jsx:csvCell`, inside
the `<csv-cell>` fence test.js evaluates. A customer's profile name is attacker
text.

**Full numbers are hidden in logs, not on screens (owner decision).**
`lib/mask.js:maskPhones` runs inside `log()`, so no caller can forget, and on the
audit trail's detail. It masks `+`numbers with up to three separators, grouped
digits of 10–15 digits, and bare 8–15 digit runs, to first four and last three.
Only Meta's own id labels directly before a 14+ digit run (`waba_id`,
`phone_number_id`, `app_id`, `business_id`, `account`) stay readable — a free
word like "account holder" must not exempt a phone. Times and dates stay readable.

**Who did what is a session — device + IP — until named logins exist.**
`audit_log` records every state-changing request and every export
(`services/audit.js`). Secrets are redacted by key; message text is stored as its
length (it is already in `messages`); arrays keep five items and a count; detail
is cut as a JSON value, never mid-string. Diagnostics › Activity lists it and can
sign out every other device. Sessions end after 12 h idle inside their 7 days,
and signing out closes that session's live sockets.

**The webhook is verified before it is parsed, and only our number's changes
count (C3, C4).** `/webhook` reads raw bytes and checks the HMAC before
`JSON.parse`; no header, a malformed header or an encoded body is refused unread;
repeated bad signatures per caller get 429. A change addressed to another
`phone_number_id` or account is ignored, and the WABA id is learned only from our
own number's traffic. Each message and status in an envelope is applied on its
own; a failure is reported after the rest landed, so the envelope stays for replay.

**Cookies and errors never crash the server (C1, C7).** `readCookie` and the
socket handshake never throw — `Cookie: wa_session=%` used to exit the process.
The last error handler answers with a status and a sentence, never a stack; a
stray promise rejection is logged, not fatal.

**Choosing a template is a POST (C11).** `/api/validate-template` adopts what a
campaign sends, so it must pass the Origin check that guards every unsafe method.

**Stored paths are data, and every read checks them (C14).** Both download
routes, `readBytes()`, the forward and the link route ask `insideDir()` before a
byte leaves the disk. A saved file whose bytes are gone reads as not saved, and
Save fetches it again through every check, keeping a kept file kept (B15).

**Service messages are counted, never held back (owner decision).** Replies,
inbox files, forwards and the reminder are service messages: 1,000 delivered per
number per month free, then about ₹0.115 each (`PRICE_SERVICE`), and without a
payment method Meta stops delivering them after the 1,000th.
`services/servicecount.js` derives the month from Meta's own pricing labels on
each status (written once, so a replay never reprices); nothing is incremented.
Warnings at 800 and 1,000 are logged once per month through `service_notices`.
Inbox sends go through `recordOutbound`, so an instant refusal is claimed, not lost.

**A file WhatsApp will not carry is forwarded as a private link.** Meta's
`/media` takes no archives, so a zip used to end as "not forwarded". A document
whose type `/media` refuses goes as one text with `PUBLIC_URL/f/<token>`, valid
24 hours. The token is 32 random bytes; only its SHA-256 is stored; the transcript
copy masks it. `/f/:token` sits before the password gate (the token is the
credential), is rate-limited, answers every miss with the same 404, and is always
an attachment. Without `PUBLIC_URL` the mirror gets a note naming it. A sender
past 10 files an hour gets one "sent N more files" note instead of the rest
(`forward_cap_notes`); text is never capped.

**Inbound content is kept as content (B2).** `inbox.js:describe` writes a
location with its map link, shared contacts with their numbers, orders, list and
Flow answers (never the flow token), captions, "(Forwarded)" and the ad an
enquiry came from. The raw envelope was always stored, so the `b2-inbound-bodies`
repair rebuilt old rows from it once.

**Graph v24 is the floor; v27 is the default (`API_VERSION` default `v27.0`).** v25, v26 and v27
changed nothing in the WhatsApp surface this app calls (checked against Meta's changelogs on
2026-12-08); their core removals (`pretty`, `debug`, `date_format`, `?ids=`, ETag, `method`,
`.as()`, `callback`, `asyncbatch`) are used nowhere here — keep it that way. Messaging limits are
portfolio-wide (250 / 2K / 10K / 100K / unlimited) and the field that says so,
`whatsapp_business_manager_messaging_limit`, exists only on v24+. Asking an older
version for it fails the whole account read, so `fetchAccountInfo` asks for the
field the pinned version has, and boot warns below v24. `business_capability_update`
is handled for our own account only.

**ClamAV: one frame at a time, and PING decides a hang-up (B9).** clamd answers
"size limit exceeded" mid-stream and hangs up; with every frame queued at once
Node saw EPIPE and lost the answer, so a big video read as "scanner down". Frames
go one by one with backpressure, the reply settles the scan the moment its NUL
arrives, and a hang-up mid-stream is resolved by PING on a fresh connection —
PONG means oversize, silence means down.

**Files the app writes are private to it.** Under `require.main`, the process
runs with `umask 077` and fixes existing data files to 0600 and media folders to
0700. A backup job running as another user needs read access granted on purpose.

**CI fails on a high advisory in a production dependency** (`npm audit
--omit=dev --audit-level=high`), on Node 22 and 24. Package floors sit above
every patched advisory so an install without the lockfile cannot fall back.

**Test sends count toward today's cap** (owner decision): they are messages the
number sent, and they are refused once the cap is full.

**Sends that never answered are parked, never re-sent blind (-2).** A request
that timed out may have reached Meta. Every campaign send carries
`biz_opaque_callback_data = run:<run>:<seq>:<attempt>` (`callbackTag`), the row is
parked on the ladder as `-2` for the confirm window, and the status webhook that
names the tag settles it — sent if Meta has it, requeued if it failed. A status
that beats the park is held and claimed right after it (`claimHeldFor`). With no
tries left it is reported, not re-sent. `-1` (fetch threw before the request
left) is still the plain network retry.

**A header file Meta refuses halts the run (-3).** A file every send carries is
one fault for the whole run, so `-3` is in `haltsCampaign` and the pause names the
file. The send re-uploads the media once; a run where that did not cure it is
remembered (`reuploadDidNotHelp`) so the next contact does not re-upload again,
and Start and Resume forget it.

**Five different contacts failing the same way pauses the run (circuit
breaker).** `BREAKER_RUN = 5` in `lib/errors.js`. The send entrance counts strictly
in a row; the webhook entrance counts within 15 minutes, because failures arrive
out of order. Codes about the recipient (`RECIPIENT_LEVEL`: 131049, 131026,
130472 …) never trip it — a long run of those is the list's shape, not the
account's fault. The pause names the code and is operator-resumable.

**An account rate limit parks the loop on the same contact (130429, 80007, 4).**
Nobody is skipped and no rung is spent: the loop sleeps Meta's `Retry-After`
(floor `BACKOFF.rateFloorMs`), else 60 s doubling per repeat up to 15 minutes,
then sends the same contact first. A Pause or Stop that lands mid-send wins.

**A run sends the values it was started with.** `campaign_runs.param_values` is
stamped at Start (`snapshotRunParams`); a later change is logged as before → after
and applies from the next contact. The template's name, language, header file,
category, Phone Number ID and the Marketing Messages switch are locked while a
campaign is live (`/api/config` refuses before writing anything). `delaySec` is a
whole 1–3600: below 1 removed pacing, above an hour a campaign never visibly moves.

**Templates are keyed on (name, language).** One name approved in English and
Hindi is two rows; a table from before the pair key is rebuilt once in
`openDb`. Deleting a template at Meta deletes every language variant, so once
Meta confirms, every local row of that name goes and its header file is free to
delete (B16); a refused delete leaves both.

**Meta's account and template notices are said, and one is acted on (B18).**
`template_category_update`: an announced change is a warning with its date; a
finished one updates the stored row and, for the template campaigns send,
`S.config.templateCategory` — the cost estimate and the MM API routing follow
the truth, even mid-campaign, because Meta is already billing it that way (the
`/api/config` lock is about the operator, not about Meta). Languages are compared
as `en_US` because these webhooks write `en-US`. `message_template_quality_update`
YELLOW/RED and every `account_update` ban, scheduled ban, restriction (with its
end) and violation are log lines at warn/error; REINSTATE is success. All of them
are ignored for another account's `entry.id`, and the category write needs more:
`provenOurs` — `WABA_ID` known AND equal to `entry.id`. `forOurAccount` lets an
unknown account through, which is fine for a log line and wrong for a write: one
Meta app serving several businesses would let theirs reprice ours. Unconfirmed,
the change is said with the setting to add. The row has no Meta template id, so
name + language within the confirmed account is the match.

**Test sends are rows like any other, marked.** `messages.test = 1` keeps them in
today's cap (owner decision above) but out of the warm-up's sending days — a test
is not evidence the number sends steadily — and they never reach the funnel,
which reads the queue. `sendingDays()` buckets days with `sqlDayShift()`, the
same clock as `todayKey()`, because `reconcileWarmupDays` merges the two. At most 20 an
hour (`TEST_SENDS_PER_HOUR`), refused with the time the next one is allowed: the
button is one click from the live number.

**Warm-up holds survive a restart.** `W.quality` keeps the last real rating, so
a restart does not read UNKNOWN and lift a RED hold, and `W.heldDays` records
sending days spent under YELLOW/RED, which climb no rung. Held days never expire.

**Contacts switched off mid-run are swept in one transaction.** `sweepDisabled`
skips every pending contact who is now disabled in one statement and one log
line; walked one at a time, 5,000 of them froze the process for 151 s.

**Log lines name people with `displayId`.** A phone number gets its `+`; a BSUID
never does. `log()` then masks the number (above), so no call site formats a
person's identity by hand.

**What Meta changes about a template is recorded once, from two sources.**
`services/templateEvents.js`. Webhooks (category done or announced, status,
quality) and every Graph template list (`fetchTemplates` — the screens' fetch
and `startTemplateWatch`, six-hourly under `require.main`) feed one table. A
change is new only when the latest row for that (name, language, kind) says
something different (`to_value` and `effective_at`), so a replay, a redelivery
and a webhook-plus-poll of the same change are one row, while a template that
flips back and forth keeps every flip. A first sighting is a baseline — upgrading
must not announce history — except when Graph names `previous_category`, which
is a recategorisation still inside Meta's 60-day appeal window. A webhook writes
an event only for `provenOurs`: the banner is louder than a log line. Languages
are stored as Graph spells them (`en_US`); the webhooks' `en-US` is converted.
Meta documents no appeal API and no per-account WhatsApp Manager link, so the
app shows the documented page and the clicks (Request Review, 60 days) — do not
invent a deep link that may open the wrong account. Asking Graph for
`previous_category` and `correct_category` is safe only because both are
documented fields: an unknown field fails the whole template list.

**Template languages are Meta's codes, checked before review.**
`validateTemplateInput` refuses anything but `xx`, `xxx` or `xx_YY` — `hindi` or
`en-US` would otherwise wait for review and then fail. The composer suggests
common codes; it does not restrict to them. A campaign sends one language
version; per-contact language is not built (each version can differ in
variables and header, so it is its own design).

**131064 halts.** Meta's cap on utility sends for category misuse lasts at
least 7 days and fails every utility send, so it is in `HALT`, and its
explanation says to use MARKETING for promotions — never the reverse.

**`.env.example` is the setup contract.** `.gitignore` ignores every `.env*`
except it; a test fails when the code reads a setting the example does not
list, and when the example holds any value.

**One-line comments (owner rule, 2026-12).** Every comment in new or changed
code is one line. The long reasons live here.

## Pre-merge review (2026-12) — rules the review added

**An unanswered try is settled by its own status or an EARLIER one's, never a
later one's.** `settleUnknownSend` refuses a tag whose attempt is past the
parked one (`attempts + 1` for an exhausted `failed` row, `attempts` for every
other reason — `retry`, `stopped`, and `disabled`, which `skipDisabledPending`
writes keeping the -2). The row keeps `wamid IS NULL AND error_code IS -2` while
the NEXT try is on the wire, so a status for that next try used to settle the
row mid-flight; then `markSent` overwrote the requeue and a 131049 contact was
written off after one try. A later try's status is held and claimed by its own
send. An EARLIER try's status must settle: try 1 and try 2 both unanswered,
then try 1's report arrives — strict equality refused it, and the contact Meta
says was reached was messaged again. `settleUnknownQ` hands back the retry the
park counted for every reason but `failed`, so "tried N×" stays the tries made. `markRetry` and
`markSkipped` carry `AND wamid IS NULL`: a row Meta's report already settled as
sent is not unsent by a later failure of the same contact. The Stop branch
hands a claimed held failure to `handleDeliveryFailure`, or a 131050 opt-out
arriving in that window was lost.

**Resume asks what Start asks.** A value blanked during the operator's pause
would go out as "there" to everyone left, so `/resume` refuses blanks with the
same sentence.

**The breaker's pause survives a restart.** `resumeIfInterrupted` recognises
`BREAKER_REASON` and leaves it paused with `pauseFlag` set (so Resume works):
resuming it by itself spent five more contacts on the same fault. Halts still
auto-resume, because their probe costs one send.

**Logins: one audit row per blocked caller; past the server-wide limit strangers
share one capped lane, and a browser that signed in before skips it.** Each
refused try used to be an audit row and an fsync that anyone could buy without
signing in; failures past `LOGIN_SLOW.after` in a window are one summary row.
Past it, every answer waits `delayMs` BEFORE the password is checked, right or
wrong, so timing never names a correct guess. Two designs were tried and both
were wrong. A capped one-at-a-time queue for everyone let a flood keep it full
and refuse the RIGHT password, and a locked-out owner cannot press Stop. An
equal wait with no queue capped nothing: many addresses in parallel got
unlimited guesses. The answer is both, split by `services/devices.js`. A correct
password sets `wa_device`, a random cookie whose SHA-256 is kept in
`known_devices`. The cookie is httpOnly, `Path=/api/login` and valid for 90 days
of use. It signs nobody in. A browser carrying a known one waits alone; every
other browser queues for one check per `delayMs`, at most `maxQueue` waiting, and
is refused UNCHECKED when the queue is full. That is about 450 guesses per
15 minutes across the whole internet, and the owner's own browser is never
behind them. The per-caller cap (10 per 15 minutes per address or /64) applies
to everyone, and the password's strength (`passwordWeakness` warns at boot) is
the rest. An owner on a NEW browser during a sustained flood can still be told
to wait; that is the residual.

**An open socket is not use, and neither is a poll.** `sessionAlive` validates
without touching `lastSeen`; the minute timer and the socket handshake use it.
`getSession` refreshed every socket's session every minute, so a forgotten tab
never reached the 12-hour idle limit. The same was true over HTTP: the
Diagnostics (15 s) and forwarding-card (20 s) polls, the template-review poll,
the socket-driven template reloads and the open thread's refresh on each new
message all went through `requireAuth`, and so did the reloads a pushed state
change triggers: the contact list (opt-out totals), Settings' counts, and the
skip report (phase, retrying). Those use `api.poll`, which sends
`X-Background: 1`, and `requireAuth` checks such a request with `sessionAlive`.
A screen's FIRST load is the operator opening it and still counts, which is why
the state-driven effects keep an "opened" ref. Anything new the page fetches on
a timer or a socket event goes through `api.poll`; there is a test on each.

**One caller rule, `lib/net.js:callerKey`.** IPv6 is expanded (`::`, leading
zeros, zone id) before taking the /64; split on `:` as written, one /64 read as
thousands of callers and walked round all three limiters.

**The webhook's refusals are throttled and struck.** No body at all is 400 and
a strike (it was a 500 "misconfigured" at error level, reachable by anyone who
can reach the port); an encoded body is a strike. Each reason logs once a minute.

**A forward that got no answer is not sent again at once.** A throw that
`requestNeverSent` cannot rule out is a charged, backed-off failure, not a stop
retried within the minute. Every forward carries
`biz_opaque_callback_data = fwd:<inbound wamid>` (a media header `…:head`), and
before a second try `settleIfLanded` asks `heldTagged` whether Meta's status for
the first one arrived — if so the row is settled as sent and nothing is re-sent.
No answer is about the line to Meta, not the message, so it also ENDS the pass
and pauses the queue (`pauseNoAnswer`: 1, 2, 4, 8, then 15 minutes for
no-answers within 30 minutes of each other; reset by any HTTP answer, a refusal
included, and by `settingsChanged`) with the reason on the card; carrying on
charged every queued row a try for one outage. A pause is never SHORTENED:
`pauseNoAnswer` and the late-refusal pause in `onDeliveryFailure` both keep the
later deadline, so a no-answer landing during a 15-minute account pause cannot
cut it to one. A pause's card line is marked `pause` and cleared when the pause
ends; otherwise "paused until <a past time>" stayed up whenever nothing else
was sent. The reminder and the over-limit note pause the same way, and keep
their claims, because they may have arrived: releasing the reminder's claim
on no answer sent one a minute. A download link whose text got
no answer is kept, and owns the bytes from then on: the text may be in the
owner's chat, and dropping the link made it a dead one. A last try that got no
answer never becomes a "refused" note — the file may have arrived.

**A refused over-limit note hands its files back.** `forward_cap_notes.note_wamid`
records the note; a late refusal clears the files' `noted_at` so the next note
names them, and a stop code also releases the hour.

**Files behind download links have a disk budget (`LINK_BUDGET`, 1 GB).** A link
holds its bytes for 24 hours past every sweep, so one sender's archives could
fill the disk; past the budget a file goes as a note. A link to a file no
scanner read says "Not virus-scanned" in the message — refusing such links
would end zip forwarding on every server without ClamAV.

**The identity repair rebuilds the OLD guess.** `oldGuess = normalize(x, '91')`:
the old code always assumed India, so the repair must look for 91+ whatever
`DEFAULT_COUNTRY_CODE` says now, or a non-Indian business upgrading loses every
opt-out it ever recorded. If the repair throws at boot, a campaign waiting to
auto-resume is paused instead (opt-outs may not be honoured until it runs). The
"replies sent to a stranger" count leaves out refused replies and the owner's
own forwarding number.

**Template events: an undated copy of a dated move is the same news.** The poll
cannot see `category_update_timestamp`; its copy of an announced move is not a
second event, and a webhook date arriving after the poll fills the undated row.
`template_seen.status` is written as Graph spells it (`graphStatusOf`:
REINSTATED → APPROVED; events Graph has no status for are not kept), or the next
poll reports the webhook's own word as a change. A category the poll finds for
the template campaigns send updates `S.config.templateCategory`, exactly as the
webhook does.

**Start and a test send stop when the values did not save.** `saveParams`
reverts the screen only on a real refusal (`ok: false`); no answer or a 5xx keeps
the edit unsaved and returns an error, and `doStart`/`sendTest` alert on it
instead of sending the old values. Any pause that is not the operator's own (a
halt, the breaker, a cap) shows Pause beside Resume, because Pause is the one way
to unlock the values. Template-change lines from the poll say "noticed <date>":
the poll knows when it looked, not when Meta acted.

## US numbers and the second password (2026-12) — owner decisions

**A US number's 131049 is the US marketing pause, and it is never retried.**
Meta stopped delivering MARKETING templates to US numbers (+1 with a US area
code) on 1 April 2025 and reports the refusal as 131049, the per-person cap's
code — so the day-apart ladder spent three more days on a refusal no retry
lifts. `lib/errors.js:usMarketingPause(code, phone)` (131049 or 131066 AND
`lib/phone.js:isUsNumber`) is asked by both entrances (`scheduleRetry`,
`handleDeliveryFailure` → `'usPause'`) and by `wouldTryAgain`; `explainFor` is
`explainError` told who the message was for, and every report row, log hint and
skip-report line goes through it, so nothing promises a US row a retry. The skip
report files them as `usPause`, never "worth trying again". The first attempt
still goes: if Meta lifts the pause, campaigns just work. The contact stays
enabled — utility messages and replies still reach them. `isUsNumber` is +1 with
a valid NANP shape and an area code NOT on `NON_US_NANP` (Canada, Bermuda, the
Caribbean nations); US territories count as US. `ponytail:` the list is fixed,
so a new Canadian overlay reads as US until added — extra codes on the list are
harmless (they fall back to the ordinary ladder). The upload and stage routes
return `usNumbers` and log it; `/start` warns only for a MARKETING template.
Contacts the old code had already parked on 131049's ladder are closed once at
boot by `repair.js:closeUsRetries` (marker `us-marketing-pause`), before the
resume grace timer: `'failed'` with their code, and `attempts - 1`, because a
waiting row reads `attempts` as tries made and a failed row reads
`attempts + 1`.

**Credentials and the forwarding number need the password again (C9).**
`/api/config` asks `auth.confirmPassword` before its first write when the access
token, Phone Number ID, WABA ID or forwarding number would CHANGE — a value sent
back unchanged asks nothing, because Settings saves those fields on every blur.
Clearing the forwarding number or switching forwarding off is not guarded: it
redirects nothing. No password is 403 `needsPassword`; a wrong one is 403, is
audited, and counts in the same per-caller `attempts` map as sign-in (so the
11th try in 15 minutes is 429 even when right); the fifth wrong in one session
destroys it (401). Every validation in `/api/config` runs before the guard and
the guard before the first write — the daily cap used to be checked after the
token was written. The screen asks inside the card (`PasswordConfirm`) and
resends the same body with `password`, which the audit trail redacts by key. A
blur handler must be `() => saveCreds()`: `onBlur={saveCreds}` would post the
event as the password. A successful `/api/config` answers with the Phone Number
ID and WABA ID now in force (never the token), and Settings writes them into
the app-wide `account`: that object is fetched once at sign-in and the form
re-seeds from it on every visit and on Cancel, so without the write-back the
next blur sent the OLD ID — a silent revert before this guard, a password
prompt for one after it.

## Gotchas

- **`node:sqlite` binds anonymous `?` placeholders strictly by position.**
  Mixing `?` and `?2` in one statement throws "column index out of range".
  Repeat the value instead — see `pageOfMessages` in `services/inbox.js`.
- **Escape `%` and `_` in LIKE patterns.** Unescaped, a search for `50%` matches
  every row.
- **`= 'x'` is not `IS 'x'` when the column can be NULL, and a negated one fails
  open in the wrong direction.** `messages.status` is NULL on every inbound row
  and on an outbound one Meta has not reported on yet. `NULL = 'failed'` is
  **NULL**, not false — so `NOT (dir = 'out' AND status = 'failed')` evaluates to
  `NOT NULL` = NULL, and a WHERE clause treats NULL as not-true. Written that
  way, the inbox visibility rule hid *every* outbound message from the moment it
  was sent until its delivery receipt arrived. SQLite's `IS` is null-safe
  equality and yields a real false; the codebase already relies on it for
  `run_id IS ?`. There is a test asserting a status-less outbound stays visible.
- **Pagination cursors are `(at, rowid)`, not `at`.** Meta timestamps in whole
  seconds, so ties are routine, and an `at`-only cursor silently drops every
  message that ties with a page boundary.
- **Route order is a security boundary.** `/webhook` mounts before `requireAuth`;
  everything after it is protected by default. Also mount specific paths before
  parameterised ones — `/inbox/search` and `/inbox/everyone` before `/inbox/:waId`.
- **A height read right after React put something on the page can be the unstyled
  one.** Tailwind runs in the browser and makes the styles of a class it sees for the
  first time a moment later. The first chat opened after a page load was scrolled to
  its end before its text had line breaks, and stood 200 pixels above the newest
  message. The effect in `Thread` now follows the messages for a second as they grow.
- **`migrateJsonToSql` and `migrateOptOuts` rename their source files.** They run
  only under `require.main === module` in `server.js`. Never call them at require
  time, or `npm test` renames the repo's own state files. `reconcileWarmupDays`
  is in the same block for the same reason — it *writes* `warmup.json`, so the
  test that covers it snapshots and restores that file.
- **`Number(x)` is a validator; `parseInt(x)` is not.** `/api/config` used to
  coerce anything unparseable into a working setting, and both settings failed
  towards MORE sending: `delaySec: "abc"` became `Math.max(1, NaN)` → `NaN` →
  `sleep(NaN)` fires immediately, removing the pause between sends entirely, and
  `dailyCap: "abc"` became `NaN || 0` → `0`, which is the operator's own "no
  cap". Reject what does not parse rather than guess a value that spends money.
- **Meta states one media `sha256` in two encodings.** The webhook envelope
  carries **base64** (`/ZYvm28…D6xw=`); `GET /{media-id}` carries **hex**
  (`fd962f9b…43eb1c`). Same 32 bytes. `sha256Hex()` in `services/media.js`
  normalises before comparing, and every comparison must go through it. The
  original code compared the preferred webhook value against a hex digest, so it
  refused **every** inbound file on every deployment that had one — and the test
  suite missed it for 400+ tests because the fixtures seeded hex. If you write a
  media fixture, seed base64: that is what production sends.
- **The Resumable Upload API keys on `APP_ID`**, not the WABA id. Its second call
  needs `Authorization: OAuth`, not `Bearer` — the one documented exception in
  the whole Graph surface.
- **Template creation needs an `h:…` handle; sending needs a `media_id`.** Same
  bytes, two identifiers, not interchangeable. Meta deletes media WE upload at 30 days,
  and media a customer sends (the webhook's id) at 7 — `INBOUND_TTL_MS`. It was 30
  until 9 Oct 2025; the app said 30 for a year after, so Save failed with Meta's
  error instead of ours on days 8–30.
- **`statfs` reports three numbers, not two.** `bavail` is what a non-root
  process may use; `bfree - bavail` is the filesystem's root reserve (ext4 keeps
  5%, about 1 GB on a 20 GB disk). It is neither free nor used by anything, so
  subtracting only `free` folded it into "everything else" and overstated the OS
  by a gigabyte. `volume()` returns it and `overview()` subtracts it separately.
- **`buildState()` runs once per message sent, so nothing in it may ask twice.**
  `lastRunSummary(already)` takes the aggregates the caller has just computed and
  reuses them when the last run *is* the current run — which it is except in the
  moments after a Reset. It was re-running progress, counts, funnel and nextRetry
  independently, four aggregates including a three-table join, for numbers
  already in scope. Passed in rather than memoised: a cache would need
  invalidating on every webhook, and the point of deriving these numbers is that
  there is nothing to keep in step.
- **A sweep that runs per-request turns a defence into an amplifier.** The auth
  rate limiter's map sweep is throttled to once a minute. Sweeping on every
  first-sighting of an IP is O(n) per new IP, so a scan from many distinct
  addresses — exactly what probing a public hostname looks like — made it O(n²)
  in the number of probes. Entries expire on a clock, so a more frequent sweep
  cannot find anything a once-per-window one misses.
- **A CSV the operator downloads needs a UTF-8 BOM and must not be a `data:`
  URI.** Excel on Windows decodes a BOM-less CSV as the system codepage, which
  turns a customer's name into mojibake — not cosmetic when the file is a contact
  list. And the `data:` URI was built into the anchor's href on every render, so
  a large group serialised megabytes nobody had asked for and hit the browser's
  URL cap; it is a `Blob` created on click and revoked after.
- **A test server must `listen(0, '127.0.0.1')`, never bare `listen(0)`.** On
  macOS/BSD a wildcard bind can be handed a port another local process already
  holds on `127.0.0.1` — IDE language servers do — and a request to
  `127.0.0.1:port` then reaches THAT process ("Healthy", "404 page not found").
  test.js's `createServer` override enforces it and answers `Connection: close`,
  so no pooled keep-alive socket outlives a test's server.
- **One test fails by design in the two minutes after midnight in the business's
  time zone.** "a rolling park wakes at IST midnight when that comes first"
  compares against `nextIstMidnight`, which adds two minutes of slack. Run the
  suite again after 00:02 before treating it as a regression.
- **A hook's dependency list is read on every render, so order matters in
  `App`.** An effect whose deps name a `useCallback` declared further down
  throws "Cannot access … before initialization" and the whole dashboard renders
  blank. The Babel test only proves the scripts compile; load the page in a
  browser after touching `app.jsx`.
- **Every wait in the loop must yield, even one whose time has passed.** A test's
  stubbed `fetch` is an `async` function, so it resolves on the microtask queue
  and never gives timers a turn. The rate-limit park computes its deadline before
  a synchronous fsync and a broadcast; when those outlast a short floor,
  `sleepUntil` used to return without awaiting anything, and the loop spun on
  microtasks forever — the test's own `until`, the Stop and the teardown never
  ran, and the suite hung under load while passing on a quiet machine.
  `sleepUntil` now awaits `sleep(0)` for a deadline already past (or NaN), and
  there is a test that a past deadline lets a queued timer fire.
- **A log assertion marks an ENTRY, never an index.** `S.logs` is capped at 500
  and drops from the front, so `S.logs.slice(S.logs.length)` taken when the log
  is full reads nothing — a "was it logged" test fails and a "was it NOT logged"
  test passes vacuously, depending on how many tests ran before it. Use
  `logMark()` / `logsAfter(mark)` at the top of `test.js`.
- **A timing assertion must out-margin the wait it measures.** `sleepUntil`
  polls once a second, so "Stop answered within 1.5 s" failed one run in
  twenty under load. The budget is 2.5 s, which still proves Stop is not ignored.
- **The app runs on Express 5, and four things in `server.js` exist for it.**
  The catch-all is `'/{*splat}'` (a bare `'*'` throws at boot under
  path-to-regexp 8, and the braces make it match `/` too), and `spaShell`
  sends `index.html` with `{ root }`: send 1.x refuses a whole absolute path
  through any dot-folder, so an install under `~/.apps` or a worktree answered
  every deep link 404 while `/` (served by `express.static`) still worked.
  `req.body ??= {}`
  runs after the body parsers, because body-parser 2 leaves `req.body`
  undefined when nothing was parsed and the routes destructure it — a POST
  with no body was a 500. `lastStop` sends only a 400–599 status, because
  `res.status()` now throws outside 100–999 and the throw reached Express's
  default page with a stack. Express 5 also hands a rejected `async` route to
  `lastStop` by itself. `req.query` uses the simple parser, so `a[b]=1` is a
  key, not an object. Tests: "Express 5 — the wiring answers…" in `test.js`.
- **Frontend scripts share one global scope** and load in the order listed in
  `index.html`. A `const` used by two views belongs in `ui.jsx`, which loads
  first.
- **React, Babel and Tailwind are vendored in `public/vendor/`, not on a CDN.**
  This dashboard holds a session cookie and a Meta token that can spend money, so
  a compromised unpkg would own both. Committing the prebuilt files keeps the
  no-build-step property *and* removes the supply chain — do not "tidy" them back
  into `<script src="https://…">`. Versions are pinned in the filenames' own
  provenance: React 18.3.1, Babel standalone 7.28.4, Tailwind CDN 3.4.16. Babel
  must stay on 7 — 8 defaults JSX to the automatic runtime, which emits an ESM
  `import` that Babel standalone cannot execute as a classic script.

## Add-ons

What one business connects to this app lives in `integrations/<name>/`, never in
`src/`: the app is shared, and only the add-on differs from one install to the
next. The README in each folder is its whole documentation, settings included.

- **An add-on is loaded only where its key is set in `.env`** (`integrations/index.js`).
  Without the key nothing of it runs: no table, no route, no timer, no package.
- **It may use `src/`; `src/` never knows of it.** `server.js` has the one line that
  loads add-ons, before `auth.mount(app)`, because each opens its requests with a
  key of its own. What it adds for people goes behind the dashboard password.
- **Its packages are its own** (`package.json` and lock in the folder), so the app
  stays at four dependencies. `order-dispatch` uses `sharp`, which comes ready-made
  for each system as an optional package: nothing is compiled or fetched by a script,
  which is what broke the deploys named under "Not `better-sqlite3`".
- **It may name the file that went with a message** (`addFileLookup` in
  `services/inbox.js`): a function from a message id to `{ name, href }` or nothing, and
  the chat shows "Open <name>" over the text. It is asked for every message of ours on
  the page, so it must be one look into an index. `order-dispatch` gives the PDF, only
  while there is one to open.
- **A fault in an add-on never stops the app.** One that does not start is logged
  with what to run, and the app serves without it.
- Its tests are its own too: `npm test --prefix integrations/<name>`. `test.js` sets
  every add-on's key to `''`, so a key in a developer's `.env` changes nothing there.

## Conventions

- Comments explain **why**, not what. If a line looks removable and is not, the
  comment says what breaks.
- Errors returned to routes are `{ ok: false, error }` objects, never throws —
  every caller has to turn the failure into a sentence an operator can act on.
- Error messages name the fix, not just the fault. `lib/errors.js` maps Meta's
  numeric codes to "what happened — what to do".
- `ponytail:` marks a deliberate simplification and names its ceiling and
  upgrade path.
- Tests assert behaviour, and the assertion message says why it matters.
- Every comment in new or changed code is **one line** (owner rule, 2026-12).
  The long reason goes in this file.
- **Commits carry no `Co-Authored-By` trailer.**

## Public repo

This repository is public and is the subject of a YouTube explainer. History was
rewritten once with `git filter-repo` to purge real data.

- No real phone numbers or names. Fixtures use `9000000001`+ and names like
  Asha / Rahul / Marco / Sarah.
- No real Meta IDs or tokens in `src/config.js` fallbacks — they default to `''`.
- `docs/` is gitignored on purpose. The public docs are `README.md`,
  `CSV-FORMAT.md` and this file.
- `*.csv` is gitignored except `contacts-template.csv`.
- The deployment URL and hosting details are not mentioned publicly.

**`failed` holds two populations, and each row says which.** A contact lands in
"Failed, given up on" either by exhausting every attempt Settings allows *or* by carrying a
code `skipDisposition()` does not name — `unclassified` never retries, so those
were tried exactly once. On a real run of 775 the bucket was thirteen contacts,
all `130472`, all with `attempts = 0`: none of them had ever been on the ladder,
while a hundred `131049`s were still climbing it. The count alone made that look
impossible ("how did thirteen finish before a hundred that started earlier?"), so
`FunnelContact` now prints `tried 6×` or `tried once · not retried` on every
given-up row. `attempts` counts RETRIES, so the number of tries is one more —
the CSV column follows the same rule.

**"How many times did we try" has three answers, and `triesFor()` in `ui.jsx` is
the only place that knows them.** `attempts + 1` for a contact that was actually
sent to; **zero** for `skipped_reason = 'disabled'` — switched off before the
queue reached them, so nothing went out and nothing was billed, and "tried once"
about someone we never messaged is the report inventing an attempt; and
`attempts` exactly for a `retrying` row, whose next go has not happened yet —
and for a `stopped` row, whose next go never will (for those the server keeps
`attempts` as the tries actually made, the in-flight send at the Stop included,
so zero reads "Never sent").
`routes/campaign.js:/campaign/skips` already drew these distinctions and the
funnel card did not, so the same contact was "never attempted" on one screen and
"tried once" on the other. The Download-full-report CSV and the on-screen row
both read this one function.

**The full-campaign report is built in the browser from rows already on screen.**
`Funnel`'s "Download full report" writes the funnel counts as a `Metric,Contacts`
block, a blank line, then every contact — one ragged CSV, because two files can
be separated from each other and a spreadsheet reads ragged rows without
complaint. The summary is the same `funnel` object the card renders and the rows
carry the server-stamped `bucket`, so the file and the screen cannot disagree;
nothing in it re-derives an outcome. It appears only where the contact rows are
actually loaded — History — because the live state broadcast deliberately does
not carry the list. UTF-8 BOM and `Blob`-on-click, for the reasons in Gotchas.

**`130472` is explained but deliberately unclassified.** It is Meta's marketing
holdout: a slice of recipients excluded to measure the effect on the rest. Not in
`RETRY`, because a holdout window runs for days or weeks and every retry would
land inside the same one — guaranteed-useless sends per contact and a
report promising retries that cannot work. Not in `PERMANENT` either: switching
the contact off over a temporary holdout drops a real customer from every future
campaign. `unclassified` is exactly the behaviour wanted — reported, never
retried, never written off — and the `META_ERRORS` entry exists so that report is
a sentence rather than a bare number to look up.

## Known open items

- `skipDisposition()` is written, but its tables are a policy call, not a
  reference: adding a code to `RETRY` costs re-sends if it was wrong, and adding
  one to `PERMANENT` quietly writes a customer off. Unlisted codes stay
  `unclassified` on purpose.
- `scanBuffer` holds the whole file in memory. Backpressure is handled, so the
  cost is one copy rather than two, but true streaming to clamd is still future
  work.
- Inbox media sends one thread at a time. Sending one file to several
  conversations at once needs its own queue, per-recipient reporting and
  per-contact window filtering, which starts to be the campaign loop's job. The
  library already makes the file free to reuse, so the saving would only be in
  clicks.
