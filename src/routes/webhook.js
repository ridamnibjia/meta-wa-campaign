'use strict';
const express = require('express');
const { CFG } = require('../config');
const { log } = require('../state');
const { verifySignature, safeEqual } = require('../lib/signature');
const { recordEnvelope, markEnvelopeProcessed } = require('../services/messages');
const { processEnvelope } = require('../services/ingest');

const { callerKey: keyOf } = require('../lib/net');

const router = express.Router();

// Mounted before requireAuth and before any body parser: Meta cannot sign in, it signs (C3).

// Big batched status webhooks are normal for a bulk sender; a 413 here is a batch lost for good.
const BODY_LIMIT = '5mb';
const SIGNATURE = /^sha256=[0-9a-f]{64}$/i;

// Failed signatures per caller per minute before answering 429 without reading the body.
const STRIKE_LIMIT = 30;
const STRIKE_WINDOW_MS = 60 * 1000;
const strikes = new Map();   // caller key → { n, resetAt }
let lastSweep = 0;

// One IPv4 address or one IPv6 /64 is one caller (lib/net.js).
const callerKey = req => keyOf(req.ip || req.socket?.remoteAddress);

function strike(req, now = Date.now()) {
  if (now - lastSweep > STRIKE_WINDOW_MS) {
    lastSweep = now;
    for (const [k, v] of strikes) if (now > v.resetAt) strikes.delete(k);
  }
  const key = callerKey(req);
  const rec = strikes.get(key);
  if (!rec || now > rec.resetAt) strikes.set(key, { n: 1, resetAt: now + STRIKE_WINDOW_MS });
  else rec.n += 1;
}

function struckOut(req, now = Date.now()) {
  const rec = strikes.get(callerKey(req));
  return !!rec && now <= rec.resetAt && rec.n >= STRIKE_LIMIT;
}

// One log line per reason per minute: a scan must not flood the operator's log.
const lastWarn = new Map();
function warnOnce(key, msg, now = Date.now()) {
  if (now - (lastWarn.get(key) || 0) < STRIKE_WINDOW_MS) return;
  lastWarn.set(key, now);
  log('warn', msg);
}

// Everything decidable from headers is decided before a byte of body is read.
function gate(req, res, next) {
  if (struckOut(req)) return res.sendStatus(429);
  if (!CFG.appSecret) {
    warnOnce('secret', 'webhook POST rejected — APP_SECRET is not set, so no signature can be checked');
    return res.sendStatus(401);
  }
  if (!SIGNATURE.test(req.get('x-hub-signature-256') || '')) {
    strike(req);
    warnOnce('sig', 'webhook POST rejected — bad or missing X-Hub-Signature-256');
    return res.sendStatus(401);
  }
  // Meta signs plain JSON; inflating an unverified gzip body is a 12x amplifier.
  const enc = String(req.get('content-encoding') || 'identity').toLowerCase();
  if (enc !== 'identity') {
    strike(req);
    warnOnce('enc', `webhook POST refused — body arrived ${enc}-encoded; Meta sends plain JSON`);
    return res.sendStatus(415);
  }
  next();
}

const readRaw = express.raw({ type: () => true, limit: BODY_LIMIT, inflate: false });

router.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  // Fails closed with no token set; constant-time so it cannot be guessed by timing.
  if (mode === 'subscribe' && CFG.webhookVerifyToken && safeEqual(token, CFG.webhookVerifyToken)) {
    log('info', 'Webhook verified by Meta');
    // text/plain: the challenge is attacker-reachable and must not render as HTML here.
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }
  if (!CFG.webhookVerifyToken) log('warn', 'webhook verification refused — WEBHOOK_VERIFY_TOKEN is not set');
  res.sendStatus(403);
});

router.post('/webhook', gate, readRaw, (req, res) => {
  // A JSON parser mounted ahead of this route would hand us an object; the HMAC needs the bytes.
  if (!Buffer.isBuffer(req.body)) {
    // No body at all is a caller's fault, not ours: Meta always sends one.
    if (!req.get('content-length') && !req.get('transfer-encoding')) {
      strike(req);
      warnOnce('empty', 'webhook POST refused — it carried no body');
      return res.sendStatus(400);
    }
    warnOnce('parser', 'webhook misconfigured — a body parser ran before the webhook route; nothing stored');
    return res.sendStatus(500);
  }
  const raw = req.body;
  if (!verifySignature(raw, req.get('x-hub-signature-256'), CFG.appSecret)) {
    strike(req);
    warnOnce('sig', 'webhook POST rejected — bad or missing X-Hub-Signature-256');
    return res.sendStatus(401);
  }

  // Verified, so now it is worth parsing; an unparseable body is still Meta's and is kept.
  const text = raw.toString('utf8');
  let body = null;
  try { body = JSON.parse(text); } catch { body = null; }

  // Durability first, acknowledgement second: no 200 for a batch we did not store.
  let eventId;
  try { eventId = recordEnvelope(text); } catch (e) {
    log('error', `webhook NOT stored — refusing to acknowledge so Meta retries: ${e.message}`);
    return res.sendStatus(500);
  }
  res.sendStatus(200);   // ~20s and Meta retries; everything below is after the ACK

  if (body === null) { log('warn', 'webhook body is not valid JSON — stored unprocessed for replay'); return; }
  try {
    processEnvelope(body);
    markEnvelopeProcessed(eventId);
  } catch (e) {
    // processed_at stays NULL, so Diagnostics → Replay can run it again after a fix.
    log('error', `webhook ${eventId} parsed with errors — kept for replay: ${e.message}`);
  }
});

module.exports = router;
module.exports._resetStrikes = () => { strikes.clear(); lastWarn.clear(); };
