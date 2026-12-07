'use strict';
// GET /f/:token — the one public file route: a forwarded file's private link, opened on the mirror's phone, which has no session.
const express = require('express');
const { pipeline } = require('stream');
const fs = require('fs');
const { openLink } = require('../services/links');
const { contentDisposition } = require('../lib/filerisk');
const { log } = require('../state');

const router = express.Router();

// Mutable so a test can lower it; 20 opens per 10 minutes is generous for one person and tiny for a guesser.
const LINK_RATE = { max: 20, windowMs: 10 * 60 * 1000 };
const hits = new Map();
let lastSweep = 0;

// IPv6 callers rotate inside their /64, so the /64 is the caller (same rule as the webhook limiter).
function callerKey(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  if (!ip.includes(':') || ip.startsWith('::ffff:')) return ip;
  return ip.split(':').slice(0, 4).join(':') + '::/64';
}

// Every request counts, hit or miss, and the map is swept at most once a window so a scan cannot make it O(n²).
function limited(req, now = Date.now()) {
  if (now - lastSweep > LINK_RATE.windowMs) {
    lastSweep = now;
    for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
  }
  const key = callerKey(req);
  const rec = hits.get(key);
  if (!rec || now > rec.resetAt) { hits.set(key, { n: 1, resetAt: now + LINK_RATE.windowMs }); return false; }
  rec.n += 1;
  return rec.n > LINK_RATE.max;
}

router.get('/f/:token', (req, res) => {
  // Set before any answer, so a 404 and a 429 carry them too and differ from a hit in nothing but the status.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (limited(req)) return res.status(429).type('text/plain').send('Too many requests. Try again later.');
  const hit = openLink(req.params.token, { count: req.method === 'GET' });
  if (!hit) return res.status(404).type('text/plain').send('This link has expired or does not exist.');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', contentDisposition('attachment', hit.filename));
  pipeline(fs.createReadStream(hit.file), res, err => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('warn', `A download link failed part-way — ${err.message}`);
  });
});

module.exports = router;
module.exports.LINK_RATE = LINK_RATE;
module.exports._resetLimit = () => { hits.clear(); lastSweep = 0; };
