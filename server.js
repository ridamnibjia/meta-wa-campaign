'use strict';
// Entry point: wiring only. Behaviour lives in src/, layered strictly one way:
// routes → services → lib → config. Nothing in lib/ knows about Express and
// nothing in services/ knows about HTTP, which is what lets test.js call the
// real logic with no server and no mocks.
const express    = require('express');
const http       = require('http');
const fs         = require('fs');
const path       = require('path');
const { Server } = require('socket.io');

const { CFG, PUBLIC_DIR, FILES, MEDIA_DIR, UPLOAD_DIR, KEEPING, LOCALE } = require('./src/config');
const { S, setIO, log }   = require('./src/state');
const auth   = require('./src/middleware/auth');
const routes = require('./src/routes');
const { buildState } = require('./src/services/status');
const { resumeIfInterrupted } = require('./src/services/campaign');
const { startRetention } = require('./src/services/retention');
const { migrateJsonToSql } = require('./src/services/migrate');
const { migrateOptOuts }   = require('./src/services/contacts');
const { unprocessedWebhookCount } = require('./src/services/messages');
const { memoryWarning } = require('./src/services/diagnostics');

const app    = express();
const server = http.createServer(app);

// cloudflared terminates TLS and forwards over plain HTTP. Without this, req.ip
// is the tunnel's address for every caller — which would make the login rate
// limiter throttle everyone at once — and secure cookies would never be set.
app.set('trust proxy', 1);

// ── CORS ───────────────────────────────────────────────────────────────────────
// Same-origin by default: express serves the frontend itself. FRONTEND_URL is
// only for the (optional) split deployment where the UI lives on Pages.
// Localhost origins only while developing: in production they let any local process ride the session (C16).
const DEV_ORIGINS = process.env.NODE_ENV === 'development'
  ? ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5500'] : [];
const allowedOrigins = CFG.frontendUrl ? [CFG.frontendUrl, ...DEV_ORIGINS] : null;

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins && origin && allowedOrigins.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// SAMEORIGIN / 'self', not DENY / 'none': the inbox previews PDFs in a
// same-origin <object> (public/views/inbox.jsx), and DENY would blank it. The
// media routes overwrite Content-Security-Policy with their own sandboxed
// policy per response — intended, since a customer's own file needs the
// stricter one — and setHeader there replaces rather than appends, so this
// baseline never lingers alongside it.
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// The webhook reads its own raw bytes and must run before any JSON parser (C3).
app.use(require('./src/routes/webhook'));
// Forwarded-file links are opened on a phone with no session, so they too sit before requireAuth; the token is the credential.
app.use(require('./src/routes/download'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
// Express 5 leaves req.body undefined when no parser ran; every route reads it as an object, as Express 4 gave it.
app.use((req, res, next) => { req.body ??= {}; next(); });

// The frontend is public: it is a login screen until the API says otherwise.
if (fs.existsSync(PUBLIC_DIR)) app.use(express.static(PUBLIC_DIR));
// The business's clock and country for the browser, loaded before ui.jsx; display settings only, never a credential.
app.get('/locale.js', (req, res) => {
  const { tzOffsetMs, tzLabel, countryCode, quietStart, quietEnd } = LOCALE;
  res.type('application/javascript').set('Cache-Control', 'no-cache')
    .send(`window.WA_LOCALE = ${JSON.stringify({ tzOffsetMs, tzLabel, countryCode, quietStart, quietEnd })};\n`);
});

// Exempt from the password so the Docker healthcheck keeps working. It reveals
// nothing an unauthenticated caller could use.
//
// unprocessedWebhooks: unprocessed rows are the replay queue — Diagnostics →
// Replay (services/ingest.js) drains it; this count is the signal to press it.
// Without it the only trace of a parse failure is a log line in the 500-entry
// ring buffer that /api/start wipes (F5).
app.get('/health', (req, res) => res.json({
  status: 'ok', phase: S.phase, uptime: Math.round(process.uptime()),
  unprocessedWebhooks: unprocessedWebhookCount(),
}));

require('./integrations').mount(app);   // add-ons: each is called with a key of its own, so they too sit outside the gate
auth.mount(app);      // /api/login, /api/logout, /api/session — outside the gate
routes.mount(app);    // everything under /api, behind requireAuth

// Anything under /api that no router claimed is a 404 in JSON, not the SPA
// shell. Without this the catch-all below answers a mistyped endpoint with a
// 200 and an HTML login page, which a client cannot tell apart from success.
app.use('/api', (req, res) => res.status(404).json({
  error: `No such endpoint: ${req.method} ${req.originalUrl}`,
}));

// Catch-all: serve the SPA shell for any non-API path.
// root confines send's dot-file rule to 'index.html': Express 5 refuses a whole path through a dot-folder (~/.apps, a worktree).
const spaShell = dir => (req, res) => {
  if (fs.existsSync(path.join(dir, 'index.html'))) return res.sendFile('index.html', { root: dir });
  res.json({ message: 'WA Campaign API — no frontend bundled' });
};
// '/{*splat}' is Express 5's spelling of '*', and also matches '/' itself.
app.get('/{*splat}', spaShell(PUBLIC_DIR));

// Last stop for any error: a status and a sentence, never a stack trace with host paths (C7).
function lastStop(err, req, res, _next) {
  const given = Number(err?.status || err?.statusCode);
  // Express 5's res.status throws on a code outside 100–999, so anything but a real error code answers 500.
  const status = given >= 400 && given <= 599 ? given : 500;
  if (status >= 500) log('error', `${req.method} ${req.path} failed: ${err?.message || err}`);
  if (res.headersSent) return;
  if (req.path === '/webhook') return res.sendStatus(status);
  res.status(status).json({ error: status === 413 ? 'Request body too large' : status >= 500 ? 'Internal error' : (err?.expose && err.message) || 'Bad request' });
}
app.use(lastStop);

// ── Socket ─────────────────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: allowedOrigins || false, methods: ['GET', 'POST'], credentials: true },
  // cors.origin above only governs the polling transport's XHR path — a
  // WebSocket upgrade, and a bare polling GET like a non-browser client would
  // send, never carry CORS headers at all, so a foreign page could otherwise
  // reach this handshake purely by not going through XHR. allowRequest runs
  // for every transport before a Socket is created, and reuses the exact
  // origin check requireAuth already makes for a state-changing POST. The
  // shim gives it an Express-shaped req: the handshake object socket.io hands
  // this callback is Node's plain IncomingMessage, which has no req.get().
  allowRequest: (req, cb) => cb(null, auth.originAllowed({ get: h => req.headers[h.toLowerCase()] })),
});
// Same session check as the REST API. Without this the password would be
// decorative — anyone could stream state, logs and customer messages.
io.use(auth.socketAuth);
io.on('connection', socket => {
  socket.emit('state', buildState());
  socket.emit('logs',  S.logs);
});
setIO(io);

// ── Boot ───────────────────────────────────────────────────────────────────────
if (!CFG.accessToken)   console.warn('[WARN] ACCESS_TOKEN not set in .env');
if (!CFG.phoneNumberId) console.warn('[WARN] PHONE_NUMBER_ID not set in .env');
if (!CFG.appSecret)     console.warn('[WARN] APP_SECRET not set — /webhook will REJECT every POST from Meta');
if (!CFG.appPassword)   console.warn('[WARN] APP_PASSWORD not set — the API is LOCKED until you set one in .env');
if (process.env.PUBLIC_URL && !CFG.publicUrl) console.warn('[WARN] PUBLIC_URL must be a plain https:// address — forwarded zip files will arrive as notes, not download links, until it is');
for (const w of [...LOCALE.warnings, ...KEEPING.warnings]) console.warn(`[WARN] ${w}`);
{
  const v = require('./src/services/graph').apiVersionWarning();
  if (v) console.warn(`[WARN] ${v}`);
}
{
  const weak = auth.passwordWeakness();
  if (weak) console.warn(`[WARN] ${weak}`);
}
if (!/^(127\.|::1$|localhost$)/.test(String(CFG.bindHost))) {
  console.warn(`[WARN] Listening on ${CFG.bindHost}: X-Forwarded-For is trusted, so expose this port only through your proxy or tunnel`);
}
{
  const pending = unprocessedWebhookCount();
  if (pending > 0) console.warn(`[WARN] ${pending} webhook event(s) recorded but never processed — check the logs around when they arrived`);
}
// Said at boot as well as on the Diagnostics page: the symptom it predicts is an
// OOM kill days later, and nobody opens Diagnostics before the thing breaks.
{
  const m = memoryWarning();
  if (m) console.warn(`[WARN] ${m}`);
}

// Only listen when run directly, so test.js can require the pure helpers. This
// also guards migrateJsonToSql(): it defaults to the real FILES paths, and
// test.js requires this module without overriding them — calling it
// unconditionally at require-time would rename the repo's own inbox.json and
// msg-index.json the moment `npm test` loaded this file.
if (require.main === module) {
  // Customer data is this user's alone: tighten what exists, and new files are created 0600 / dirs 0700 (C15).
  process.umask(0o077);
  for (const f of [FILES.db, `${FILES.db}-wal`, `${FILES.db}-shm`, FILES.campaign, FILES.warmup]) {
    try { if (fs.existsSync(f)) fs.chmodSync(f, 0o600); } catch (e) { console.warn(`[WARN] could not tighten ${f}: ${e.message}`); }
  }
  for (const d of [MEDIA_DIR, UPLOAD_DIR]) {
    try { if (fs.existsSync(d)) fs.chmodSync(d, 0o700); } catch (e) { console.warn(`[WARN] could not tighten ${d}: ${e.message}`); }
  }
  // A stray rejection is logged, not fatal: the queue and webhooks are on disk, but a dead process sends nothing.
  process.on('unhandledRejection', e => log('error', `unhandled rejection (kept running): ${e?.stack || e}`));
  migrateJsonToSql(undefined, undefined, { templateName: S.config.templateName || null });
  // Losing the opt-out list would be a compliance failure, not a cosmetic one:
  // Meta drops the number's quality rating for messaging people who asked you
  // to stop. It folds into contacts.enabled = 0 with reason 'opt_out'.
  migrateOptOuts();
  // The ladder counts sending days, and warmup.json is the smallest, most
  // losable file in the deployment. The message rows know the same fact, so a
  // number that has been sending for months is never put back on rung one
  // because that file went missing in a move or a restore.
  require('./src/services/warmup').reconcileWarmupDays();
  resumeIfInterrupted();
  // After resumeIfInterrupted loads S.config (the mirror number) and before its grace timer lets a send through.
  try { require('./src/services/repair').repairMiskeyedIdentities({ forwardTo: S.config.forwardTo }); }
  catch (e) {
    log('error', `Identity repair failed and changed nothing — it runs again at the next start: ${e.message}`);
    // Fail closed: an opt-out still filed under the old guessed number is not honoured yet, so nothing resumes by itself.
    if (S.phase === 'paused' && /^Server restarted — resuming/.test(S.pauseReason || '')) {
      require('./src/state').flags.pauseFlag = true;
      S.pauseReason = 'Campaign paused — the one-time repair of mis-filed numbers failed at start, so some opt-outs may not be honoured yet. Restart the server; if the log shows it failing again, fix that before pressing Resume.';
      log('error', S.pauseReason);
    }
  }
  // Before the resume grace timer lets a send through, like the identity repair above.
  try { require('./src/services/repair').closeUsRetries(); }
  catch (e) { log('error', `Closing US retries failed and changed nothing — it runs again at the next start: ${e.message}`); }
  try { require('./src/services/repair').redescribeInbound(); }
  catch (e) { log('error', `Rebuilding inbound message text failed and changed nothing — it runs again at the next start: ${e.message}`); }
  require('./src/services/autosave').start();
  startRetention();
  // Forwarding to the mirror number: a minute timer for the pre-close
  // reminder and for retrying a drain a fault stopped, plus one pass now so a
  // backlog held across the restart goes out if the window is still open.
  require('./src/services/forward').startForwarding();
  require('./src/services/templates').startTemplateWatch();
  // Loopback (CFG.bindHost) unless BIND_HOST says otherwise: a caller who can
  // connect to the port directly — rather than through cloudflared — can put
  // anything in X-Forwarded-For, which `trust proxy 1` above would then trust,
  // and that header is exactly what the login rate limiter keys callers on.
  server.listen(CFG.port, CFG.bindHost, () => {
    console.log(`\n[WA-CAMPAIGN] Listening on ${CFG.bindHost}:${CFG.port}`);
    console.log(`[WA-CAMPAIGN] Phone Number ID : ${CFG.phoneNumberId || 'NOT SET'}`);
    console.log(`[WA-CAMPAIGN] Access Token    : ${CFG.accessToken ? 'SET' : 'NOT SET'}`);
    console.log(`[WA-CAMPAIGN] Password gate   : ${CFG.appPassword ? 'ON' : 'OFF — API LOCKED until APP_PASSWORD is set'}`);
    console.log(`[WA-CAMPAIGN] Webhook path    : /webhook (signature check ${CFG.appSecret ? 'ON' : 'OFF — POSTs will 401'})\n`);
  });
}

// Re-exported for test.js. The tests import from here rather than from a dozen
// module paths, so moving a function between modules does not break them.
module.exports = {
  ...require('./src/lib/phone'),
  ...require('./src/lib/errors'),
  ...require('./src/lib/signature'),
  ...require('./src/lib/pricing'),
  ...require('./src/lib/schedule'),
  ...require('./src/services/templates'),
  ...require('./src/services/warmup'),
  ...require('./src/services/messages'),
  ...require('./src/services/campaign'),
  ...require('./src/services/graph'),
  ...require('./src/services/media'),
  ...require('./src/lib/filerisk'),
  ...require('./src/lib/clamav'),
  ...require('./src/services/retention'),
  ...require('./src/services/storage'),
  // Namespaced: its status/kick/enqueue would shadow nothing today, but
  // spreading a module of short verbs into this object is how they would.
  forward: require('./src/services/forward'),
  isWindowOpen:   require('./src/services/inbox').isWindowOpen,
  recordInbound:  require('./src/services/inbox').recordInbound,
  inboxSummary:   require('./src/services/inbox').summary,
  inboxSearch:    require('./src/services/inbox').search,
  INBOX_PAGE_SIZE: require('./src/services/inbox').PAGE_SIZE,
  describeInbound: require('./src/services/inbox').describe,
  markRead:    require('./src/services/inbox').markRead,
  markUnread:  require('./src/services/inbox').markUnread,
  unreadCount: require('./src/services/inbox').unreadCount,
  inboxThread: require('./src/services/inbox').thread,
  sendReply:   require('./src/services/inbox').sendReply,
  sendMedia:   require('./src/services/inbox').sendMedia,
  CAPTION_LIMIT: require('./src/services/inbox').CAPTION_LIMIT,
  checkPassword:  auth.checkPassword,
  createSession:  auth.createSession,
  validSession:   auth.validSession,
  destroySession: auth.destroySession,
  buildState,
  todayKey: require('./src/state').todayKey,
  S,
  // The loop's control flags, so a test can assert what a Stop does and does not
  // touch. `running` is owned by the loop; a route only ever sets a *Flag.
  flags: require('./src/state').flags,
  memoryWarning,
  W: require('./src/services/warmup').W,
  // Namespaced rather than spread: `list`, `counts`, `enable` and `disable` are
  // too generic to sit at the top of a module that already re-exports thirteen
  // others.
  contacts: require('./src/services/contacts'),
  LIMITS: require('./src/config').LIMITS,
  PRICES: require('./src/config').PRICES,
  OPT_OUT_LABEL: require('./src/config').OPT_OUT_LABEL,
  nodeVersionOk: require('./src/lib/db').nodeVersionOk,
  openDb:        require('./src/lib/db').openDb,
  SCHEMA:        require('./src/lib/db').SCHEMA,
  db:            require('./src/lib/db').db,
  migrateJsonToSql,
  app, server, io, lastStop, spaShell,
};
