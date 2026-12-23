'use strict';
// The requests of this add-on (README.md): send, status and ping are opened by its key, the list for people by the dashboard password, and a PDF by either.
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { contentDisposition } = require('../../src/lib/filerisk');
const { requireAuth } = require('../../src/middleware/auth');
const { fetchAccountInfo } = require('../../src/services/graph');
const { addFileLookup } = require('../../src/services/inbox');
const { fetchTemplates } = require('../../src/services/templates');
const { langOf } = require('../../src/services/templateEvents');
const { log } = require('../../src/state');
const { send, status, moveOn } = require('./send');
const { list, pdfOf, fileOfMessage, PAGE } = require('./history');
const { TEMPLATES, LANGUAGE } = require('./templates');

const MAX_FILE_MB = 10;
const MAX_PROOF = 3;
const MAX_PHONES = 10;
const MAX_KEYS = 100;
const MAX_TEXT = 300;
const MOVE_ON_MS = 60_000;
const KEY_RE = /^[A-Za-z0-9:_.-]{1,100}$/;
const WAYS = ['carrier', 'bus', 'vehicle', 'counter'];
const TEXTS = ['mode', 'customer', 'invoiceNo', 'transporter', 'biltyNo', 'vehicleNo', 'driver', 'driverPhone', 'collectedBy'];

const readForm = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_MB * 1024 * 1024, fields: 1, fieldSize: 64 * 1024 } })
  .fields([{ name: 'invoice', maxCount: 1 }, { name: 'proof', maxCount: MAX_PROOF }]);

// The form could not be read, in words for the developer of the other app.
function formError(err) {
  if (err.code === 'LIMIT_FILE_SIZE') return [413, `A file is larger than ${MAX_FILE_MB} MB. Send a smaller one.`];
  if (err.code !== 'LIMIT_UNEXPECTED_FILE') return [400, `The form could not be read: ${err.message}`];
  if (err.field === 'invoice') return [400, 'Send one invoice.'];
  if (err.field === 'proof') return [400, `proof: at most ${MAX_PROOF} files.`];
  return [400, `There is no file called "${String(err.field).slice(0, 40)}" in this request: send invoice and proof.`];
}

const listOfText = (v, most) => Array.isArray(v) && v.length <= most && v.every(x => typeof x === 'string');

// {key, phones, facts} of a request, or {error}: what is wrong with it.
function readDispatch(text) {
  if (typeof text !== 'string') return { error: 'The field dispatch is missing: it holds the facts of the dispatch as JSON.' };
  let d;
  try { d = JSON.parse(text); } catch { return { error: 'dispatch is not valid JSON.' }; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: 'dispatch must be a JSON object.' };
  if (typeof d.key !== 'string' || !KEY_RE.test(d.key)) return { error: 'key must be 1 to 100 letters, digits or : _ - . characters.' };
  if (!listOfText(d.phones, MAX_PHONES) || d.phones.some(p => p.length > 30)) return { error: `phones must be a list of at most ${MAX_PHONES} phone numbers, each a text.` };
  if (!WAYS.includes(d.way)) return { error: `way must be one of ${WAYS.join(', ')}.` };
  if (d.amount != null && typeof d.amount !== 'number') return { error: 'amount must be a number.' };
  if (typeof d.dispatchedAt !== 'string' || Number.isNaN(Date.parse(d.dispatchedAt))) return { error: 'dispatchedAt must be a time such as 2026-12-17T08:31:00Z.' };
  const facts = { way: d.way, amount: d.amount ?? null, dispatchedAt: d.dispatchedAt };
  for (const name of TEXTS) {
    const v = d[name] ?? '';
    if (typeof v !== 'string' || v.length > MAX_TEXT) return { error: `${name} must be text of at most ${MAX_TEXT} characters.` };
    facts[name] = v.trim();
  }
  return { key: d.key, phones: d.phones, facts };
}

function mount(app, key) {
  const wanted = Buffer.from(`Bearer ${key}`);
  // Compared in constant time, and before the body is read.
  const holdsKey = req => {
    const given = Buffer.from(req.get('authorization') || '');
    return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  };
  const byKey = (req, res, next) => (holdsKey(req) ? next() : res.status(401).json({ error: 'Wrong or missing key.' }));
  // A PDF: the other app shows it to its own people, and the page here to whoever is signed in.
  const byKeyOrPassword = (req, res, next) => (holdsKey(req) ? next() : requireAuth(req, res, next));
  const api = express.Router();

  api.post('/send', byKey, (req, res, next) => {
    if (!req.is('multipart/form-data')) return res.status(400).json({ error: 'Send the request as multipart/form-data: dispatch (JSON), invoice and proof (files).' });
    readForm(req, res, err => {
      if (!err) return next();
      const [code, error] = formError(err);
      res.status(code).json({ error });
    });
  }, async (req, res) => {
    const { error, ...dispatch } = readDispatch(req.body?.dispatch);
    const invoice = req.files?.invoice?.[0]?.buffer;
    if (error || !invoice) return res.status(400).json({ error: error || 'The file invoice is missing.' });
    res.json(await send({ ...dispatch, invoice, proof: (req.files.proof || []).map(f => f.buffer) }));
  });

  api.post('/status', byKey, (req, res) => {
    const keys = req.body?.keys;
    if (!listOfText(keys, MAX_KEYS)) return res.status(400).json({ error: `keys must be a list of at most ${MAX_KEYS} keys.` });
    res.json({ messages: status(keys) });
  });

  api.get('/ping', byKey, async (_req, res) => {
    const unread = e => ({ error: e.message });
    const [number, all] = await Promise.all([fetchAccountInfo().catch(unread), fetchTemplates().catch(unread)]);
    if (number.error || all.error) return res.status(502).json({ error: `Meta did not answer: ${number.error || all.error}` });
    const statusOf = name => all.templates.find(t => t.name === name && langOf(t.language) === LANGUAGE)?.status ?? null;
    res.json({ phone: number.displayPhone, name: number.verifiedName, status: number.status, templates: Object.fromEntries(Object.keys(TEMPLATES).map(n => [n, statusOf(n)])) });
  });

  api.get('/messages', requireAuth, (req, res) => {
    const { before, q, unsent, limit } = req.query;
    res.json(list({ before: Number(before) || null, q: typeof q === 'string' ? q : '', unsent: unsent === '1', limit: Math.min(Math.max(Number(limit) || PAGE, 1), PAGE) }));
  });

  api.get('/pdf', byKeyOrPassword, async (req, res) => {
    const { code, error, bytes, filename } = await pdfOf(String(req.query.key || ''));
    if (error) return res.status(code).json({ error });
    // The file was made from what another system handed over: it opens in a tab that can run nothing, as the app's own media does.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.type('application/pdf').set('Content-Disposition', contentDisposition('inline', filename)).send(bytes);
  });

  app.use('/api/order-dispatch', api);
  // It holds nothing by itself: what it shows comes from /messages, behind the password.
  app.get('/order-dispatch', (_req, res) => res.sendFile('page.html', { root: __dirname }));

  addFileLookup(fileOfMessage);
  setInterval(() => moveOn().catch(e => log('error', `order dispatch: ${e.message}`)), MOVE_ON_MS).unref();
}

module.exports = { mount };
