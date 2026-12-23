'use strict';
// The message store. node:sqlite is built into Node 22.5+, so this file adds a
// database without adding a dependency and without a native compile step —
// which is the whole reason it is not better-sqlite3. Two previous Linux
// deploys of this project were broken by npm native bindings.
const { FILES } = require('../config');

// Must run before the node:sqlite require below: on Node 20 that require throws
// "Cannot find module 'node:sqlite'", which tells a self-hoster nothing.
// Function declarations hoist, so calling it above the require is safe.
function nodeVersionOk(version = process.versions.node) {
  const [maj, min] = version.split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 5);
}

if (!nodeVersionOk()) {
  console.error(`[FATAL] Node ${process.versions.node} is too old. This app stores messages in SQLite via the built-in node:sqlite module, which needs Node 22.5.0 or newer.`);
  process.exit(1);
}

const { DatabaseSync } = require('node:sqlite');

// Every statement is IF NOT EXISTS so boot is idempotent and a schema addition
// is a line in this string rather than a migration framework.
// Keyed on (name, language) like Meta: one name holds a row per language variant. A function, so openDb's rebuild reuses it.
const templatesTable = t => `CREATE TABLE IF NOT EXISTS ${t} (
  name          TEXT NOT NULL,
  display_name  TEXT,
  language      TEXT NOT NULL,
  category      TEXT NOT NULL,
  header_format TEXT,
  header_text   TEXT,
  header_asset  INTEGER REFERENCES media_assets(id),
  body_text     TEXT NOT NULL,
  footer_text   TEXT,
  buttons_json  TEXT,
  var_count     INTEGER NOT NULL DEFAULT 0,
  status        TEXT,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (name, language)
);`;
const TEMPLATE_COLS = 'name, display_name, language, category, header_format, header_text, header_asset, '
  + 'body_text, footer_text, buttons_json, var_count, status, created_at';

// A table from before the pair key is rebuilt once, inside one transaction; a header id nothing points to is cleared.
function keyTemplatesByLanguage(d) {
  const pk = d.prepare('PRAGMA table_info(templates)').all().filter(c => c.pk).map(c => c.name);
  if (pk.includes('language')) return;
  d.exec('BEGIN');
  try {
    d.exec('DROP TABLE IF EXISTS templates_rebuild');
    d.exec(templatesTable('templates_rebuild'));
    d.exec(`INSERT OR IGNORE INTO templates_rebuild (${TEMPLATE_COLS})
            SELECT ${TEMPLATE_COLS.replace('header_asset', '(SELECT id FROM media_assets WHERE id = templates.header_asset)')}
              FROM templates`);
    d.exec('DROP TABLE templates');
    d.exec('ALTER TABLE templates_rebuild RENAME TO templates');
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS webhook_events (
  id           INTEGER PRIMARY KEY,
  received_at  INTEGER NOT NULL,
  body         TEXT    NOT NULL,
  processed_at INTEGER
);

CREATE TABLE IF NOT EXISTS threads (
  wa_id           TEXT PRIMARY KEY,
  name            TEXT,
  unread          INTEGER NOT NULL DEFAULT 0,
  last_inbound_at INTEGER NOT NULL DEFAULT 0,
  last_at         INTEGER NOT NULL DEFAULT 0
);

-- Files uploaded for use as a template header. sha256 is the dedupe key: the
-- same PDF dragged in twice is one row and one file on disk, which also means
-- one Resumable Upload and one media id.
--
-- Two Meta identifiers for the same bytes, and they are not interchangeable.
-- meta_handle (h:…) is what template CREATION requires and is single-use per
-- submission; media_id is what SENDING requires and Meta deletes it at 30 days.
-- A template approved with a handle cannot be sent with that handle, which is
-- why the file needs a row rather than a variable.
CREATE TABLE IF NOT EXISTS media_assets (
  id           INTEGER PRIMARY KEY,
  sha256       TEXT NOT NULL UNIQUE,
  path         TEXT NOT NULL,
  filename     TEXT NOT NULL,
  mime_type    TEXT NOT NULL,
  file_size    INTEGER NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('image','video','document')),
  meta_handle  TEXT,
  media_id     TEXT,
  media_id_at  INTEGER,
  uploaded_at  INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Local memory of what WE submitted, not a cache of Meta's copy. Meta stays the
-- source of truth for the status column — the approval poller keeps reading it
-- from Graph. But GET /message_templates returns no display name and no link
-- back to the file on our disk, so without this row a template approved with an
-- attachment cannot find its own attachment.
${templatesTable('templates')}

-- One list with one switch. Before this table there were two — the CSV array in
-- memory and a flat Set in opt-outs.json — and a person who was in both existed
-- twice with no single row to look at.
--
-- Three things write the enabled column: the customer tapping the quick-reply button
-- ('opt_out'), the operator clicking disable ('manual'), and a hard send failure
-- ('failed_hard'). Keeping the compliance path costs nothing here and losing it
-- is expensive: Meta drops the number's quality rating for messaging people who
-- opted out, and quality gates the tier the warm-up ladder is climbing.
CREATE TABLE IF NOT EXISTS contacts (
  phone           TEXT PRIMARY KEY,       -- normalized dial string, no +
  name            TEXT,
  fields_json     TEXT,                   -- other CSV columns, verbatim
  first_seen      INTEGER NOT NULL,
  last_messaged   INTEGER,
  enabled         INTEGER NOT NULL DEFAULT 1,
  disabled_reason TEXT,                   -- 'manual' | 'opt_out' | 'failed_hard'
  disabled_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_contacts_enabled ON contacts(enabled);

-- The opt-out, kept apart from the contact it is about.
--
-- contacts.enabled used to be the whole record, which made "delete this
-- contact" and "forget they opted out" the same action — and the next CSV
-- upload then re-created them as enabled and messaged them again. A row here
-- outlives the contacts row on purpose: it is the compliance record, and the
-- contacts row is only the customer list.
--
-- Only an explicit manual re-enable removes a row from this table. Nothing
-- automatic does, because every automatic path into disabled is a reason to
-- stay there.
CREATE TABLE IF NOT EXISTS suppressed (
  phone  TEXT PRIMARY KEY,   -- normalized dial string, no +
  reason TEXT,               -- 'manual' | 'opt_out' | 'failed_hard'
  at     INTEGER NOT NULL
);

-- One-time data repairs, each marked in the same transaction as its edits, so it runs once and Diagnostics can say what it did.
CREATE TABLE IF NOT EXISTS repairs (
  name    TEXT PRIMARY KEY,
  ran_at  INTEGER NOT NULL,
  summary TEXT
);

-- Provenance. Which upload introduced which contacts, and what the file was.
-- skipped_count is the number this app used to throw away in silence.
CREATE TABLE IF NOT EXISTS csv_uploads (
  id            INTEGER PRIMARY KEY,
  uploaded_at   INTEGER NOT NULL,
  filename      TEXT,
  row_count     INTEGER NOT NULL,
  new_count     INTEGER NOT NULL,   -- rows that were not already contacts
  skipped_count INTEGER NOT NULL    -- rows with no usable phone number
);

CREATE TABLE IF NOT EXISTS campaign_runs (
  id         INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  label      TEXT
);

-- The send queue, on disk. This replaces the contacts array that used to be
-- snapshotted into campaign.json and the S.currentIdx integer that walked it.
--
-- The resume point is DERIVED from what was actually sent rather than saved as
-- a counter. An index that a crash leaves ahead of reality silently skips
-- people, and nothing downstream can tell — the old design's worst failure mode
-- and the reason this table exists at all.
--
-- Rows are written at CSV upload, not at /start: the queue is then durable from
-- the moment the operator has one, so a restart before sending begins loses
-- nothing either.
CREATE TABLE IF NOT EXISTS run_recipients (
  run_id         INTEGER NOT NULL REFERENCES campaign_runs(id),
  phone          TEXT    NOT NULL,
  name           TEXT,
  seq            INTEGER NOT NULL,   -- send order, fixed when the run is built
  wamid          TEXT,               -- set on accept; NULL = not yet attempted
  skipped_reason TEXT,               -- 'disabled' | 'failed' | 'skipped' | 'retry' | 'stopped'
  error_code     INTEGER,            -- Meta's code, for the skip report
  attempted_at   INTEGER,
  PRIMARY KEY (run_id, phone)
);
-- Plain (run_id, seq), for the report queries that walk a whole run in order —
-- recipientsQ, skippedQ, buildRun's readback.
CREATE INDEX IF NOT EXISTS idx_run_recipients_seq ON run_recipients(run_id, seq);
-- The loop's own index, and it is partial on exactly the predicate nextPending's
-- first half asks: contacts nobody has attempted yet, in send order.
--
-- It was dropped once, correctly at the time. The retry ladder had widened
-- nextPending's WHERE into a DISJUNCTION — untried OR a 'retry' row whose
-- deadline has passed — which no longer implies this predicate, so SQLite
-- stopped choosing the index while still paying to maintain it on every write.
-- Splitting that query back into two (services/messages.js) makes the predicate
-- exact again, and the index earns its keep: without it the seek degrades to a
-- scan over every already-resolved row in the run before reaching the first
-- untried one — O(n) per message, so O(n²) per campaign.
--
-- It also SHRINKS as the run drains, which is the property the plain index does
-- not have: at the end of a 20k run it holds nothing at all.
CREATE INDEX IF NOT EXISTS idx_run_recipients_pending ON run_recipients(run_id, seq)
  WHERE wamid IS NULL AND skipped_reason IS NULL;

CREATE TABLE IF NOT EXISTS messages (
  wamid       TEXT PRIMARY KEY,
  wa_id       TEXT NOT NULL,
  dir         TEXT NOT NULL CHECK (dir IN ('in','out')),
  type        TEXT NOT NULL,
  body        TEXT,
  raw         TEXT,
  at          INTEGER NOT NULL,
  status      TEXT,
  status_at   INTEGER,
  error_code  INTEGER,
  error_title TEXT,
  run_id      INTEGER REFERENCES campaign_runs(id)
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(wa_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_run    ON messages(run_id, status);
-- COVERING, and it is the one index in this file whose absence gets worse with
-- time rather than with load. sentSince() groups by wa_id, and a GROUP BY makes
-- SQLite prefer idx_messages_thread (wa_id, at) — which has the grouping column
-- first but no way to seek on at, so it SCANS THE WHOLE TABLE. The scan is over
-- all history, not over today: at 200k messages it measured 13ms, once per
-- message sent, on a synchronous driver that blocks webhook ingestion while it
-- runs. Every column sentSince and sendingDays touch is in here, so the range
-- seek on at answers both without visiting the table at all.
CREATE INDEX IF NOT EXISTS idx_messages_cap ON messages(at, wa_id, status)
  WHERE dir = 'out' AND type = 'template';

CREATE TABLE IF NOT EXISTS media (
  media_id      TEXT PRIMARY KEY,
  wamid         TEXT NOT NULL,
  mime_type     TEXT,
  filename      TEXT,
  file_size     INTEGER,
  sha256        TEXT,
  path          TEXT,
  downloaded_at INTEGER
);
-- Every inbox page joins media on wamid, and every sweep and Discard asks whether a file is shared by path (B14).
CREATE INDEX IF NOT EXISTS idx_media_wamid ON media (wamid);
CREATE INDEX IF NOT EXISTS idx_media_path  ON media (path) WHERE path IS NOT NULL;

-- Forwarding to the mirror number (Settings, Forwarding). The queue on disk,
-- one row per inbound message, keyed on that message's wamid so a redelivered
-- webhook or a Diagnostics replay cannot queue it twice. Pending is
-- sent_at IS NULL AND gave_up_at IS NULL. sent_wamid is the LAST message the
-- forward consisted of, the one a failure webhook is matched against.
-- next_try_at is the back-off after a failure about the message itself, and
-- lets the rows behind it go first meanwhile. error keeps the reason an
-- attachment went as a note even once the row is sent. No
-- foreign key to messages: the queue must never be the reason a message row
-- cannot be written or removed.
CREATE TABLE IF NOT EXISTS forwards (
  wamid      TEXT PRIMARY KEY,
  queued_at  INTEGER NOT NULL,
  sent_at    INTEGER,
  sent_wamid TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  error      TEXT,
  next_try_at INTEGER,
  gave_up_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_forwards_pending ON forwards(queued_at)
  WHERE sent_at IS NULL AND gave_up_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_forwards_sent ON forwards(sent_wamid)
  WHERE sent_wamid IS NOT NULL;

-- One reminder per mirror window. window_start is the mirror's last_inbound_at
-- the reminder was about; the INSERT OR IGNORE is the claim, taken BEFORE the
-- send, so two ticks cannot both remind, and released if the send fails.
CREATE TABLE IF NOT EXISTS forward_reminders (
  window_start INTEGER PRIMARY KEY,
  sent_at      INTEGER NOT NULL
);

-- Who did what: one row per state-changing request or export, secrets redacted (C9).
CREATE TABLE IF NOT EXISTS audit_log (
  id      INTEGER PRIMARY KEY,
  at      INTEGER NOT NULL,
  session TEXT,
  ip      TEXT,
  device  TEXT,
  action  TEXT NOT NULL,
  target  TEXT,
  status  INTEGER,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log (at);

CREATE INDEX IF NOT EXISTS idx_forwards_sent_at ON forwards(sent_at) WHERE sent_at IS NOT NULL;

-- A forwarded file Meta cannot carry goes as a private link; only the token's SHA-256 is kept, so a copied database opens nothing.
CREATE TABLE IF NOT EXISTS forward_links (
  token_hash TEXT PRIMARY KEY,
  media_id   TEXT NOT NULL,
  wamid      TEXT NOT NULL,
  filename   TEXT,
  size       INTEGER,
  own_bytes  INTEGER NOT NULL DEFAULT 0,  -- 1 when the forward fetched the bytes, so the link's expiry may remove them
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  downloads  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_forward_links_media  ON forward_links(media_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_forward_links_expiry ON forward_links(expires_at);

-- Browsers that have signed in. Only the cookie's SHA-256 is kept; it signs nobody in, it only skips the queue a flood of guesses builds.
CREATE TABLE IF NOT EXISTS known_devices (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);

-- The last over-the-cap note per sender, claimed before the send like forward_reminders, so one sender gets one note an hour.
CREATE TABLE IF NOT EXISTS forward_cap_notes (
  wa_id    TEXT PRIMARY KEY,
  noted_at INTEGER NOT NULL
);

-- One claim row per IST month per threshold (800, 1000): the warning is logged once, and a reboot does not repeat it.
CREATE TABLE IF NOT EXISTS service_notices (
  month     TEXT    NOT NULL,
  threshold INTEGER NOT NULL,
  noted_at  INTEGER NOT NULL,
  PRIMARY KEY (month, threshold)
);

-- What Meta changed about a template, in order: category, an announced category change, review status, quality.
-- Kept until dismissed and after, so the operator can see when a template started costing more and appeal it.
CREATE TABLE IF NOT EXISTS template_events (
  id           INTEGER PRIMARY KEY,
  at           INTEGER NOT NULL,
  name         TEXT    NOT NULL,
  language     TEXT    NOT NULL DEFAULT '',
  kind         TEXT    NOT NULL,
  from_value   TEXT,
  to_value     TEXT,
  effective_at INTEGER,
  reason       TEXT,
  template_id  TEXT,
  source       TEXT    NOT NULL,
  seen_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_template_events_latest ON template_events(name, language, kind, id);
CREATE INDEX IF NOT EXISTS idx_template_events_unseen ON template_events(id) WHERE seen_at IS NULL;

-- The last category, status and quality this server saw for each template, so a change found by polling is a change.
CREATE TABLE IF NOT EXISTS template_seen (
  name     TEXT    NOT NULL,
  language TEXT    NOT NULL,
  category TEXT,
  status   TEXT,
  quality  TEXT,
  at       INTEGER NOT NULL,
  PRIMARY KEY (name, language)
);
`;

// SQLite has no ALTER TABLE … ADD COLUMN IF NOT EXISTS, and openDb runs on
// every boot, so a bare ALTER would throw "duplicate column name" the second
// time any real deployment started. Reading the current columns first is what
// keeps a schema addition a line of code rather than a migration framework.
function addColumn(d, table, column, decl) {
  const present = d.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column);
  if (!present) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  return !present;   // true only on the boot that added it, so a backfill can run exactly once
}

function openDb(file) {
  const d = new DatabaseSync(file);
  // Not read/write concurrency: there is exactly one DatabaseSync connection,
  // synchronous, on one thread, so a read can never overlap a write in this
  // process — that benefit cannot occur here. The real ones: under
  // synchronous=FULL below, WAL costs one fsync per commit versus the
  // rollback journal's two, and it lets an external reader — the README's
  // backup.sh, an operator's sqlite3 shell — read without blocking the app
  // (busy_timeout just below already anticipates that visitor). A no-op on
  // :memory:, which is why the tests still pass against one.
  d.exec('PRAGMA journal_mode = WAL');
  // FULL, not NORMAL: in WAL mode NORMAL fsyncs at checkpoints only, so a
  // committed webhook survives a process crash but not a host crash, power
  // loss, or VM hard-reset — and a lost webhook cannot be re-fetched from
  // Meta's push-only API, so that gap makes the 200 OK a lie. FULL fsyncs on
  // every commit instead: one fsync per webhook batch, which is cheap at
  // single-business volume and is what makes the acknowledgement truthful.
  d.exec('PRAGMA synchronous  = FULL');
  d.exec('PRAGMA busy_timeout = 5000');
  d.exec(SCHEMA);
  keyTemplatesByLanguage(d);
  // A run records which template it sent, so a thread read months later is not
  // dependent on that template still existing on Meta's side.
  addColumn(d, 'campaign_runs', 'template_body', 'TEXT');
  addColumn(d, 'campaign_runs', 'template_lang', 'TEXT');
  addColumn(d, 'campaign_runs', 'header_asset',  'INTEGER REFERENCES media_assets(id)');
  // When the operator ended this campaign with Stop or Reset, and why. The one
  // stored fact about a run's ending, and deliberately the only one: status and
  // ended-at stay derived (services/messages.js:statusForRun). It is here
  // because "stopped" now DRIVES something — a stopped run never resumes, never
  // reopens on a webhook, and refuses a second Start — and "nothing is pending"
  // cannot tell a run the operator ended from one that ran out of work.
  // Written by /stop and /reset only, and only on the first close-out.
  // stop_note is free text for the history line: 'Reset', or a note from a
  // one-off repair naming why people were not retried.
  addColumn(d, 'campaign_runs', 'stopped_at',    'INTEGER');
  addColumn(d, 'campaign_runs', 'stop_note',     'TEXT');
  // The {{n}} values the run sends, as JSON, stamped at Start: the loop reads this, never S.config.
  addColumn(d, 'campaign_runs', 'param_values',  'TEXT');
  // Outbound media on an inbox message points at the operator's own upload.
  // Deliberately NOT the `media` table: that one holds what customers sent us,
  // lives in MEDIA_DIR and is swept at 90 days by services/retention.js.
  // Pointing an outbound send at it would put the operator's price list under
  // that sweep and delete it from disk with nothing anywhere to say why.
  addColumn(d, 'messages', 'asset_id', 'INTEGER REFERENCES media_assets(id)');
  // 1 for a test send: it counts toward the cap, but a day of them is not a warm-up sending day.
  addColumn(d, 'messages', 'test', 'INTEGER NOT NULL DEFAULT 0');
  // After addColumn, never in SCHEMA — see idx_run_recipients_retry below. The
  // Storage page and deleteAsset ask "which sent messages use this file", and
  // without it that was a scan of the whole message history per library file.
  // Partial, because only media sends carry an asset: it stays near-empty
  // however many templates go out.
  d.exec('CREATE INDEX IF NOT EXISTS idx_messages_asset ON messages(asset_id) WHERE asset_id IS NOT NULL');
  // Empty in steady state, which is the point: /health — outside the password
  // gate, so a probe anyone can send — and Replay both ask "anything
  // unprocessed?", and without it that read ninety days of raw envelopes, body
  // overflow pages included, to answer zero.
  d.exec('CREATE INDEX IF NOT EXISTS idx_webhook_unprocessed ON webhook_events(id) WHERE processed_at IS NULL');
  // Chosen by no query since idx_messages_cap took over sentSince, and an index
  // nobody picks still costs a write on every outbound message. Removing its
  // CREATE from SCHEMA only stops new databases getting it; this is what takes
  // it off the ones that already have it.
  d.exec('DROP INDEX IF EXISTS idx_messages_out_at');
  // Provenance grew a column: row_count is the UNIQUE contacts a file yielded,
  // and without the duplicate count "971 rows in my sheet, 775 in the app"
  // cannot be answered from the record of the upload itself.
  addColumn(d, 'csv_uploads', 'duplicate_count', 'INTEGER');
  // Inbound media carries a verdict, not just bytes. `risk` is the
  // worst-of-three-signals tier from lib/filerisk; `scan_status` is ClamAV's
  // answer. Two columns because they answer different questions — "what kind
  // of file is this" and "do these exact bytes match a malware signature" —
  // and a row can be entirely ordinary on one and infected on the other.
  addColumn(d, 'media', 'risk',           'TEXT');
  addColumn(d, 'media', 'risk_reason',    'TEXT');
  addColumn(d, 'media', 'sniffed_mime',   'TEXT');
  addColumn(d, 'media', 'scan_status',    'TEXT');
  addColumn(d, 'media', 'scan_signature', 'TEXT');
  addColumn(d, 'media', 'scan_at',        'INTEGER');
  // A file fetched to be LOOKED at, not to be kept. It has been scanned and
  // classified like any other — the flag says nothing about safety, only that
  // no operator has yet said "keep this", so the retention sweep removes it in
  // hours rather than in 90 days.
  //
  // DEFAULT 0 is the safe direction for an ALTER on a live table: every row
  // that already exists was saved deliberately, and reads as kept.
  addColumn(d, 'media', 'provisional',    'INTEGER NOT NULL DEFAULT 0');
  // When a file was deleted here: by hand, or because its window ended. Without it the auto-save would take it for one that never came.
  addColumn(d, 'media', 'deleted_at',     'INTEGER');
  // A failure that was about the MOMENT rather than about the number gets
  // rescheduled instead of dropped: skipped_reason = 'retry' plus the wall-clock
  // time it becomes pending again. Both live on the queue row rather than in the
  // loop, because a timer in memory does not survive the restart the retry is
  // most likely to be waiting through.
  addColumn(d, 'run_recipients', 'attempts',    'INTEGER NOT NULL DEFAULT 0');
  addColumn(d, 'run_recipients', 'retry_after', 'INTEGER');
  // Each error code walks its own ladder, so the row has to remember which code
  // the per-ladder count belongs to. error_code cannot answer that: markSent
  // clears it on every accept, and a webhook failure — 131049's usual route —
  // arrives AFTER that accept, when the row no longer says what failed before.
  // Neither column is ever cleared by a success. `attempts` stays the total.
  addColumn(d, 'run_recipients', 'ladder_code',     'INTEGER');
  addColumn(d, 'run_recipients', 'ladder_attempts', 'INTEGER NOT NULL DEFAULT 0');
  // After addColumn, not in SCHEMA: SCHEMA runs first on every boot, so an index
  // naming retry_after would throw "no such column" on any database created
  // before this change — the exact upgrade this file exists to make painless.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_run_recipients_retry
            ON run_recipients(run_id, retry_after)
            WHERE skipped_reason = 'retry' AND wamid IS NULL`);
  // Backfill: a contact already mid-ladder the moment ladder_code/ladder_attempts
  // shipped has error_code (markRetry and requeueAfterDelivery have always
  // written it) but reads as rung zero of whatever code fails them next —
  // ladderPosition treats a NULL ladder_code as "not on this code's ladder yet"
  // and hands back every rung it already climbed. error_code is the code THIS
  // retry is waiting on, so it seeds ladder_code correctly; attempts is the
  // TOTAL across every code the contact has failed on in this run, which can
  // overstate the rung count for someone who bounced between codes before this
  // upgrade — but that only SHORTENS what is left on the newly-identified
  // ladder, never extends it, which is the safe direction for a count that
  // exists to stop hammering 131049. Guarded on ladder_code IS NULL, so once a
  // row is backfilled it no longer matches and a later boot is a no-op.
  d.exec(`UPDATE run_recipients SET ladder_code = error_code, ladder_attempts = attempts
          WHERE ladder_code IS NULL AND skipped_reason = 'retry' AND error_code IS NOT NULL`);
  // A file an operator deleted while history still pointed at it. The row stays
  // so the template and the sent message can still name what they sent; the
  // bytes are gone. NULL means the file is really here.
  addColumn(d, 'media_assets', 'deleted_at', 'INTEGER');
  // When the Resumable Upload handle in meta_handle was minted. Handles are
  // short-lived; without their age a month-old one was reused for every new
  // template and failed at submit with an error that blamed the template.
  addColumn(d, 'media_assets', 'meta_handle_at', 'INTEGER');
  // Meta's own pricing for each message, written the first time a status carries it.
  addColumn(d, 'messages', 'pricing_type',     'TEXT');
  addColumn(d, 'messages', 'pricing_category', 'TEXT');
  addColumn(d, 'messages', 'billable',         'INTEGER');
  // When it was first delivered (or read): the month Meta counts it in, which a later read must not move.
  if (addColumn(d, 'messages', 'delivered_at', 'INTEGER')) {
    d.exec(`UPDATE messages SET delivered_at = status_at
            WHERE dir = 'out' AND status IN ('delivered', 'read') AND status_at IS NOT NULL`);
  }
  // Covering (dir and type too: SQLite does not count a partial index's WHERE as covered) for buildState's monthly count.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_messages_service ON messages(delivered_at, pricing_type, pricing_category, dir, type)
            WHERE dir = 'out' AND type <> 'template' AND delivered_at IS NOT NULL`);
  // A media forward over the per-sender hourly cap is settled without a send (capped_at), then announced in a note (noted_at).
  addColumn(d, 'forwards', 'capped_at', 'INTEGER');
  addColumn(d, 'forwards', 'noted_at',  'INTEGER');
  // The note's own wamid, so a note Meta accepts and later refuses hands its files back to "not yet announced".
  addColumn(d, 'forward_cap_notes', 'note_wamid', 'TEXT');
  d.exec('CREATE INDEX IF NOT EXISTS idx_forwards_unnoted ON forwards(capped_at) WHERE capped_at IS NOT NULL AND noted_at IS NULL');
  // The @username Meta sends in contacts[].profile: the only handle a person with no visible number has.
  addColumn(d, 'threads', 'username', 'TEXT');
  // Backfill: every contact disabled before the suppressed table existed. An
  // INSERT OR IGNORE over a table that is usually empty, so it is idempotent and
  // free on every later boot. Without it, the first CSV re-upload after this
  // upgrade would re-enable everyone who had ever opted out.
  d.exec(`INSERT OR IGNORE INTO suppressed (phone, reason, at)
          SELECT phone, disabled_reason, coalesce(disabled_at, first_seen)
            FROM contacts WHERE enabled = 0`);
  // Backfill for the threads whose last_at was stamped by an outbound Meta then
  // refused. Those messages are no longer part of the transcript
  // (services/inbox.js:VISIBLE), so a thread sorted by one was sitting in the
  // inbox above conversations that had actually moved. applyStatus keeps this
  // true from now on; this is the same recomputation applied once to the rows
  // that predate it.
  //
  // Scoped to the threads that are actually wrong rather than run over the whole
  // table, so it is free on every boot after the first. Idempotent either way —
  // it derives the value rather than adjusting it.
  d.exec(`UPDATE threads SET last_at = COALESCE(
            (SELECT max(m.at) FROM messages m
              WHERE m.wa_id = threads.wa_id AND NOT (m.dir = 'out' AND m.status IS 'failed')),
            last_inbound_at, 0)
          WHERE last_at <> COALESCE(
            (SELECT max(m.at) FROM messages m
              WHERE m.wa_id = threads.wa_id AND NOT (m.dir = 'out' AND m.status IS 'failed')),
            last_inbound_at, 0)`);
  return d;
}

// WA_DB_PATH exists so test.js can point at ':memory:' before requiring the app.
// It is not a documented deployment knob.
const db = openDb(process.env.WA_DB_PATH || FILES.db);

module.exports = { db, openDb, nodeVersionOk, SCHEMA, addColumn };
