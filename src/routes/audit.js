'use strict';
const express = require('express');
const audit = require('../services/audit');
const { log } = require('../state');
const { UNSAFE, revokeOthers } = require('../middleware/auth');

const router = express.Router();

// Records every state-changing request and every export once the response is sent, with its outcome.
function trail(req, res, next) {
  const write = UNSAFE.has(req.method);
  if (!write && !(req.method === 'GET' && audit.recordedRead(req.path))) return next();
  // Most refusals here are 200 + { ok:false, error }, so the outcome is read from the body, not the status.
  const json = res.json.bind(res);
  res.json = body => { res.locals.auditRefusal = body?.ok === false || body?.error ? String(body.error || 'refused') : null; return json(body); };
  res.on('finish', () => {
    try {
      const refused = res.locals.auditRefusal;
      audit.record({
        actor: req.actor, action: audit.describeAction(req.method, req.path), target: req.path,
        status: res.statusCode,
        detail: { ...(write ? { input: req.body } : { query: req.query }), ...(refused ? { refused } : {}) },
      });
    } catch (e) { log('warn', `audit entry not written: ${e.message}`); }
  });
  next();
}

router.get('/audit', (req, res) => res.json({ entries: audit.list({ before: req.query.before, limit: req.query.limit }) }));

// For a lost phone or a shared laptop: every other device is signed out at once.
router.post('/sessions/revoke-others', (req, res) => res.json({ ok: true, signedOut: revokeOthers(req.sessionToken) }));

module.exports = { router, trail };
