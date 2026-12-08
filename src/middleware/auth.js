'use strict';
const crypto = require('crypto');
const { CFG } = require('../config');
const { log }  = require('../state');
const audit = require('../services/audit');
const devices = require('../services/devices');
const { callerKey } = require('../lib/net');

// Fails closed: this URL is public and holds a token that spends money, so no password means locked, never open.

const SESSION_COOKIE  = 'wa_session';
const DEVICE_COOKIE   = 'wa_device';
const SESSION_TTL_MS  = 7 * 24 * 60 * 60 * 1000;    // absolute lifetime
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;        // a forgotten tab signs itself out (C10)

// In memory on purpose: a restart logging everyone out beats a credential-equivalent file beside the data.
const sessions = new Map();   // token → { expiresAt, lastSeen, label, ip, device, createdAt }

// Brute-force ceilings: per caller, and a global slowdown so many callers cannot share one budget (C2).
const MAX_ATTEMPTS      = 10;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED       = 10000;
// Mutable so a test can shrink it: past `after` failures in a window, unknown browsers get one check per `delayMs`, `maxQueue` waiting.
const LOGIN_SLOW = { after: 50, delayMs: 2000, maxQueue: 20 };
const attempts = new Map();   // caller key → { count, resetAt }
let globalFails = { count: 0, resetAt: 0 };

const isConfigured = () => !!CFG.appPassword;

// Digests, not raw strings: equal-length buffers for timingSafeEqual, and no length or prefix leak.
function checkPassword(input) {
  if (!isConfigured()) return false;
  const a = crypto.createHash('sha256').update(String(input ?? '')).digest();
  const b = crypto.createHash('sha256').update(CFG.appPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

// A sentence when APP_PASSWORD is weak enough to be guessed; null when it is fine.
function passwordWeakness(pw = CFG.appPassword) {
  if (!pw) return null;
  if (pw.length < 12) return `APP_PASSWORD is ${pw.length} characters — use at least 12 (a passphrase of four random words is ideal)`;
  if (/^(.)\1+$/.test(pw) || /^(password|admin|changeme|whatsapp|letmein)/i.test(pw)) return 'APP_PASSWORD is a commonly guessed password — choose a random passphrase';
  return null;
}

// Swept at most once a minute: sweeping per new caller made a many-address scan O(n²).
const SWEEP_EVERY_MS = 60 * 1000;
const lastSweep = new Map();
function sweep(map, expired, now, force = false) {
  if (!force && now - (lastSweep.get(map) || 0) < SWEEP_EVERY_MS) return;
  lastSweep.set(map, now);
  for (const [k, v] of map) if (expired(v, now)) map.delete(k);
}


// False while under the limit; otherwise how many tries past it, so the first block alone is recorded.
function rateLimited(ip, now = Date.now()) {
  const key = callerKey(ip);
  const rec = attempts.get(key);
  if (!rec || now > rec.resetAt) {
    sweep(attempts, (r, t) => t > r.resetAt, now);
    if (attempts.size >= MAX_TRACKED) {
      sweep(attempts, (r, t) => t > r.resetAt, now, true);
      // Still full: drop the oldest, so the map is bounded however many addresses probe it.
      for (const k of attempts.keys()) { if (attempts.size < MAX_TRACKED) break; attempts.delete(k); }
    }
    attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    return false;
  }
  rec.count += 1;
  return rec.count > MAX_ATTEMPTS ? rec.count - MAX_ATTEMPTS : false;
}
const clearAttempts = ip => attempts.delete(callerKey(ip));

// Returns the failures in this window, so the log and the audit trail can stop itemising at the limit.
function noteGlobalFailure(now = Date.now()) {
  if (now > globalFails.resetAt) globalFails = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS };
  globalFails.count += 1;
  return globalFails.count;
}
const globallySlow = (now = Date.now()) => now <= globalFails.resetAt && globalFails.count >= LOGIN_SLOW.after;

// One check per delayMs for every browser this server does not know, so many addresses together still cannot outrun it.
let slowLine = Promise.resolve();
let slowWaiting = 0;
async function waitSlowTurn() {
  if (slowWaiting >= LOGIN_SLOW.maxQueue) return false;
  slowWaiting += 1;
  const turn = slowLine.then(() => sleep(LOGIN_SLOW.delayMs));
  slowLine = turn;
  try { await turn; } finally { slowWaiting -= 1; }
  return true;
}

// A short, stable name for a session that reveals nothing of the token.
const labelOf = token => 'S-' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 6);

// "Chrome on Android" is enough to recognise your own device; the raw user agent is not kept.
function deviceOf(ua = '') {
  const s = String(ua);
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : /curl|node|undici/i.test(s) ? 'script' : 'browser';
  const os = /Android/.test(s) ? 'Android' : /iPhone|iPad|iOS/.test(s) ? 'iOS' : /Windows/.test(s) ? 'Windows'
    : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

function createSession(meta = {}) {
  const now = Date.now();
  sweep(sessions, (v, t) => t > v.expiresAt || t - v.lastSeen > SESSION_IDLE_MS, now);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expiresAt: now + SESSION_TTL_MS, lastSeen: now, createdAt: now,
                        label: labelOf(token), ip: meta.ip ?? null, device: meta.device ?? null });
  return token;
}

// Valid means inside both the absolute lifetime and the idle limit; a valid use extends only the idle clock.
function getSession(token, now = Date.now()) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (now > s.expiresAt || now - s.lastSeen > SESSION_IDLE_MS) { destroySession(token); return null; }
  s.lastSeen = now;
  return s;
}
const validSession = token => !!getSession(token);

// The same validity test without counting as use: an open socket is not someone at the keyboard.
function sessionAlive(token, now = Date.now()) {
  const s = token ? sessions.get(token) : null;
  return !!s && now <= s.expiresAt && now - s.lastSeen <= SESSION_IDLE_MS;
}

// Live sockets per session, so signing out also cuts the stream of customer messages (C10).
const socketsBySession = new Map();   // token → Set<socket>
function destroySession(token) {
  const had = sessions.delete(token);
  for (const sock of socketsBySession.get(token) || []) { try { sock.disconnect(true); } catch { /* already gone */ } }
  socketsBySession.delete(token);
  return had;
}

function revokeOthers(keepToken) {
  let n = 0;
  for (const token of [...sessions.keys()]) if (token !== keepToken && destroySession(token)) n++;
  return n;
}

// A session that expired while its socket stayed open is closed within a minute.
setInterval(() => {
  for (const token of [...socketsBySession.keys()]) if (!sessionAlive(token)) destroySession(token);
}, 60 * 1000).unref();

// Never throws: a malformed cookie on the unauthenticated socket handshake crashed the process (C1).
const MAX_COOKIE_HEADER = 8192;
function readCookie(req, name) {
  const raw = req?.headers?.cookie;
  if (typeof raw !== 'string' || !raw || raw.length > MAX_COOKIE_HEADER) return null;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try { return decodeURIComponent(v); } catch { return null; }
  }
  return null;
}

// cloudflared terminates TLS, so x-forwarded-proto is the honest signal; sameSite strict is the CSRF defence.
function cookieOptions(req, maxAge = SESSION_TTL_MS, path = '/') {
  const https = req.secure || req.get('x-forwarded-proto') === 'https';
  return { httpOnly: true, sameSite: 'strict', secure: https, maxAge, path };
}

// Backstop to sameSite: a state-changing request that names a foreign origin is refused.
function originAllowed(req) {
  const origin = req.get('origin');
  if (!origin) return true;
  const host = req.get('host');
  try {
    const u = new URL(origin);
    if (u.host === host) return true;
  } catch { return false; }
  return CFG.frontendUrl ? origin === CFG.frontendUrl : false;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ipOf = req => req.ip || req.socket?.remoteAddress || 'unknown';
const actorOf = (s, req) => ({ label: s?.label ?? null, ip: ipOf(req), device: s?.device ?? deviceOf(req.get?.('user-agent')) });

function requireAuth(req, res, next) {
  if (!isConfigured()) {
    return res.status(503).json({
      error: 'APP_PASSWORD is not set on the server. Set it in .env and restart — the dashboard stays locked until then.',
      setupRequired: true,
    });
  }
  if (UNSAFE.has(req.method) && !originAllowed(req)) {
    return res.status(403).json({ error: 'Cross-origin request refused' });
  }
  const token = readCookie(req, SESSION_COOKIE);
  // A request the page made by itself (a poll, a socket-driven reload) is checked but not counted as someone using it.
  const s = req.headers['x-background'] === '1' ? (sessionAlive(token) ? sessions.get(token) : null) : getSession(token);
  if (!s) return res.status(401).json({ error: 'Not signed in', authRequired: true });
  req.sessionToken = token;
  req.actor = actorOf(s, req);
  next();
}

// The handshake carries the same cookie; without this the password would be decorative.
function socketAuth(socket, next) {
  try {
    if (!isConfigured()) return next(new Error('APP_PASSWORD not configured'));
    const token = readCookie({ headers: socket?.handshake?.headers }, SESSION_COOKIE);
    if (!sessionAlive(token)) return next(new Error('Not signed in'));
    if (!socketsBySession.has(token)) socketsBySession.set(token, new Set());
    socketsBySession.get(token).add(socket);
    socket.on?.('disconnect', () => socketsBySession.get(token)?.delete(socket));
  } catch {
    // Pre-auth input must never reach the process: refuse, never throw.
    return next(new Error('Not signed in'));
  }
  next();
}

const safeRecord = entry => { try { audit.record(entry); } catch (e) { log('warn', `audit entry not written: ${e.message}`); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Wrong passwords one session may give for a protected setting before it is signed out: a stolen session should not get to keep guessing.
const CONFIRM_WRONG_MAX = 5;
// The password again before a change that swaps credentials or redirects messages (C9); guesses share the sign-in limit per caller.
function confirmPassword(req, what) {
  const supplied = req.body?.password;
  if (supplied == null || supplied === '') {
    return { ok: false, status: 403, needsPassword: true, error: `Enter the dashboard password to change ${what}.` };
  }
  const ip = ipOf(req);
  if (rateLimited(ip)) return { ok: false, status: 429, needsPassword: true, error: 'Too many password attempts. Wait 15 minutes and try again — nothing was changed.' };
  const s = sessions.get(req.sessionToken);
  const actor = actorOf(s, req);
  if (checkPassword(supplied)) {
    clearAttempts(ip);
    if (s) s.wrongConfirms = 0;
    return { ok: true };
  }
  const wrong = s ? (s.wrongConfirms = (s.wrongConfirms || 0) + 1) : CONFIRM_WRONG_MAX;
  safeRecord({ actor, action: `Wrong password to change ${what}`, status: 403 });
  if (wrong >= CONFIRM_WRONG_MAX) {
    log('warn', `signed a session out from ${ip} after ${CONFIRM_WRONG_MAX} wrong passwords for a protected setting`);
    safeRecord({ actor, action: 'Signed out after repeated wrong passwords', status: 401 });
    destroySession(req.sessionToken);
    return { ok: false, status: 401, authRequired: true, error: 'Wrong password too many times — this browser has been signed out.' };
  }
  log('warn', `wrong password from ${ip} for a protected setting — nothing was changed`);
  return { ok: false, status: 403, needsPassword: true, error: 'Wrong password — nothing was changed.' };
}

function mount(app) {
  app.post('/api/login', async (req, res) => {
    if (!isConfigured()) {
      return res.status(503).json({ ok: false, error: 'APP_PASSWORD is not set on the server.', setupRequired: true });
    }
    const ip = ipOf(req);
    const who = actorOf(null, req);
    const over = rateLimited(ip);
    if (over) {
      // One row and one line when a caller is first blocked; each later try would be a disk write anyone can buy.
      if (over === 1) {
        log('warn', `login blocked — too many attempts from ${ip}`);
        safeRecord({ actor: who, action: 'Login blocked (too many attempts)', status: 429 });
      }
      return res.status(429).json({ ok: false, error: 'Too many attempts. Wait 15 minutes and try again.' });
    }
    // Past the server-wide limit every answer waits BEFORE the check, so its timing never names a correct guess.
    // A browser that signed in before waits alone; every other one queues for a capped lane, refused unchecked when it is full.
    if (globallySlow()) {
      if (devices.knownDevice(readCookie(req, DEVICE_COOKIE))) await sleep(LOGIN_SLOW.delayMs);
      else if (!(await waitSlowTurn())) {
        return res.status(429).json({ ok: false, error: 'Too many sign-in attempts on this server right now. Wait a few minutes and try again — a browser that has signed in here before is not held up.' });
      }
    }
    if (!checkPassword(req.body?.password)) {
      const n = noteGlobalFailure();
      if (n <= LOGIN_SLOW.after) {
        log('warn', `failed login from ${ip}`);
        safeRecord({ actor: who, action: 'Failed login', status: 401 });
      } else if (n === LOGIN_SLOW.after + 1) {
        log('warn', `more than ${LOGIN_SLOW.after} failed logins in 15 minutes from many addresses — sign-in is slowed for everyone, and further failures are not listed one by one`);
        safeRecord({ actor: who, action: `Failed logins past ${LOGIN_SLOW.after} in 15 minutes — sign-in slowed, the rest not listed`, status: 401 });
      }
      return res.status(401).json({ ok: false, error: 'Wrong password' });
    }
    clearAttempts(ip);
    const token = createSession({ ip, device: who.device });
    res.cookie(SESSION_COOKIE, token, cookieOptions(req));
    try { res.cookie(DEVICE_COOKIE, devices.rememberDevice(readCookie(req, DEVICE_COOKIE)), cookieOptions(req, devices.DEVICE_TTL_MS, '/api/login')); }
    catch (e) { log('warn', `could not remember this browser for sign-in — ${e.message}`); }
    log('info', `signed in from ${ip}`);
    safeRecord({ actor: actorOf(sessions.get(token), req), action: 'Signed in', status: 200 });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    const s = sessions.get(token);
    if (s) safeRecord({ actor: actorOf(s, req), action: 'Signed out', status: 200 });
    destroySession(token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  // Reveals only whether a password exists and who this caller is — never anything about the password.
  app.get('/api/session', (req, res) => {
    const s = isConfigured() ? getSession(readCookie(req, SESSION_COOKIE)) : null;
    res.json({ authenticated: !!s, setupRequired: !isConfigured(), label: s?.label ?? null, device: s?.device ?? null });
  });
}

module.exports = {
  mount, requireAuth, socketAuth, checkPassword, confirmPassword, CONFIRM_WRONG_MAX, isConfigured, passwordWeakness,
  createSession, validSession, getSession, destroySession, revokeOthers, readCookie, SESSION_COOKIE,
  deviceOf, callerKey, UNSAFE, SESSION_IDLE_MS,
  // socket.io's allowRequest reuses this: CORS never applies to a WebSocket upgrade.
  originAllowed,
  _reset: () => { attempts.clear(); globalFails = { count: 0, resetAt: 0 }; slowLine = Promise.resolve(); slowWaiting = 0; },
  _sessions: sessions, sessionAlive, LOGIN_SLOW,
};
