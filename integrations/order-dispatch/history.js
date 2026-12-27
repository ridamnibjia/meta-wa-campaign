'use strict';
// The list of dispatch messages for page.html, by order and with each number that was tried, and the PDF each customer got.
const { CFG, TIMEOUTS } = require('../../src/config');
const { db } = require('../../src/lib/db');
const { graphSend } = require('../../src/services/graph');
const { load, settle, standing, said, KEPT_MS } = require('./send');

const PAGE = 50;
// The rowid is the order of the last change: a row is written anew each time (send.js save).
const listQ = db.prepare(`
  SELECT o.rowid AS place, o.key, m.status, m.status_at
    FROM order_dispatch o LEFT JOIN messages m ON m.wamid = o.wamid
   WHERE (:before IS NULL OR o.rowid < :before)
     AND (:unsent = 0 OR o.state <> 'sent' OR m.status = 'failed')
     AND (:text = '' OR json_extract(o.facts, '$.customer') LIKE :like ESCAPE '\\' OR json_extract(o.facts, '$.invoiceNo') LIKE :like ESCAPE '\\'
          OR (:digits <> '' AND o.numbers LIKE '%' || :digits || '%'))
   ORDER BY o.rowid DESC LIMIT :limit`);

// {messages, older}: older is the place to ask from for the next ones, or null at the end.
function list({ before = null, q = '', unsent = false, limit = PAGE } = {}) {
  const text = String(q).trim().slice(0, 100);
  const digits = /^[\d\s()+-]{4,}$/.test(text) ? text.replace(/\D/g, '') : '';
  const rows = listQ.all({ before, unsent: unsent ? 1 : 0, text, like: `%${text.replace(/[\\%_]/g, '\\$&')}%`, digits, limit });
  return { messages: rows.map(shape), older: rows.length === limit ? rows.at(-1).place : null };
}

function shape({ key, status, status_at }) {
  const row = settle(load(key)), { state, words } = standing(row);
  const refused = row.tried.filter(t => !(state === 'sent' && t.to === row.to_phone));
  return {
    key, customer: row.facts.customer ?? '', invoiceNo: row.facts.invoiceNo ?? '', at: row.at,
    state, to: row.to_phone, status: status ?? null, statusAt: status_at ?? null, words,
    tried: refused.map(t => ({ to: t.to, error: said(t) })),
    text: row.message?.body.replace(/^\[document\].*\n\n/, '') ?? '', filename: row.message?.filename ?? '',
    pdf: canOpen(row),
  };
}
const canOpen = row => !!row.message && Date.now() - row.at < KEPT_MS;

// For the chat (services/inbox.js, addFileLookup): the PDF that went with a message, while it can be opened.
const byWamidQ = db.prepare('SELECT key FROM order_dispatch WHERE wamid = ?');
function fileOfMessage(wamid) {
  const key = byWamidQ.get(wamid)?.key, row = key && load(key);
  return row && canOpen(row) ? { name: row.message.filename, href: `/api/order-dispatch/pdf?key=${encodeURIComponent(key)}` } : null;
}

// {bytes, filename}: the very PDF the customer got, as Meta keeps it. Else {code, error}: 404 when there is none, 502 when Meta did not give it now.
async function pdfOf(key) {
  const row = load(key);
  if (!row?.message) return { code: 404, error: 'No PDF was sent for this message.' };
  let why;
  try {
    const { data } = await graphSend('GET', row.message.mediaId);
    if (Number(data.error?.code) === 100) return { code: 404, error: 'WhatsApp keeps a file for 30 days; it no longer has this one.' };
    if (data.error || !data.url) why = `Meta error ${data.error?.code ?? ''}, "${data.error?.message ?? 'no address of the file'}"`;
    else {
      const res = await fetch(data.url, { headers: { Authorization: `Bearer ${CFG.accessToken}` }, signal: AbortSignal.timeout(TIMEOUTS.transferMs) });
      if (res.ok) return { bytes: Buffer.from(await res.arrayBuffer()), filename: row.message.filename };
      why = `the download from Meta answered ${res.status}`;
    }
  } catch (e) {
    why = `Meta could not be reached: ${e.message}`;
  }
  return { code: 502, error: `The PDF could not be fetched from WhatsApp at this moment (${why}). Try again in a few minutes.` };
}

module.exports = { list, pdfOf, fileOfMessage, PAGE };
