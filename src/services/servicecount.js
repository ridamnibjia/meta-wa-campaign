'use strict';
// Service messages — replies, inbox files, forwards, reminders — counted the way Meta bills them: derived from rows, never stored.
const { PRICES } = require('../config');
const { db } = require('../lib/db');
const { log } = require('../state');
const { istMonth, istDateTime } = require('../lib/schedule');
const { estimateCost } = require('../lib/pricing');

// Meta: the first 1,000 DELIVERED per business number per IST month are free; the owner wants a note at 800 and at 1,000.
const FREE_PER_MONTH = 1000;
const WARN_AT = 800;
const NOTICES = [WARN_AT, FREE_PER_MONTH];

// Must imply idx_messages_service's WHERE word for word, or SQLite stops choosing it.
const SCOPE = "dir = 'out' AND type <> 'template' AND delivered_at IS NOT NULL AND delivered_at >= ? AND delivered_at < ?";
const SERVICE_MONTH_SQL = `SELECT count(*) AS delivered,
    coalesce(sum(CASE WHEN pricing_type = 'regular' AND pricing_category = 'service' THEN 1 ELSE 0 END), 0) AS paid,
    coalesce(sum(CASE WHEN pricing_type LIKE 'free%' THEN 1 ELSE 0 END), 0) AS free
  FROM messages WHERE ${SCOPE}`;
const monthQ = db.prepare(SERVICE_MONTH_SQL);
const nthQ   = db.prepare(`SELECT delivered_at AS at FROM messages WHERE ${SCOPE} ORDER BY delivered_at LIMIT 1 OFFSET ?`);
const claimQ = db.prepare('INSERT OR IGNORE INTO service_notices (month, threshold, noted_at) VALUES (?, ?, ?)');

// When the month's Nth delivery landed, or null: the crossing moment is itself a row, not a stored fact.
const nthAt = (m, n, delivered) => (delivered >= n ? nthQ.get(m.start, m.end, n - 1)?.at ?? null : null);

function figures(m) {
  const { delivered, paid, free } = monthQ.get(m.start, m.end);
  return {
    key: m.key, label: m.label, start: m.start, end: m.end,
    delivered, paid, free, unpriced: delivered - paid - free,
    freeTier: FREE_PER_MONTH, warnAt: WARN_AT, freeLeft: Math.max(0, FREE_PER_MONTH - delivered),
    // The higher of Meta's own "paid" marks and our count past 1,000: too high is the cheaper mistake.
    estimate: estimateCost(Math.max(paid, delivered - FREE_PER_MONTH), PRICES.SERVICE),
    rate: PRICES.SERVICE, currency: PRICES.currency,
    crossed: { warnAt: nthAt(m, WARN_AT, delivered), freeUsedAt: nthAt(m, FREE_PER_MONTH, delivered) },
  };
}

const serviceMonth = (now = Date.now()) => figures(istMonth(now));

// Newest first, empty months included: "a record for every month" is these rows, re-derived on every read.
function serviceHistory(now = Date.now(), months = 12) {
  return Array.from({ length: months }, (_, i) => figures(istMonth(now, -i)));
}

// Claimed before logging, so a replayed status or a reboot never says it twice; returns the thresholds newly noted.
function noteServiceThresholds(at = Date.now()) {
  const f = serviceMonth(at);
  const noted = [];
  for (const t of NOTICES) {
    if (f.delivered < t || !claimQ.run(f.key, t, Date.now()).changes) continue;
    noted.push(t);
    const cost = `${f.currency}${f.rate}`;
    log('warn', t < FREE_PER_MONTH
      ? `Service messages: ${t} of the ${FREE_PER_MONTH.toLocaleString('en-IN')} free for ${f.label} have now been delivered (replies, inbox files, forwards, reminders). `
        + `Past ${FREE_PER_MONTH.toLocaleString('en-IN')}, Meta charges about ${cost} each, and stops delivering them if no payment method is on file. Nothing is held back.`
      : `Service messages: the ${FREE_PER_MONTH.toLocaleString('en-IN')} free for ${f.label} were used up ${istDateTime(f.crossed.freeUsedAt)} — `
        + `each further reply, forward or reminder costs about ${cost}, and Meta stops delivering them if no payment method is on file. Nothing is held back.`);
  }
  return noted;
}

module.exports = { serviceMonth, serviceHistory, noteServiceThresholds, SERVICE_MONTH_SQL, FREE_PER_MONTH, WARN_AT };
