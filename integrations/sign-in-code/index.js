'use strict';
// The two requests of this add-on (README.md), both opened by its key.
const crypto = require('node:crypto');
const express = require('express');
const { normalizePhone } = require('../../src/lib/phone');
const { fetchAccountInfo } = require('../../src/services/graph');
const { send, tooMany } = require('./send');
const { look } = require('./submit');

const CODE = /^\d{4,8}$/;   // digits only: nobody who gets hold of the key can write to people through this template

function mount(app, key) {
  const wanted = Buffer.from(`Bearer ${key}`);
  const api = express.Router();
  api.use((req, res, next) => {
    const given = Buffer.from(req.get('authorization') || '');
    if (given.length === wanted.length && crypto.timingSafeEqual(given, wanted)) return next();
    res.status(401).json({ error: 'Wrong or missing key.' });
  });

  api.post('/send', async (req, res) => {
    const to = typeof req.body.to === 'string' && req.body.to.length <= 30 ? normalizePhone(req.body.to) : null;
    if (!to) return res.status(400).json({ error: 'to must be a phone number, as text.' });
    if (typeof req.body.code !== 'string' || !CODE.test(req.body.code)) return res.status(400).json({ error: 'code must be 4 to 8 digits, as text.' });
    const no = tooMany(to);
    if (no) return res.status(429).json({ error: no });
    res.json(await send(to, req.body.code));
  });

  api.get('/ping', async (_req, res) => {
    const unread = e => ({ error: e.message });
    const [number, template] = await Promise.all([fetchAccountInfo().catch(unread), look().catch(unread)]);
    if (number.error || template?.error) return res.status(502).json({ error: `Meta did not answer: ${number.error || template.error}` });
    res.json({ phone: number.displayPhone, name: number.verifiedName, status: number.status, template });
  });

  app.use('/api/sign-in-code', api);
}

module.exports = { mount };
