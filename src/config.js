'use strict';
// Every environment-derived value lives here. Nothing in this file imports from
// the rest of the app, which is what lets every other module depend on it.
require('dotenv').config({ quiet: true }); // dotenv 17+ prints a line on every start unless told not to

const path = require('path');

const ROOT = path.join(__dirname, '..');

// Where every file this app WRITES lives. Unset means the app directory, which
// is where every deployment so far keeps them; a container points it at its
// volume so wa.db, the state files and both media stores survive an image
// update instead of being rebuilt away with the layer they were written into.
const DATA_DIR = process.env.WA_DATA_DIR || ROOT;

// Mutable at runtime: /api/config lets an operator override credentials for the
// current session without editing .env and restarting. Overrides do not persist.
const CFG = {
  phoneNumberId:      process.env.PHONE_NUMBER_ID      || '',
  accessToken:        process.env.ACCESS_TOKEN         || '',
  wabaId:             process.env.WABA_ID              || '',
  businessId:         process.env.BUSINESS_ID          || '',
  // No fallback on purpose. A default verify token would be a shared secret
  // published in the repo, and an empty one is refused outright (see
  // routes/webhook.js) rather than matching an empty query parameter.
  webhookVerifyToken: process.env.WEBHOOK_VERIFY_TOKEN || '',
  appSecret:          process.env.APP_SECRET           || '',
  // The Resumable Upload API keys on the APP id — not the WABA id and not the
  // business id, neither of which substitutes. It is the only way to get the
  // h:… handle that template creation requires, so without it media headers
  // are unavailable and the composer says so rather than failing at submit.
  appId:              process.env.APP_ID               || '',
  appPassword:        process.env.APP_PASSWORD         || '',
  apiVersion:         process.env.API_VERSION          || 'v27.0',   // newest Graph version (4 Nov 2026); v24 is the floor for the portfolio messaging limit
  templateName:       process.env.TEMPLATE_NAME        || '',
  templateLanguage:   process.env.TEMPLATE_LANGUAGE    || 'en',
  templateCategory:   process.env.TEMPLATE_CATEGORY    || 'MARKETING',
  frontendUrl:        process.env.FRONTEND_URL         || '',
  port:               parseInt(process.env.PORT)       || 3000,
  // Loopback unless told otherwise. cloudflared or a reverse proxy on the same
  // host is meant to be the only public entrance, and that is also what keeps
  // `trust proxy 1` honest: a caller who can reach the port directly can put
  // anything in X-Forwarded-For, which is what the login limiter keys on.
  // Render routes traffic to 0.0.0.0, so it is detected rather than documented
  // as a trap; the Docker image sets BIND_HOST itself, because loopback inside
  // a container is unreachable through a published port.
  bindHost:           process.env.BIND_HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'),
};

// Every call to Meta carries one of these. Without a signal, fetch waits on
// undici's own ~5-minute timers, so one wedged connection held the single send
// loop — and Stop — for minutes per contact. JSON calls are small and get 30s;
// byte transfers (a 100 MB header upload, an inbound download) get 5 minutes.
// A campaign send gets 60s: cut off early, an accept Meta was still writing becomes an outcome nobody knows.
const TIMEOUTS = { graphMs: 30_000, sendMs: 60_000, transferMs: 300_000 };

// `Number(x) || fallback` cannot express zero (WA_MEDIA_MIN_FREE_BYTES=0 is a real setting); an unparseable value falls back.
// Declared above PRICES because PRICES is its first consumer.
const num = (raw, fallback) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// ── Pricing ────────────────────────────────────────────────────────────────────
// Meta switched to per-message pricing on 1 July 2025: each *delivered* template
// message is billed at a per-category, per-country rate. These defaults are the
// India rates. Meta revises them without notice and this app does not fetch the
// rate card, so they are env-configurable and every figure the UI shows is
// labelled approximate.
const PRICES = {
  currency:    process.env.CURRENCY        || '₹',
  MARKETING:      num(process.env.PRICE_MARKETING, 0.78),
  UTILITY:        num(process.env.PRICE_UTILITY,   0.115),
  AUTHENTICATION: num(process.env.PRICE_AUTH,      0.125),
  // Free-form replies, forwards and reminders past the first 1,000 delivered a month per number.
  SERVICE:        num(process.env.PRICE_SERVICE,   0.115),
};

// The server's public https address, for links sent to a phone; anything that is not a bare https URL is '' (links off).
function parsePublicUrl(raw) {
  try {
    const u = new URL(String(raw ?? '').trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return '';
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return ''; }
}
CFG.publicUrl = parsePublicUrl(process.env.PUBLIC_URL);

// ── Official Meta character limits ─────────────────────────────────────────────
const LIMITS = {
  templateName: 512, templateBody: 1024, templateHeader: 60,
  templateFooter: 60, templateButton: 25, textMessage: 4096, paramValue: 1024,
};

const OPT_OUT_LABEL = 'Stop promotions';

// The campaign loop sends only between 05:00 and 23:00 IST (owner decision,
// 2026-10) — night notifications are what recipients block and report, and that
// feeds the quality rating which gates the messaging tier.
//
// An object, so test.js can switch the real gate on for one test (the loop's
// night pause) while the rest of the suite runs with it off.
//
// The knob exists for the test suite, which drives the real loop and would
// otherwise park until morning for anyone who runs `npm test` after 23:00. It is
// deliberately opt-OUT and not surfaced in the UI: an operator who wants to
// message people at 3am should have to write it down in a file.
const QUIET_HOURS = process.env.WA_QUIET_HOURS !== '0';
const QUIET = { on: QUIET_HOURS };

const FILES = {
  optOuts:  path.join(DATA_DIR, 'opt-outs.json'),
  warmup:   path.join(DATA_DIR, 'warmup.json'),
  msgIndex: path.join(DATA_DIR, 'msg-index.json'),
  inbox:    path.join(DATA_DIR, 'inbox.json'),
  campaign: path.join(DATA_DIR, 'campaign.json'),
  db:       path.join(DATA_DIR, 'wa.db'),
};

const PUBLIC_DIR = path.join(ROOT, 'public');

// Inbound media bytes land here when an operator saves them, or by themselves
// (WA_MEDIA_AUTOSAVE). It is created with the first file.
// WA_MEDIA_DIR is the test escape hatch, exactly like WA_UPLOAD_DIR.
const MEDIA_DIR = process.env.WA_MEDIA_DIR || path.join(DATA_DIR, 'media');

// ── ClamAV ─────────────────────────────────────────────────────────────────────
// Empty means "no scanner", which is a supported deployment: most self-hosters
// will not run clamd — it holds the whole signature database in RAM, about a
// gigabyte — and the app has to work without it. Set it to a unix socket path
// (/var/run/clamav/clamd.ctl) or host:port (127.0.0.1:3310) to turn scanning on.
//
// The distinction that matters: NOT CONFIGURED lets a save through, marked
// "not scanned". CONFIGURED BUT BROKEN refuses the save. An operator who asked
// for a scanner should never silently stop getting one.
const CLAMAV = {
  address:   process.env.CLAMAV_ADDRESS || '',
  timeoutMs: Number(process.env.CLAMAV_TIMEOUT_MS) || 30_000,
};

// Inbound media limits. The byte cap is Meta's own document maximum — a bigger
// response than that is a broken CDN, not a file. The free-space floor is what
// stops a save filling the boot disk out from under SQLite, which handles a
// full filesystem by refusing writes: an unbounded media save would take the
// message store down with it, which is far worse than a refused Save.
// autosave: each file is saved as it arrives (services/autosave.js) instead of when somebody asks. retentionDays is Infinity for "forever": no
// cutoff computed from it ever reaches a file, and scripts/backup.sh takes the files along. A value that does not parse is named at boot.
function parseKeeping(env = process.env) {
  const auto = String(env.WA_MEDIA_AUTOSAVE ?? '').trim(), days = String(env.WA_MEDIA_RETENTION_DAYS ?? '').trim();
  const forever = /^forever$/i.test(days), warnings = [];
  if (auto && !/^(on|off)$/i.test(auto)) warnings.push(`WA_MEDIA_AUTOSAVE=${JSON.stringify(auto)} was ignored — write on or off. Files customers send are fetched only when somebody asks`);
  if (days && !forever && num(days, null) === null) warnings.push(`WA_MEDIA_RETENTION_DAYS=${JSON.stringify(days)} was ignored — write a number of days, or forever. Saved files are deleted after 90 days`);
  return { autosave: /^on$/i.test(auto), retentionDays: forever ? Infinity : num(days, 90), warnings };
}
const KEEPING = parseKeeping();
const MEDIA_LIMITS = {
  maxBytes:      num(process.env.WA_MEDIA_MAX_BYTES,      100 * 1024 * 1024),
  minFreeBytes:  num(process.env.WA_MEDIA_MIN_FREE_BYTES, 2 * 1024 * 1024 * 1024),
  autosave:      KEEPING.autosave,
  retentionDays: KEEPING.retentionDays,
  // How long a previewed-but-not-kept file stays on disk. Long enough that an
  // operator can look at something, get pulled away, and still find it after
  // lunch; short enough that browsing a thread does not quietly build a
  // permanent archive of every file anyone ever sent.
  previewHours:  num(process.env.WA_MEDIA_PREVIEW_HOURS, 24),
};

// Files uploaded for use as a template header. Separate from MEDIA_DIR, which
// holds INBOUND customer media — different provenance, different retention.
// WA_UPLOAD_DIR exists so test.js can point at a temp directory before
// requiring the app, exactly like WA_DB_PATH. It is not a deployment knob —
// WA_DATA_DIR is, and moves this along with everything else the app writes.
const UPLOAD_DIR = process.env.WA_UPLOAD_DIR || path.join(DATA_DIR, 'uploads');

// ── The business's own clock, night and country (one server per business, owner decision 2026-12) ──
// Defaults are India's, so an existing .env changes nothing; a value that does not parse keeps the default and is named at boot.
// ponytail: a fixed UTC offset, so a zone with daylight saving needs TZ_OFFSET changed twice a year; upgrade is an IANA zone and offsetAt(at).
const IST_MS = 5.5 * 3600000;
const offsetText = ms => `${ms < 0 ? '-' : '+'}${String(Math.floor(Math.abs(ms) / 3600000)).padStart(2, '0')}:${String(Math.abs(ms) / 60000 % 60).padStart(2, '0')}`;
function parseLocale(env = process.env) {
  const warnings = [];
  const blank = v => v == null || String(v).trim() === '';
  const refuse = (key, raw, why) => { warnings.push(`${key}=${JSON.stringify(String(raw))} was ignored — ${why}`); };

  let tzOffsetMs = IST_MS;
  if (!blank(env.TZ_OFFSET)) {
    const m = /^([+-])?(\d{1,2})(?::?(\d{2}))?$/.exec(String(env.TZ_OFFSET).trim());
    const ms = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600000 + Number(m[3] || 0) * 60000) : NaN;
    if (m && Number(m[3] || 0) < 60 && ms >= -12 * 3600000 && ms <= 14 * 3600000) tzOffsetMs = ms;
    else refuse('TZ_OFFSET', env.TZ_OFFSET, 'write the offset from UTC, e.g. +05:30 or -03:00; using +05:30');
  }
  let tzLabel = tzOffsetMs === IST_MS ? 'IST' : `UTC${offsetText(tzOffsetMs)}`;
  if (!blank(env.TZ_LABEL)) {
    if (/^[A-Za-z][A-Za-z0-9+:-]{0,11}$/.test(String(env.TZ_LABEL).trim())) tzLabel = String(env.TZ_LABEL).trim();
    else refuse('TZ_LABEL', env.TZ_LABEL, `use a short name such as IST or GST; using ${tzLabel}`);
  }
  let countryCode = '91';
  if (!blank(env.DEFAULT_COUNTRY_CODE)) {
    const raw = String(env.DEFAULT_COUNTRY_CODE).trim().replace(/^\+/, '');
    if (/^none$/i.test(raw)) countryCode = null;
    else if (/^[1-9]\d{0,2}$/.test(raw)) countryCode = raw;
    else refuse('DEFAULT_COUNTRY_CODE', env.DEFAULT_COUNTRY_CODE, 'use 1–3 digits such as 91, or none; using 91');
  }
  const hour = (key, fallback) => {
    if (blank(env[key])) return fallback;
    const h = Number(String(env[key]).trim());
    if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
    refuse(key, env[key], `use a whole hour from 0 to 23; using ${fallback}`);
    return fallback;
  };
  return { tzOffsetMs, tzLabel, countryCode, quietStart: hour('QUIET_START', 23), quietEnd: hour('QUIET_END', 5), warnings };
}
const LOCALE = parseLocale();

module.exports = { CFG, PRICES, LIMITS, parsePublicUrl, OPT_OUT_LABEL, QUIET_HOURS, QUIET, FILES, PUBLIC_DIR, MEDIA_DIR, UPLOAD_DIR, ROOT,
                   DATA_DIR, TIMEOUTS, CLAMAV, MEDIA_LIMITS, KEEPING, parseKeeping, LOCALE, parseLocale };
