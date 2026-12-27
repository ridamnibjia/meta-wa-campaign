'use strict';
// The add-on's own tests, on the real app with an in-memory database, throwaway folders and a stand-in for Meta: no network, no .env.
const os = require('node:os'), path = require('node:path'), fs = require('node:fs'), crypto = require('node:crypto');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'order-dispatch-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const KEY = 'k'.repeat(64);
// Set before the app loads: dotenv never replaces a variable that is set, not even one set to ''.
Object.assign(process.env, {
  WA_DB_PATH: ':memory:', WA_UPLOAD_DIR: path.join(tmp, 'uploads'), WA_MEDIA_DIR: path.join(tmp, 'media'), WA_DATA_DIR: tmp,
  WA_MEDIA_MIN_FREE_BYTES: '0', WA_QUIET_HOURS: '0',
  ACCESS_TOKEN: 'test-token', PHONE_NUMBER_ID: 'test-phone', WABA_ID: 'test-waba', BUSINESS_ID: '', APP_ID: 'test-app', APP_SECRET: 'test-secret',
  APP_PASSWORD: 'a long test password', WEBHOOK_VERIFY_TOKEN: '', CLAMAV_ADDRESS: '', FRONTEND_URL: '', BIND_HOST: '', RENDER: '',
  ORDER_DISPATCH_KEY: KEY,
});
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { PDFDocument, PDFName, decodePDFRawStream } = require('@cantoo/pdf-lib');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── Files ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const pdfOf = async (pages = 1) => {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) d.addPage([595, 842]);
  return Buffer.from(await d.save());
};
const pagesOf = async bytes => (await PDFDocument.load(bytes)).getPageCount();
// A picture 400 wide and 200 high: red on the left, blue on the right.
const picture = () => sharp({ create: { width: 400, height: 200, channels: 3, background: '#0000ff' } })
  .composite([{ input: { create: { width: 200, height: 200, channels: 3, background: '#ff0000' } }, left: 0, top: 0 }]);
const jpeg = () => picture().jpeg().toBuffer();
// A PDF locked as billing software does it: anyone can read it and nobody can change it. With a password, nobody opens it without.
const WORDS = 'Invoice 7002';
const lockedPdf = async ({ password, useObjectStreams = true } = {}) => {
  const d = await PDFDocument.create();
  d.addPage([595, 842]).drawText(WORDS, { x: 50, y: 700 });
  d.encrypt({ ownerPassword: 'owner', userPassword: password });
  return Buffer.from(await d.save({ useObjectStreams }));
};
const cutShort = bytes => bytes.subarray(0, bytes.length - 60);
// What is drawn on a page of a PDF that is not locked, as its program of drawing says it.
const drawnOn = async (bytes, page) => {
  const doc = await PDFDocument.load(bytes), streams = doc.getPage(page).node.Contents();
  return streams.asArray().map(ref => Buffer.from(decodePDFRawStream(doc.context.lookup(ref)).decode()).toString('latin1')).join('\n');
};
// The picture on a page of a PDF: its size in pixels and its JPEG.
const imageOn = async (bytes, page) => {
  const doc = await PDFDocument.load(bytes);
  const x = doc.getPage(page).node.Resources().lookup(PDFName.of('XObject'));
  const stream = x.lookup(x.keys()[0]);
  const n = k => stream.dict.lookup(PDFName.of(k)).asNumber();
  return { width: n('Width'), height: n('Height'), jpeg: Buffer.from(stream.contents) };
};

// ── One PDF of the invoice and the proof ──────────────────────────────────────────────────────────────────────────
const { joinPdf } = require('./pdf');

test('pdf: an invoice with no proof goes as the very file it is', async () => {
  // Bytes after the end of the file, as a signature leaves: a PDF written again would lose them.
  const kept = Buffer.concat([await pdfOf(1), Buffer.from('\n% kept as it was written\n')]);
  const r = await joinPdf(kept, []);
  assert.equal(r.added, 0);
  assert.ok(r.pdf.equals(kept), 'not written again: a signed invoice stays signed');
});
test('pdf: every kind of picture becomes a page after the invoice', async () => {
  const kinds = { jpeg: await jpeg(), png: await picture().png().toBuffer(), webp: await picture().webp().toBuffer(), gif: await picture().gif().toBuffer(), avif: await picture().avif().toBuffer(), tiff: await picture().tiff().toBuffer() };
  for (const [kind, bytes] of Object.entries(kinds)) {
    const r = await joinPdf(await pdfOf(1), [bytes]);
    assert.deepEqual([kind, r.added, await pagesOf(r.pdf)], [kind, 1, 2]);
    const on = await imageOn(r.pdf, 1);
    assert.deepEqual([kind, on.width, on.height], [kind, 400, 200]);
  }
});
test('pdf: the pages of a PDF proof go in, after a picture, in the order given, each picture on an A4 page', async () => {
  const r = await joinPdf(await pdfOf(1), [await jpeg(), await pdfOf(2), await jpeg()]);
  assert.deepEqual([r.added, await pagesOf(r.pdf)], [3, 5]);
  const { width, height } = (await PDFDocument.load(r.pdf)).getPage(1).getSize();
  assert.deepEqual([Math.round(width), Math.round(height)], [595, 842]);
});
test('pdf: a photo a phone took sideways stands upright, as a proof and as the invoice itself', async () => {
  // Orientation 6: the phone was held upright and the file says "turn me a quarter to the right".
  const taken = await picture().jpeg().withMetadata({ orientation: 6 }).toBuffer();
  for (const on of [await imageOn((await joinPdf(await pdfOf(1), [taken])).pdf, 1), await imageOn((await joinPdf(taken, [])).pdf, 0)]) {
    assert.deepEqual([on.width, on.height], [200, 400]);
    const { data } = await sharp(on.jpeg).extract({ left: 90, top: 20, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[0] > 200 && data[2] < 60, 'what was on the left is now at the top');
  }
});
test('pdf: a moving GIF gives its first picture, a TIFF of two sheets gives both', async () => {
  const frames = await sharp([await picture().png().toBuffer(), await picture().negate().png().toBuffer()], { join: { animated: true } }).gif().toBuffer();
  assert.equal((await sharp(frames).metadata()).pages, 2, 'the GIF of this test does move');
  assert.deepEqual([(await joinPdf(await pdfOf(1), [frames])).added, await pagesOf((await joinPdf(await pdfOf(1), [frames])).pdf)], [1, 2]);
  const sheets = await sharp([await picture().png().toBuffer(), await picture().negate().png().toBuffer()], { join: { animated: true } }).tiff().toBuffer();
  const r = await joinPdf(await pdfOf(1), [sheets]);
  assert.deepEqual([r.added, await pagesOf(r.pdf)], [1, 3]);
});
test('pdf: a large photo is made smaller, and clear parts of a PNG are white', async () => {
  const big = await sharp({ create: { width: 6000, height: 4000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const on = await imageOn((await joinPdf(await pdfOf(1), [big])).pdf, 1);
  assert.deepEqual([on.width, on.height], [2000, 1333]);
  const { data } = await sharp(on.jpeg).extract({ left: 5, top: 5, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 250, 'white, not black');
});
test('pdf: a picture of more than 50 million pixels is left out; a phone\'s largest photo goes in', async () => {
  const of = (width, height) => sharp({ create: { width, height, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  const r = await joinPdf(await pdfOf(1), [await of(10_200, 5000), await of(8064, 6048)]);
  assert.deepEqual([r.added, await pagesOf(r.pdf)], [1, 2], '51 million is left out, 48.8 million (a 48 megapixel phone) goes in');
});
test('pdf: a proof that cannot be read is left out, and the others still go in', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>');
  const r = await joinPdf(await pdfOf(1), [Buffer.from('not a picture'), Buffer.from('%PDF-1.4\nnot the rest of a PDF'), await lockedPdf({ password: 'secret' }), cutShort(await pdfOf(3)), cutShort(await lockedPdf()), (await jpeg()).subarray(0, 60), svg, await jpeg()]);
  assert.deepEqual([r.added, await pagesOf(r.pdf)], [1, 2], 'only the last one is counted');
});
test('pdf: an invoice and a bilty that are locked against changes are joined all the same, and can be read', async () => {
  for (const useObjectStreams of [true, false]) {          // as PDFs are written today, and as they were before 2003
    const r = await joinPdf(await lockedPdf({ useObjectStreams }), [await lockedPdf({ useObjectStreams }), await jpeg()]);
    assert.deepEqual([r.added, await pagesOf(r.pdf), r.pdf.includes('/Encrypt')], [2, 3, false]);
    const words = `<${Buffer.from(WORDS).toString('hex').toUpperCase()}> Tj`;
    for (const page of [0, 1]) assert.ok((await drawnOn(r.pdf, page)).includes(words), `page ${page + 1} still says ${WORDS}`);
  }
});
test('pdf: an invoice that needs a password to open, or is damaged, goes as it is with nothing added', async () => {
  for (const invoice of [await lockedPdf({ password: 'secret' }), Buffer.from('%PDF-1.4\nthis is not the rest of a PDF'), cutShort(await pdfOf(3)), cutShort(await lockedPdf())]) {
    const r = await joinPdf(invoice, [await jpeg()]);
    assert.deepEqual([r.added, r.shut], [0, true], 'nothing is claimed that is not in the file, and the invoice is what was in the way');
    assert.ok(r.pdf.equals(invoice));
  }
  assert.ok(!(await joinPdf(await pdfOf(1), [Buffer.from('not a picture')])).shut, 'here it was the proof');
});
test('pdf: an invoice that is a picture becomes a page, and takes the proof after it', async () => {
  const r = await joinPdf(await picture().png().toBuffer(), [await jpeg()]);
  assert.deepEqual([r.added, await pagesOf(r.pdf)], [1, 2]);
});
test('pdf: an invoice that is neither a PDF nor a picture is refused in words', async () => {
  await assert.rejects(joinPdf(Buffer.from('hello'), []), /The invoice is not a PDF or a picture that can be read\./);
});

// ── What the customer reads ───────────────────────────────────────────────────────────────────────────────────────
const { messagesFor } = require('./message');
const { TEMPLATES, textOf } = require('./templates');
const { renderBody, templateVars } = require('../../src/services/templates');

const facts = (over = {}) => ({
  way: 'carrier', mode: 'Transport', customer: 'ASHA TRADERS', dispatchedAt: '2026-12-17T08:31:00.000Z', invoiceNo: '7002', amount: 9390,
  transporter: 'TCI', biltyNo: '552/A', vehicleNo: '', driver: '', driverPhone: '', collectedBy: '', ...over,
});
// The message as the customer reads it: the template's text with the variables in.
const read = m => renderBody(TEMPLATES[m.template].text, m.params.map(text => ({ type: 'text', text })));
const line = (m, start) => read(m).split('\n').find(l => l.startsWith(start));

test('words: a carrier with the bilty in the PDF: the template that says so first, then the older one that says it on the LR line', () => {
  const [best, older, ...more] = messagesFor(facts(), 1);
  assert.equal(more.length, 0);
  assert.equal(best.template, 'dispatched_with_invoice_and_bilty');
  assert.equal(line(best, 'Bilty no'), 'Bilty no: 552/A');
  assert.match(read(best), /The attached PDF has your invoice and the bilty\./);
  assert.equal(older.template, 'dispatched_with_invoice');
  assert.equal(line(older, 'LR no'), 'LR no: 552/A (bilty attached after the invoice)');
});
test('words: a photo of the bilty and no number: both say where the number is', () => {
  const [best, older] = messagesFor(facts({ biltyNo: '' }), 1);
  assert.equal(line(best, 'Bilty no'), 'Bilty no: see the bilty in the PDF');
  assert.equal(line(older, 'LR no'), 'LR no: see the bilty attached after the invoice');
});
test('words: a carrier with no bilty in the PDF: no word of one', () => {
  for (const biltyNo of ['552/A', '']) {
    const all = messagesFor(facts({ biltyNo }), 0);
    assert.deepEqual(all.map(m => m.template), ['dispatched_with_invoice']);
    assert.equal(line(all[0], 'LR no'), `LR no: ${biltyNo || '-'}`);
    assert.doesNotMatch(read(all[0]), /bilty|receipt|proof/i);
  }
});
test('words: a courier gives a receipt, not a bilty', () => {
  const all = messagesFor(facts({ mode: 'Courier', transporter: '', biltyNo: 'DKT-9' }), 1);
  assert.deepEqual(all.map(m => m.template), ['dispatched_with_invoice']);
  assert.equal(line(all[0], 'Transporter'), 'Transporter: Courier', 'the way, when no carrier is named');
  assert.equal(line(all[0], 'LR no'), 'LR no: DKT-9 (courier receipt attached after the invoice)');
});
test('words: by bus, by our own vehicle and at the counter, each with and without proof', () => {
  const bus = facts({ way: 'bus', mode: 'Bus', vehicleNo: 'AB 00 C 1234', driverPhone: '+919000000001' });
  const van = facts({ way: 'vehicle', mode: 'Own vehicle', vehicleNo: 'AB 00 D 777', driver: 'Rahul', driverPhone: '90000 00001' });
  const counter = facts({ way: 'counter', mode: 'Own vehicle', collectedBy: 'Marco' });
  for (const [f, template] of [[bus, 'dispatched_by_vehicle'], [van, 'dispatched_by_vehicle'], [counter, 'collected_at_counter']]) {
    const [plain] = messagesFor(f, 0), [proved] = messagesFor(f, 2);
    assert.deepEqual([plain.template, proved.template], [template, template]);
    assert.equal(line(plain, 'Invoice no'), 'Invoice no: 7002');
    assert.equal(line(proved, 'Invoice no'), 'Invoice no: 7002 (proof of dispatch attached after the invoice)');
  }
  assert.equal(line(messagesFor(bus, 0)[0], 'Vehicle'), 'Vehicle: Bus AB 00 C 1234');
  assert.equal(line(messagesFor(bus, 0)[0], 'Driver'), 'Driver: +919000000001');
  assert.equal(line(messagesFor(van, 0)[0], 'Driver'), 'Driver: Rahul, 90000 00001');
  assert.match(read(messagesFor(counter, 0)[0]), /Your order was collected from our counter on 17-12-2026 by Marco\./);
});
test('words: the day is the business\'s own, the amount has Indian commas, and nothing is empty or on two lines', () => {
  const [m] = messagesFor(facts({ dispatchedAt: '2026-12-17T20:00:00Z', amount: 125000.5, customer: ' ASHA\n  TRADERS\t& SONS ', transporter: '' }), 0);
  assert.deepEqual(m.params, ['ASHA TRADERS & SONS', '18-12-2026', '7002', '1,25,000.50', 'Transport', '552/A'], '8 in the evening in London is the next day in India');
  for (const way of ['carrier', 'bus', 'vehicle', 'counter'])
    for (const x of messagesFor({ way }, 1)) for (const p of x.params) assert.match(p, /^\S(.*\S)?$/, `${way}: ${JSON.stringify(x.params)}`);
});

// ── The templates ─────────────────────────────────────────────────────────────────────────────────────────────────
test('templates: each has as many samples as variables, in order, and as many as the message gives it', () => {
  for (const [name, t] of Object.entries(TEMPLATES)) {
    const vars = templateVars(t.text);
    assert.deepEqual(vars.map(Number), vars.map((_, i) => i + 1), `${name}: numbered in order`);
    assert.equal(t.samples.length, vars.length, name);
  }
  for (const way of ['carrier', 'bus', 'vehicle', 'counter'])
    for (const proof of [0, 1]) for (const m of messagesFor(facts({ way }), proof)) assert.equal(m.params.length, TEMPLATES[m.template].samples.length, m.template);
});
test('templates: the business and its contact line come from its own settings, never from this repo', () => {
  const t = textOf('dispatched_by_vehicle', { business: 'ACME', contact: 'Call us on 12345.' });
  assert.match(t, /\nYour invoice is attached\. Call us on 12345\.\n\nThank you,\nACME$/);
  for (const name of Object.keys(TEMPLATES)) {
    assert.ok(TEMPLATES[name].text.includes('{contact}') && TEMPLATES[name].text.endsWith('{business}'), name);
    assert.doesNotMatch(TEMPLATES[name].text.replace(/\{\{\d+\}\}/g, ''), /\d/, `${name}: no number of anybody's`);
  }
});

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────────────────────
const { send, status, moveOn, WAIT } = require('./send');
const { list } = require('./history');
const { fileName } = require('./message');
const { CFG, QUIET } = require('../../src/config');
const { db } = require('../../src/lib/db');
const contacts = require('../../src/services/contacts');
const { recordEnvelope, markEnvelopeProcessed } = require('../../src/services/messages');
const { processEnvelope } = require('../../src/services/ingest');
const inbox = require('../../src/services/inbox');
// WhatsApp's first word of a message is waited for; a test that sends none would wait it out.
Object.assign(WAIT, { firstWordMs: 60, allMs: 400, stepMs: 4 });
// And this server is taken to have been up long: a test that wants a fresh start sets WAIT.up itself.
WAIT.up = 0;

let ids = 0;   // of the messages, to us and from us
// Meta's report of a message, through the app's own webhook intake. heard: false: stored but never applied, as after a restart.
const report = (id, st, over = {}, { heard = true } = {}) => {
  const envelope = { object: 'whatsapp_business_account', entry: [{ id: 'test-waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: 'test-phone' },
    statuses: [{ id, status: st, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '910000000000', ...over }] } }] }] };
  const row = recordEnvelope(JSON.stringify(envelope));
  if (heard) { processEnvelope(envelope); markEnvelopeProcessed(row); }
};
// A customer writes to us, or WhatsApp says something about them (type 'system').
const writes = (from, at, over = { type: 'text', text: { body: 'Hi' } }) => {
  const envelope = { object: 'whatsapp_business_account', entry: [{ id: 'test-waba', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: 'test-phone' }, contacts: [{ wa_id: from, profile: { name: 'Asha' } }],
    messages: [{ from, id: `wamid.IN${++ids}`, timestamp: String(Date.parse(at) / 1000), ...over }] } }] }] };
  const row = recordEnvelope(JSON.stringify(envelope));
  processEnvelope(envelope);
  markEnvelopeProcessed(row);
};
const failedWith = (code, title, details = title) => ({ errors: [{ code, title, message: title, error_data: { details } }] });
const UNDELIVERABLE = failedWith(131026, 'Message undeliverable', 'Message Undeliverable.');
const lost = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const noDns = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND graph.facebook.com'), { code: 'ENOTFOUND' }) });

const cutOff = () => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });

// A stand-in for Meta. templates: {name: status}; unread: the error it refuses to show them with, or the text it answers with instead. to: what happens to a message, for every number or {number: ...}: 'taken', 'silent', {error}, {report} a moment later, {first} before the answer, {throws}, {odd: answer}, {slow: ms}. upload: its error, or {odd: answer}.
const meta = ({ templates = { dispatched_with_invoice: 'APPROVED' }, unread = null, to = 'taken', upload = null, delay = 0 } = {}) => {
  const calls = [];
  const json = (body, code = 200) => ({ ok: code < 400, status: code, json: async () => body });
  const g = {
    calls, templates, unread, to, upload, created: [],
    fetch: async (url, opts = {}) => {
      const u = new URL(String(url));
      calls.push({ path: u.pathname, opts });
      if (u.pathname.endsWith('/test-app/uploads')) return json({ id: 'upload:session' });
      if (u.pathname.endsWith('/upload:session')) { g.sample = Buffer.from(opts.body); return json({ h: 'h:sample' }); }
      if (u.pathname.endsWith('/message_templates') && opts.method === 'POST') {
        if (g.refuses) return json({ error: g.refuses }, 400);
        g.created.push(JSON.parse(opts.body));
        return json({ id: '1', status: 'PENDING', category: 'UTILITY' });
      }
      if (u.pathname.endsWith('/message_templates')) {
        if (g.unread instanceof Error) throw g.unread;
        if (typeof g.unread === 'string') return { ok: false, status: 502, json: async () => JSON.parse(g.unread) };
        if (g.unread) return json({ error: g.unread }, 400);
        const name = u.searchParams.get('name');
        return json({ data: Object.entries(g.templates).filter(([n]) => !name || n.startsWith(name)).map(([n, st]) => ({ name: n, status: st, category: 'UTILITY', language: 'en',
          components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: TEMPLATES[n] ? textOf(n, { business: 'ACME', contact: 'Call us.' }) : 'Hello' }] })) });
      }
      if (u.pathname.endsWith('/media')) return g.upload ? json(g.upload.odd ?? { error: g.upload }, 400) : json({ id: `media-${calls.length}` });
      if (u.pathname.endsWith('/test-phone')) return json({ display_phone_number: '+91 00000 00000', verified_name: 'ACME', status: 'CONNECTED' });
      if (/\/media-\d+$/.test(u.pathname)) {
        if (g.kept instanceof Error) throw g.kept;
        return g.kept && !g.kept.error ? json({ url: 'https://lookaside.example/file' }) : json({ error: g.kept?.error ?? { code: 100, message: 'Unsupported get request.' } }, 400);
      }
      if (u.host === 'lookaside.example') return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(g.kept).buffer };
      if (!u.pathname.endsWith('/messages')) throw new Error(`unexpected call ${u.pathname}`);
      const body = JSON.parse(opts.body), id = `wamid.A${++ids}`;
      const does = typeof g.to === 'string' || !(body.to in g.to) && !Object.keys(g.to).some(k => /^\d+$/.test(k)) ? g.to : g.to[body.to] ?? 'taken';
      if (delay || does.slow) await new Promise(r => setTimeout(r, delay || does.slow));
      const tell = (st, over = {}) => report(id, st, { biz_opaque_callback_data: body.biz_opaque_callback_data, ...over });
      g.tell = tell;                                        // of the message sent last
      if (does.first) tell(...does.first);
      if (does.throws) throw does.throws;
      if (does.error) return json({ error: does.error }, 400);
      if (does.odd) return json(does.odd, 503);
      if (does === 'taken') setTimeout(() => tell('sent'), 8);
      if (does.report) setTimeout(() => tell(...does.report), 8);
      return json({ messages: [{ id }] });
    },
    sent: () => calls.filter(c => c.path.endsWith('/messages')).map(c => JSON.parse(c.opts.body)),
    uploads: () => Promise.all(calls.filter(c => c.path.endsWith('/media')).map(async c => Buffer.from(await c.opts.body.get('file').arrayBuffer()))),
  };
  return g;
};
const withMeta = async (opts, fn) => {
  const real = global.fetch, g = meta(opts);
  global.fetch = g.fetch;
  try { return await fn(g); } finally { global.fetch = real; }
};
// Every test its own numbers: what WhatsApp said of a number stays known.
let people = 0;
const number = () => `9190${String(++people).padStart(8, '0')}`;
let slips = 0;
const ask = async (over = {}) => ({ key: `slip:${++slips}`, phones: [number()], facts: facts(), invoice: await pdfOf(1), proof: [], ...over });
const paramsOf = m => m.template.components[1].parameters.map(p => p.text);
const thread = waId => inbox.thread(waId).messages.filter(m => m.dir === 'out');
const masked = n => `xxxxxx${n.slice(-4)}`;
const past = (key, ms) => db.prepare('UPDATE order_dispatch SET at = at - ? WHERE key = ?').run(ms, key);
const MINUTE = 60_000;
// The part of a sent answer that says who has it; how it went on after that has its own tests.
const who = ({ state, to, delivered, words }) => ({ state, to, delivered, words });

test('send: the template, its PDF and its words go to the customer, and into their chat', () => withMeta({}, async g => {
  const a = await ask({ proof: [await jpeg()] });
  assert.deepEqual(who(await send(a)), { state: 'sent', to: a.phones[0], delivered: false, words: '' });
  const [m] = g.sent();
  assert.deepEqual([m.to, m.type, m.template.name, m.template.language.code], [a.phones[0], 'template', 'dispatched_with_invoice', 'en']);
  assert.equal(m.template.components[0].parameters[0].document.filename, 'Invoice 7002 with bilty.pdf');
  assert.equal(paramsOf(m)[5], '552/A (bilty attached after the invoice)');
  assert.equal(await pagesOf((await g.uploads())[0]), 2, 'the invoice and the bilty in one PDF');
  const [line] = thread(a.phones[0]);
  assert.match(line.text, /^\[document\] Invoice 7002 with bilty\.pdf\n\nDear ASHA TRADERS,\nYour order has been dispatched on 17-12-2026\./);
  assert.equal(db.prepare('SELECT name FROM threads WHERE wa_id = ?').get(a.phones[0]).name, 'ASHA TRADERS');
}));
test('send: the file name says what is in the PDF, with no sign a phone cannot keep in a file name', () => {
  assert.equal(fileName(facts({ invoiceNo: 'INV/26-27/00123' }), 0), 'Invoice INV-26-27-00123.pdf');
  assert.equal(fileName(facts({ mode: 'Courier' }), 1), 'Invoice 7002 with courier receipt.pdf');
  assert.equal(fileName(facts({ way: 'counter' }), 1), 'Invoice 7002 with proof of dispatch.pdf');
  assert.equal(fileName(facts({ invoiceNo: ' / ' }), 0), 'Invoice.pdf');
});
test('send: the clearer template is used from the day it is approved; until then the older one', async () => {
  const both = { dispatched_with_invoice: 'APPROVED', dispatched_with_invoice_and_bilty: 'PENDING' };
  const proof = [await jpeg()];
  await withMeta({ templates: both }, async g => {
    await send(await ask({ proof }));
    g.templates = { ...both, dispatched_with_invoice_and_bilty: 'APPROVED' };
    await send(await ask({ proof }));
    await send(await ask());
    assert.deepEqual(g.sent().map(m => m.template.name), ['dispatched_with_invoice', 'dispatched_with_invoice_and_bilty', 'dispatched_with_invoice'], 'the last one has no bilty in it');
    assert.equal(paramsOf(g.sent()[1])[5], '552/A');
  });
});
test('send: with no approved template nothing goes, and the words say which one waits', async () => {
  const van = facts({ way: 'vehicle' });
  for (const [st, again, words] of [['PENDING', true, /has not approved the template "dispatched_by_vehicle" yet/], ['PAUSED', true, /has paused the template "dispatched_by_vehicle"/],
    ['REJECTED', false, /template "dispatched_by_vehicle" is REJECTED/], [null, false, /no template "dispatched_by_vehicle"/]]) {
    await withMeta({ templates: st ? { dispatched_by_vehicle: st } : {} }, async g => {
      const r = await send(await ask({ facts: van }));
      assert.deepEqual([r.state, r.again, r.numbers], ['failed', again, false], String(st));
      assert.match(r.words, words);
      assert.deepEqual(g.calls.map(c => c.path.split('/').pop()), ['message_templates'], 'nothing is uploaded for a message that cannot go');
    });
  }
});
test('send: every message meets a fault of the account first where it reads its templates, and it is told there as Meta\'s error, with its number', async () => {
  const expired = 'Error validating access token: Session has expired on Friday, 25-Dec-26 22:00:00 PST. The current time is Sunday, 27-Dec-26 05:11:32 PST', gone = 'Unsupported get request. Object with ID \'1\' does not exist, cannot be loaded due to missing permissions, or does not support this operation';
  for (const [unread, words] of [
    [{ code: 190, error_subcode: 463, message: `${expired}.` }, `The WhatsApp account cannot send now. Meta error 190, "${expired}".`],
    [{ code: 0, message: 'We were unable to authenticate the app user.' }, 'The WhatsApp account cannot send now. Meta error 0, "We were unable to authenticate the app user".'],
    [{ code: 10, message: '(#10) Application does not have permission for this action' }, 'The WhatsApp account cannot send now. Meta error 10, "Application does not have permission for this action".'],
    [{ code: 200, message: '(#200) Provide valid app ID' }, 'The WhatsApp account cannot send now. Meta error 200, "Provide valid app ID".'],
    [{ code: 131031, message: '(#131031) Business Account locked' }, 'The WhatsApp account cannot send now. Meta error 131031, "Business Account locked".'],
    [{ code: 100, error_subcode: 33, message: gone }, `The WhatsApp account cannot send now. Meta error 100, "${gone}".`],
    [{ code: 100, message: '(#100) Tried accessing nonexisting field (components)' }, 'WhatsApp refused the message. Meta error 100, "Tried accessing nonexisting field (components)".'],
    [{ code: 4, message: '(#4) Application request limit reached' }, 'WhatsApp did not take the message. Meta error 4, "Application request limit reached".'],
    [{ code: 2, message: 'Service temporarily unavailable' }, 'WhatsApp did not take the message. Meta error 2, "Service temporarily unavailable".'],
    [{ message: 'Bad gateway.' }, 'WhatsApp did not take the message: Bad gateway.'],
    [{ code: 190, message: '' }, 'The WhatsApp account cannot send now. Meta error 190, "no reason given".'],
    [{ code: 131031 }, 'The WhatsApp account cannot send now. Meta error 131031, "no reason given".'],
    [{}, 'WhatsApp did not take the message: no reason given.'],
    ...[noDns(), lost(), cutOff(), '<!DOCTYPE html><title>502 Bad Gateway</title>', ' '].map(no => [no, 'Meta could not be reached from the WhatsApp server.']),
  ]) await withMeta({ unread }, async g => {
    const a = await ask({ phones: [number(), number()] });
    assert.deepEqual(await send(a), { state: 'failed', again: true, numbers: false, words }, 'it is no fault of a number, and may be put right');
    assert.deepEqual(g.calls.map(c => c.path.split('/').pop()), ['message_templates'], 'nothing is uploaded or sent');
    g.unread = null;
    assert.equal((await send(a)).to, a.phones[0], 'and then the same message goes');
  });
});
test('send: a fault of this app where the templates are read is not told as Meta being out of reach', async () => {
  const key = CFG.accessToken;
  CFG.accessToken = '';
  try {
    await withMeta({}, async g => {
      const r = await send(await ask());
      assert.deepEqual([r.state, r.again, r.words, g.calls.length], ['failed', true, 'The templates could not be read from Meta: Access Token not set.', 0]);
    });
  } finally { CFG.accessToken = key; }
  await withMeta({ unread: '{"data":[null]}' }, async () => {
    const r = await send(await ask());
    assert.equal(r.again, true);
    assert.match(r.words, /^The templates could not be read from Meta: Cannot read properties of null/);
  });
});
test('send: one message for one key, asked twice or at the same moment', () => withMeta({ delay: 25 }, async g => {
  const a = await ask();
  const both = await Promise.all([send(a), send(a)]);
  assert.deepEqual(both.map(r => r.state).sort(), ['sent', 'waiting']);
  assert.match(both.find(r => r.state === 'waiting').words, /being sent/);
  assert.equal((await send(a)).state, 'sent');
  assert.equal(g.sent().length, 1);
}));
test('send: a number WhatsApp cannot deliver to: Meta\'s exact words and no guess at the cause, and the customer\'s next number gets the same PDF', async () => {
  const undeliverable = { code: 131026, message: '(#131026) Message undeliverable', error_data: { details: 'Message Undeliverable.' } };
  for (const does of [{ error: undeliverable }, { report: ['failed', UNDELIVERABLE] }, { first: ['failed', UNDELIVERABLE] }]) {
    const first = number(), second = number();
    await withMeta({ to: { [first]: does } }, async g => {
      const r = await send(await ask({ phones: [first, second] }));
      assert.deepEqual(who(r), { state: 'sent', to: second, delivered: false,
        words: `${masked(first)}: Meta error 131026, "Message undeliverable".` }, JSON.stringify(Object.keys(does)));
      assert.deepEqual(g.sent().map(m => m.to), [first, second]);
      assert.equal((await g.uploads()).length, 1, 'uploaded once');
      assert.notEqual(g.sent()[0].biz_opaque_callback_data, g.sent()[1].biz_opaque_callback_data, 'a report names which of the two it is about');
      assert.equal(thread(second).length, 1);
    });
  }
});
test('send: when WhatsApp refuses every number it fails for its numbers, and goes once another number is given', async () => {
  const one = number(), two = number();
  const a = await ask({ phones: [one, two] });
  await withMeta({ to: { report: ['failed', UNDELIVERABLE] } }, async () => {
    const r = await send(a);
    assert.deepEqual([r.state, r.again, r.numbers], ['failed', false, true]);
    assert.equal(r.words, `${masked(one)} and ${masked(two)}: Meta error 131026, "Message undeliverable".`);
  });
  await withMeta({}, async g => {
    const three = number();
    assert.deepEqual(who(await send({ ...a, phones: [three] })), { state: 'sent', to: three, delivered: false, words: '' }, 'numbers no longer on the customer are not spoken of');
    assert.deepEqual(g.sent().map(m => m.to), [three]);
  });
});
test('send: a refused number that wrote to us says so, with the last day it did by the business\'s clock, and speaks for itself alone', async () => {
  const silent = number(), wrote = number(), other = number(), both = number();
  writes(wrote, '2026-12-20T06:00:00Z');
  writes(wrote, '2026-12-26T20:00:00Z');                    // 1:30 at night on the 27th in India
  writes(both, '2026-12-27T06:00:00Z');
  writes(other, '2026-12-27T06:00:00Z', { type: 'system', system: { type: 'user_changed_number', wa_id: '910000000009' } });
  await withMeta({ to: { report: ['failed', UNDELIVERABLE] } }, async () => {
    const says = 'Meta error 131026, "Message undeliverable".';
    const r = await send(await ask({ phones: [silent, wrote, other, both] }));
    assert.equal(r.words, `${masked(silent)} and ${masked(other)}: ${says} ${masked(wrote)}: ${says} It wrote to us on 2026-12-27. ${masked(both)}: ${says} It wrote to us on 2026-12-27.`,
      'the two that never wrote together, a notice of WhatsApp itself being no message; each that wrote alone, also on the same day');
    assert.equal((await send(await ask({ phones: [wrote] }))).words, `${masked(wrote)}: ${says} It wrote to us on 2026-12-27.`);
  });
  contacts.disable(wrote, 'manual');
  await withMeta({}, async () => assert.equal((await send(await ask({ phones: [wrote] }))).words, `${masked(wrote)}: switched off by hand in the WhatsApp app, under Contacts.`, 'after Meta\'s words only: this reason is ours'));
});
test('send: a number WhatsApp refused before is tried last, one switched off by hand not at all, one that opted out of campaigns still gets it', async () => {
  const bad = number(), off = number(), out = number(), good = number();
  await withMeta({ to: { [bad]: { report: ['failed', UNDELIVERABLE] } } }, async () => { await send(await ask({ phones: [bad] })); });
  contacts.disable(off, 'manual'); contacts.disable(out, 'opt_out');
  await withMeta({}, async g => {
    assert.equal((await send(await ask({ phones: [bad, good] }))).to, good);
    const r = await send(await ask({ phones: [off, out] }));
    assert.equal(r.to, out, 'an opt-out stops campaigns; this is about the customer\'s own order');
    assert.equal(r.words, `${masked(off)}: switched off by hand in the WhatsApp app, under Contacts.`);
    assert.equal((await send(await ask({ phones: [bad] }))).to, bad, 'it may have WhatsApp by now');
    assert.deepEqual(g.sent().map(m => m.to), [good, out, bad]);
  });
});
test('send: the same number twice is one number, and what is no phone number is passed over in words', () => withMeta({}, async g => {
  const n = number();
  const r = await send(await ask({ phones: ['12345', n.slice(2), `+${n}`] }));
  assert.deepEqual([r.to, r.words], [n, 'xxxxxx2345: not a phone number that WhatsApp can use.']);
  const none = await send(await ask({ phones: ['12345'] }));
  assert.deepEqual([none.state, none.numbers, none.again, none.words], ['failed', true, false, 'xxxxxx2345: not a phone number that WhatsApp can use.']);
  assert.equal(g.sent().length, 1);
}));
test('send: a fault of the account, of Meta or of the moment is not tried on the next number, and may pass', async () => {
  for (const [code, message, says] of [[190, 'Error validating access token', /WhatsApp account cannot send now/], [131042, 'Business eligibility payment issue', /WhatsApp account cannot send now/],
    [131000, 'Something went wrong', /WhatsApp did not take the message/], [131056, '(#131056) (Business Account, Consumer Account) pair rate limit hit', /WhatsApp did not take the message/]]) {
    await withMeta({ to: { error: { code, message } } }, async g => {
      const r = await send(await ask({ phones: [number(), number()] }));
      assert.deepEqual([r.state, r.again, r.numbers], ['failed', true, false], String(code));
      assert.match(r.words, says);
      assert.ok(r.words.includes(`Meta error ${code}, "${message.replace(/^\(#\d+\) /, '')}"`), r.words);
      assert.equal(g.sent().length, 1);
    });
  }
});
test('send: Meta has an error 0 too, wherever it comes, and an answer that gives no number is not taken for it', async () => {
  const zero = { code: 0, message: 'We were unable to authenticate the app user.' }, told = 'The WhatsApp account cannot send now. Meta error 0, "We were unable to authenticate the app user".';
  for (const [how, words] of [
    [{ upload: zero }, told], [{ to: { error: zero } }, told], [{ to: { first: ['failed', { errors: [{ code: 0, title: zero.message }] }] } }, told],
    [{ upload: { odd: {} } }, 'WhatsApp did not take the message: Media upload returned no id.'],
    [{ to: { error: { message: '(#1) Something odd.' } } }, 'WhatsApp did not take the message: Something odd.'],
    [{ to: { first: ['failed', {}] } }, 'WhatsApp did not take the message: no reason given.'],
  ]) await withMeta(how, async g => {
    assert.deepEqual(await send(await ask({ phones: [number(), number()] })), { state: 'failed', again: true, numbers: false, words });
    assert.equal(g.sent().length, how.upload ? 0 : 1, 'not to the next number, which would meet it too');
  });
});
test('send: a quote inside Meta\'s words is given as \', so that its words end at the next quote', async () => {
  for (const [to, words] of [
    [{ error: { code: 131009, message: '(#131009) Parameter value is not valid', error_data: { details: 'Parameter of type text has the value "5". It must be a string.' } } },
      () => 'WhatsApp refused the message. Meta error 131009, "Parameter value is not valid: Parameter of type text has the value \'5\'. It must be a string".'],
    [{ report: ['failed', failedWith(131026, 'Message "abc" undeliverable')] }, n => `${masked(n)}: Meta error 131026, "Message 'abc' undeliverable".`],
  ]) await withMeta({ to }, async () => { const a = await ask(); assert.equal((await send(a)).words, words(a.phones[0])); });
});
test('send: a number the business has blocked is told by its number and not tried again, and the customer\'s next number gets the message', async () => {
  const first = number(), second = number(), blocked = { error: { code: 130403, message: '(#130403) User blocked' } };
  await withMeta({ to: { [first]: blocked } }, async () =>
    assert.deepEqual(who(await send(await ask({ phones: [first, second] }))), { state: 'sent', to: second, delivered: false, words: `${masked(first)}: Meta error 130403, "User blocked".` }));
  await withMeta({ to: blocked }, async () =>
    assert.deepEqual(await send(await ask({ phones: [first] })), { state: 'failed', again: false, numbers: true, words: `${masked(first)}: Meta error 130403, "User blocked".` }));
});
test('send: a fault of this message itself is for a person to put right, with Meta\'s own details', () => withMeta({ to: { error: { code: 132000, message: '(#132000) Number of parameters does not match the expected number of params',
  error_data: { details: 'body: number of localizable_params (5) does not match the expected number of params (6)' } } } }, async () => {
  const r = await send(await ask());
  assert.deepEqual([r.state, r.numbers], ['failed', false]);
  assert.ok(r.words.includes('Meta error 132000, "Number of parameters does not match the expected number of params: body: number of localizable_params (5) does not match the expected number of params (6)"'), r.words);
}));
test('send: a file Meta does not take, and a server with no way to Meta, are told in words', async () => {
  await withMeta({ upload: { code: 131053, message: 'Media upload error' } }, async g => {
    const r = await send(await ask());
    assert.deepEqual([r.state, r.numbers], ['failed', false]);
    assert.match(r.words, /Meta error 131053, "Media upload error"/);
    assert.equal(g.sent().length, 0);
  });
  await withMeta({ to: { throws: noDns() } }, async g => {
    const a = await ask();
    const r = await send(a);
    assert.deepEqual([r.state, r.again], ['failed', true]);
    assert.match(r.words, /Meta could not be reached/);
    g.to = 'taken';
    assert.equal((await send(a)).state, 'sent', 'it never left this server, so it goes at once');
  });
});
test('send: an invoice that cannot be read is refused in words; a proof that cannot be is left out and told', () => withMeta({}, async g => {
  const bad = await send(await ask({ invoice: Buffer.from('hello') }));
  assert.deepEqual([bad.state, bad.again, bad.numbers, bad.words], ['failed', false, false, 'The invoice is not a PDF or a picture that can be read.']);
  const r = await send(await ask({ proof: [Buffer.from('hello')] }));
  assert.deepEqual([r.state, r.words], ['sent', 'The proof could not be opened, so it went with the invoice only.']);
  assert.equal(paramsOf(g.sent()[0])[5], '552/A', 'the customer is not told of a bilty that is not there');
  assert.equal((await send(await ask({ proof: [await jpeg(), Buffer.from('hello')] }))).words, '1 of the 2 proof files could not be opened and was left out.');
  const shut = await send(await ask({ invoice: await lockedPdf({ password: 'secret' }), proof: [await jpeg()] }));
  assert.deepEqual([shut.state, shut.words], ['sent', 'The invoice PDF needs a password or is damaged, so the proof could not be added to it.'], 'the file to put right is the invoice');
}));

// ── An answer that was lost, a server that stopped ────────────────────────────────────────────────────────────────
test('lost answer: the customer may have it, so it is not sent again while Meta may still report it', async () => {
  for (const does of [{ throws: lost() }, { odd: {} }]) await withMeta({ to: does }, async g => {
    const a = await ask({ phones: [number(), number()] });
    const r = await send(a);
    assert.equal(r.state, 'waiting');
    assert.match(r.words, /gave no answer/);
    assert.equal((await send(a)).state, 'waiting');
    assert.equal(g.sent().length, 1, 'neither again nor to the next number');
    past(a.key, 11 * MINUTE);
    g.to = 'taken';
    assert.deepEqual([(await send(a)).state, g.sent().length], ['sent', 2], 'nothing was reported in ten minutes: it never arrived');
  });
});
test('lost answer: Meta\'s report of it settles it, also after a restart', async () => {
  for (const heard of [true, false]) await withMeta({ to: { throws: lost() } }, async g => {
    const a = await ask();
    await send(a);
    const id = `wamid.LOST${++ids}`;
    report(id, 'delivered', { biz_opaque_callback_data: g.sent()[0].biz_opaque_callback_data }, { heard });
    assert.deepEqual(who(await send(a)), { state: 'sent', to: a.phones[0], delivered: true, words: '' }, `heard: ${heard}`);
    assert.equal(g.sent().length, 1);
    assert.match(thread(a.phones[0])[0].text, /Your order has been dispatched/, 'the chat shows what the customer got');
  });
});
test('lost answer: after a restart Meta has ten minutes from the start to report it, as a report it could not bring comes then', () => withMeta({ to: { throws: lost() } }, async g => {
  const a = await ask();
  await send(a);
  past(a.key, 60 * MINUTE);
  g.to = 'taken';
  WAIT.up = Date.now();
  try {
    assert.equal((await send(a)).state, 'waiting', 'this server was down for the hour and has just come up');
    await moveOn();
    assert.equal(g.sent().length, 1, 'nor by the look every minute');
    WAIT.up = Date.now() - 11 * MINUTE;
    assert.equal((await send(a)).state, 'sent');
    assert.equal(g.sent().length, 2);
  } finally { WAIT.up = 0; }
}));
test('a server that stopped in the middle: what never went to Meta goes at once', () => withMeta({}, async g => {
  const a = await ask();
  db.prepare("INSERT INTO order_dispatch (key, state, facts, numbers, created_at, at) VALUES (?, 'making', '{}', '[]', 1, ?)").run(a.key, Date.now());
  assert.equal((await send(a)).state, 'sent');
  assert.equal(g.sent().length, 1);
}));
test('a message Meta took counts as sent even when the chat cannot be written', () => withMeta({}, async g => {
  const a = await ask();
  db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON main.messages BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  try { assert.equal((await send(a)).state, 'sent'); } finally { db.exec('DROP TRIGGER full'); }
  assert.equal((await send(a)).state, 'sent');
  assert.equal(g.sent().length, 1);
}));

// ── What WhatsApp says later ──────────────────────────────────────────────────────────────────────────────────────
test('the first word ends the wait at once, and the waits of all the numbers together have an end', async () => {
  const saved = { ...WAIT };
  try {
    Object.assign(WAIT, { firstWordMs: 3000, allMs: 3000 });
    await withMeta({}, async () => { const at = Date.now(); await send(await ask()); assert.ok(Date.now() - at < 1500, 'the first word is enough'); });
    Object.assign(WAIT, { firstWordMs: 150, allMs: 200 });
    await withMeta({ to: 'silent' }, async () => { assert.equal((await send(await ask())).state, 'sent', 'no word at all: Meta took it'); });
    const numbers = [number(), number(), number()];
    const slow = { report: ['failed', UNDELIVERABLE] };
    await withMeta({ to: { [numbers[0]]: slow, [numbers[1]]: 'silent' } }, async () => {
      const at = Date.now();
      assert.equal((await send(await ask({ phones: numbers }))).to, numbers[1]);
      assert.ok(Date.now() - at < 600);
    });
  } finally { Object.assign(WAIT, saved); }
});
test('refused hours later: the next number gets it, with no one asking', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()], proof: [await jpeg()] });
  assert.deepEqual([(await send(a)).to, g.sent().length], [a.phones[0], 1]);
  g.tell('failed', UNDELIVERABLE);
  assert.equal(status([a.key])[a.key].state, 'waiting', 'refused, and the next number not tried yet');
  await moveOn();
  assert.deepEqual(g.sent().map(m => m.to), a.phones);
  assert.deepEqual(g.sent()[1].template, g.sent()[0].template, 'the same words and the same PDF');
  const now = status([a.key])[a.key];
  assert.deepEqual([now.state, now.to], ['sent', a.phones[1]]);
  assert.match(now.words, /Meta error 131026, "Message undeliverable"/);
  g.tell('failed', UNDELIVERABLE);
  const ended = { state: 'failed', again: false, numbers: true, words: `${masked(a.phones[0])} and ${masked(a.phones[1])}: Meta error 131026, "Message undeliverable".` };
  assert.deepEqual(status([a.key])[a.key], ended, 'no number is left, so it has failed at once');
  await moveOn();
  assert.deepEqual([status([a.key])[a.key], g.sent().length], [ended, 2], 'and there it ends');
}));
test('refused later, and the customer has no other number: it has failed, whoever looks first, and nobody is told of a next number', () => withMeta({ to: 'silent' }, async g => {
  const look = { status: key => status([key])[key], list: key => list({ q: '' }).messages.find(m => m.key === key), send: null };
  for (const [first, says] of Object.entries(look)) {
    const a = await ask(), words = `${masked(a.phones[0])}: Meta error 131026, "Message undeliverable".`;
    await send(a);
    g.tell('failed', UNDELIVERABLE);
    const sent = g.sent().length, r = says ? says(a.key) : await send(a);
    assert.deepEqual([r.state, r.words], ['failed', words], first);
    assert.equal(g.sent().length, sent, `${first}: the answer is that it failed; nothing is sent for the asking`);
    assert.equal(db.prepare('SELECT state FROM order_dispatch WHERE key = ?').get(a.key).state, 'failed', `${first}: and so it stays`);
    assert.equal((await send(a)).state, 'sent', `${first}: a message that failed may be sent again under its key`);
  }
}));
test('refused later while Meta cannot be reached: the next look tries the next number again, and the other app is not told of a failure', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()] });
  await send(a);
  g.tell('failed', UNDELIVERABLE);
  g.to = { throws: noDns() };
  await moveOn();
  assert.equal(status([a.key])[a.key].state, 'waiting', 'a minute may put it right');
  g.to = 'silent';
  await moveOn();
  assert.deepEqual(g.sent().map(m => m.to), [a.phones[0], a.phones[1], a.phones[1]], 'the call that never left, then the one that did');
  const now = status([a.key])[a.key];
  assert.deepEqual([now.state, now.to, now.words], ['sent', a.phones[1], `${masked(a.phones[0])}: Meta error 131026, "Message undeliverable".`]);
}));
test('an answer lost on the way to the next number: the look every minute sends it again after ten minutes with no report', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()] });
  await send(a);
  g.tell('failed', UNDELIVERABLE);
  g.to = { throws: lost() };
  await moveOn();
  assert.equal(g.sent().length, 2);
  g.to = 'silent';
  await moveOn();
  assert.equal(g.sent().length, 2, 'Meta may have it: not again within ten minutes');
  past(a.key, 11 * MINUTE);
  await moveOn();
  assert.deepEqual(g.sent().map(m => m.to), [a.phones[0], a.phones[1], a.phones[1]], 'the same number again: it was never refused');
  const now = status([a.key])[a.key];
  assert.deepEqual([now.state, now.to], ['sent', a.phones[1]]);
}));
test('an answer lost on the way to the next number, and Meta reports it while nobody is listening: settled, not sent again', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()] });
  await send(a);
  g.tell('failed', UNDELIVERABLE);
  g.to = { throws: lost() };
  await moveOn();
  report(`wamid.LATE${++ids}`, 'delivered', { biz_opaque_callback_data: g.sent()[1].biz_opaque_callback_data }, { heard: false });
  past(a.key, 11 * MINUTE);
  g.to = 'silent';
  await moveOn();
  assert.equal(g.sent().length, 2);
  const row = db.prepare('SELECT state, to_phone FROM order_dispatch WHERE key = ?').get(a.key);
  assert.deepEqual([row.state, row.to_phone], ['sent', a.phones[1]], 'settled by the look itself, before anyone asks');
  assert.equal(status([a.key])[a.key].delivered, true);
}));
test('refused later for the account: not the next number, and the same message may go once it is put right', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()] });
  await send(a);
  g.tell('failed', failedWith(131042, 'Business eligibility payment issue', 'Message failed to send because there were one or more errors related to your payment method.'));
  await moveOn();
  const r = status([a.key])[a.key];
  assert.deepEqual([r.state, r.again, r.numbers, g.sent().length], ['failed', true, false, 1]);
  assert.ok(r.words.includes('"Business eligibility payment issue: Message failed to send because there were one or more errors related to your payment method"'), r.words);
  g.to = 'taken';
  assert.equal((await send(a)).to, a.phones[0]);
}));
test('refused later: a slow look and a quick one at the same time still send one message each', () => withMeta({ to: 'silent' }, async g => {
  const slow = await ask({ phones: [number(), number()] }), quick = await ask({ phones: [number(), number()] });
  for (const a of [slow, quick]) { await send(a); g.tell('failed', UNDELIVERABLE); }
  g.to = { [slow.phones[1]]: { slow: 250 }, [quick.phones[1]]: 'taken' };
  await Promise.all([moveOn(), moveOn()]);
  assert.deepEqual(g.sent().slice(2).map(m => m.to).sort(), [slow.phones[1], quick.phones[1]].sort());
}));
test('refused at night: the next number waits for the morning', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask({ phones: [number(), number()] });
  await send(a);
  g.tell('failed', UNDELIVERABLE);
  QUIET.on = true;
  try {
    await moveOn(Date.parse('2026-12-17T20:00:00Z'));       // 1:30 at night in India
    assert.equal(g.sent().length, 1);
    await moveOn(Date.parse('2026-12-18T04:00:00Z'));       // 9:30 in the morning
    assert.equal(g.sent().length, 2);
  } finally { QUIET.on = false; }
}));
test('refused at night, and no other number: it has failed at once, for the number or for the account, as nothing has to be sent', () => withMeta({ to: 'silent' }, async g => {
  const night = Date.parse('2026-12-17T20:00:00Z');         // 1:30 at night in India
  QUIET.on = true;
  try {
    for (const [says, again, numbers, words] of [[UNDELIVERABLE, 0, true, /^xxxxxx\d{4}: Meta error 131026, "Message undeliverable"\.$/],
      [failedWith(131042, 'Business eligibility payment issue'), 1, false, /^The WhatsApp account cannot send now\. Meta error 131042, "Business eligibility payment issue"\.$/]]) {
      const a = await ask();
      await send(a);
      const sent = g.sent().length;
      g.tell('failed', says);
      await moveOn(night);
      const row = db.prepare('SELECT state, again FROM order_dispatch WHERE key = ?').get(a.key);
      assert.deepEqual([row.state, row.again, g.sent().length], ['failed', again, sent], 'by the look itself, before anyone asks');
      const now = status([a.key])[a.key];
      assert.deepEqual([now.state, now.again, now.numbers], ['failed', !!again, numbers]);
      assert.match(now.words, words);
    }
  } finally { QUIET.on = false; }
}));
test('status: delivered and read are told, a key nobody sent is left out', () => withMeta({}, async g => {
  const a = await ask(), b = await ask();
  await send(a);
  const { tell } = g;
  await send(b);
  tell('delivered');
  const all = status([a.key, b.key, 'slip:none']);
  assert.deepEqual(Object.keys(all), [a.key, b.key]);
  assert.deepEqual(who(all[a.key]), { state: 'sent', to: a.phones[0], delivered: true, words: '' });
  assert.deepEqual(who(all[b.key]), { state: 'sent', to: b.phones[0], delivered: false, words: '' });
  tell('read');
  assert.equal(status([a.key])[a.key].delivered, true);
}));
test('status: how far it got and when, each time kept when the next one comes', () => withMeta({ to: 'silent' }, async g => {
  const from = Date.now(), second = n => Math.floor(from / 1000) + n, iso = n => new Date(second(n) * 1000).toISOString();
  const a = await ask(), now = () => status([a.key])[a.key];
  const { sentAt, ...rest } = await send(a);
  assert.deepEqual(rest, { state: 'sent', to: a.phones[0], delivered: false, words: '', status: 'sent', deliveredAt: null, readAt: null }, 'Meta took it and has said nothing yet');
  assert.ok(Date.parse(sentAt) >= from && Date.parse(sentAt) <= Date.now() && new Date(sentAt).toISOString() === sentAt, sentAt);
  g.tell('sent', { timestamp: String(second(1)) });
  assert.deepEqual(now(), { ...rest, sentAt }, 'it was sent when Meta took it');
  g.tell('delivered', { timestamp: String(second(5)) });
  assert.deepEqual(now(), { ...rest, delivered: true, status: 'delivered', sentAt, deliveredAt: iso(5) });
  g.tell('read', { timestamp: String(second(90)) });
  const read = { ...rest, delivered: true, status: 'read', sentAt, deliveredAt: iso(5), readAt: iso(90) };
  assert.deepEqual(now(), read, 'read later, delivered when it was');
  g.tell('delivered', { timestamp: String(second(6)) });
  assert.deepEqual(now(), read, 'a report brought twice, or late, moves nothing');
  assert.deepEqual(await send(a), read, 'the same answer when it is asked by sending again');
}));
test('status: read with no word of its delivery: it was delivered by then', () => withMeta({ to: 'silent' }, async g => {
  const a = await ask();
  await send(a);
  g.tell('read', { timestamp: '1797000000' });
  const { status: st, deliveredAt, readAt } = status([a.key])[a.key];
  assert.deepEqual([st, deliveredAt, readAt], ['read', '2026-12-11T14:40:00.000Z', '2026-12-11T14:40:00.000Z']);
}));
test('status: a message whose answer was lost was sent when Meta was asked, not when its report was read', () => withMeta({ to: { throws: lost() } }, async g => {
  const a = await ask();
  await send(a);
  past(a.key, 5 * MINUTE);
  const asked = db.prepare('SELECT at FROM order_dispatch WHERE key = ?').get(a.key).at;
  report(`wamid.LOST${++ids}`, 'delivered', { biz_opaque_callback_data: g.sent()[0].biz_opaque_callback_data, timestamp: String(Math.ceil(asked / 1000) + 2) });
  const r = status([a.key])[a.key];
  assert.equal(r.sentAt, new Date(asked).toISOString());
  assert.ok(r.sentAt < r.deliveredAt, 'as proof, sent after delivered would be worth nothing');
}));
test('status: Meta has it and the chat could not be written: sent, at the time this add-on noted', () => withMeta({}, async g => {
  const a = await ask();
  db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON main.messages BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  try { await send(a); } finally { db.exec('DROP TRIGGER full'); }
  const { at } = db.prepare('SELECT at FROM order_dispatch WHERE key = ?').get(a.key);
  assert.deepEqual(status([a.key])[a.key], { state: 'sent', to: a.phones[0], delivered: false, words: '', status: 'sent', sentAt: new Date(at).toISOString(), deliveredAt: null, readAt: null });
  assert.equal(g.sent().length, 1);
}));

// ── The PDF of a message, from Meta (history.js) ──────────────────────────────────────────────────────────────────
const DAY = 24 * 60 * MINUTE;

test('settings: each one this folder reads stands in its README and, with no value, in the app\'s .env.example', () => {
  const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const code = fs.readdirSync(__dirname).filter(f => f.endsWith('.js') && f !== 'test.js').map(read).join('\n') + read('../index.js');
  const used = [...new Set(code.match(/\bORDER_DISPATCH_[A-Z_]+/g))];
  assert.ok(used.includes('ORDER_DISPATCH_KEY') && used.includes('ORDER_DISPATCH_BUSINESS'));
  for (const name of used) {
    assert.match(read('README.md'), new RegExp(`\\b${name}\\b`), `${name}: the README is the whole documentation of an add-on`);
    assert.match(read('../../.env.example'), new RegExp(`^${name}=$`, 'm'), `${name}: a new install is set up from this file`);
  }
});
test('chat: the message in the customer\'s chat opens its PDF for the 30 days Meta keeps it', () => withMeta({}, async () => {
  const a = await ask(), { to } = await send(a);
  const file = () => inbox.thread(to).messages.at(-1).file;
  assert.deepEqual(file(), { name: 'Invoice 7002.pdf', href: `/api/order-dispatch/pdf?key=${encodeURIComponent(a.key)}` });
  past(a.key, 31 * DAY);
  assert.equal(file(), null, 'no link that can only fail');
}));

// ── Submitting the templates to Meta (submit.js) ──────────────────────────────────────────────────────────────────
const { look, submit } = require('./submit');
const OWN = { business: 'ACME', contact: 'For any query, call us on 12345.' };

test('submit: run as a script beside the app, it does not look at the app\'s own campaign template', () => {
  // Looking that template up reads its category at Meta, and a category that differs is saved with the app's state: from a
  // second process that never loaded the state, that would write the app's saved campaign over. So the script blanks the name.
  const { spawnSync } = require('node:child_process');
  const tell = 'data:text/javascript,process.on("exit",()=>process.stdout.write("TEMPLATE_NAME="+JSON.stringify(process.env.TEMPLATE_NAME)))';
  const r = spawnSync(process.execPath, ['--import', tell, path.join(__dirname, 'submit.js'), '--nothing-of-this-name'],
    { env: { ...process.env, TEMPLATE_NAME: 'the_apps_own_template' }, encoding: 'utf8' });
  assert.equal(r.status, 1, 'a flag it does not know stops it before it asks Meta anything');
  assert.match(r.stderr, /There is no --nothing-of-this-name here/);
  assert.equal(r.stdout, 'TEMPLATE_NAME=""');
});

test('submit: only the templates Meta does not have go, as Utility with a sample PDF and the business\'s own words', () => withMeta({ templates: { dispatched_with_invoice: 'APPROVED', dispatched_by_vehicle: 'PENDING' } }, async g => {
  assert.deepEqual(await look(OWN), { dispatched_with_invoice: 'APPROVED', dispatched_with_invoice_and_bilty: null, dispatched_by_vehicle: 'PENDING', collected_at_counter: null });
  assert.equal(g.created.length, 0, 'looking submits nothing');
  assert.deepEqual(await submit(OWN), { dispatched_with_invoice_and_bilty: 'PENDING', collected_at_counter: 'PENDING' });
  assert.deepEqual(g.created.map(t => [t.name, t.category, t.language]), [['dispatched_with_invoice_and_bilty', 'UTILITY', 'en'], ['collected_at_counter', 'UTILITY', 'en']]);
  for (const t of g.created) {
    const [header, body, ...more] = t.components;
    assert.equal(more.length, 0, 'no button and no footer: a message about an order');
    assert.deepEqual([header.type, header.format, header.example.header_handle], ['HEADER', 'DOCUMENT', ['h:sample']]);
    assert.ok(body.text.endsWith('For any query, call us on 12345.\n\nThank you,\nACME') && !/\{[a-z]/.test(body.text), body.text);
    assert.deepEqual(body.example.body_text[0], TEMPLATES[t.name].samples);
  }
  assert.equal(await pagesOf(g.sample), 2, 'the sample Meta reviews has an invoice and a bilty, as the real one');
}));
test('submit: one by its name, and none without the business\'s name and contact line', () => withMeta({ templates: {} }, async g => {
  assert.deepEqual(await submit(OWN, ['collected_at_counter']), { collected_at_counter: 'PENDING' });
  await assert.rejects(submit({ business: 'ACME', contact: '' }), /ORDER_DISPATCH_CONTACT/);
  await assert.rejects(submit({ business: '', contact: 'x' }), /ORDER_DISPATCH_BUSINESS/);
  await assert.rejects(submit(OWN, ['something_else']), /no template "something_else"/);
  assert.equal(g.created.length, 1);
}));
test('submit: what Meta refuses is told in Meta\'s words', () => withMeta({ templates: {} }, async g => {
  g.refuses = { code: 100, message: 'Invalid parameter', error_user_msg: 'New English content can\'t be added while the existing English content is being deleted.' };
  await assert.rejects(submit(OWN, ['collected_at_counter']), /collected_at_counter: Meta error 100, "New English content can't be added while the existing English content is being deleted"/);
}));

// ── Over HTTP, on the whole app ───────────────────────────────────────────────────────────────────────────────────
const http = require('node:http');
const { app } = require('../../server');
const integrations = require('..');
const auth = require('../../src/middleware/auth');

// The app on a real port; calls to Meta answered by the stand-in, the test's own passed through.
const online = (opts, fn) => withMeta(opts, async g => {
  const toMeta = global.fetch, real = online.real;
  global.fetch = (url, o) => (String(url).startsWith('http://127.0.0.1') ? real(url, o) : toMeta(url, o));
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`, g); } finally { s.closeAllConnections(); s.close(); }
});
online.real = global.fetch;
const form = (dispatch, files = {}) => {
  const f = new FormData();
  if (dispatch !== undefined) f.set('dispatch', typeof dispatch === 'string' ? dispatch : JSON.stringify(dispatch));
  for (const [name, list] of Object.entries(files)) for (const b of list) f.append(name, new Blob([b]), 'file');
  return f;
};
const withKey = key => (key ? { Authorization: `Bearer ${key}` } : {});
const post = (base, body, key = KEY, more = {}) => fetch(`${base}/api/order-dispatch/send`, { method: 'POST', headers: { ...withKey(key), ...more }, body });
const wish = (over = {}) => ({ key: `slip:${++slips}`, phones: [number()], ...facts(), ...over });
const signedIn = () => ({ Cookie: `${auth.SESSION_COOKIE}=${auth.createSession({ label: 'test' })}` });

test('http: a good request goes out, its files in one PDF, and the status of its key can be asked', () => online({}, async (base, g) => {
  const w = wish();
  const r = await post(base, form(w, { invoice: [await pdfOf(1)], proof: [await jpeg(), await pdfOf(2)] }));
  assert.deepEqual([r.status, who(await r.json())], [200, { state: 'sent', to: w.phones[0], delivered: false, words: '' }]);
  assert.equal(await pagesOf((await g.uploads())[0]), 4);
  assert.equal(paramsOf(g.sent()[0])[3], '9,390.00');
  g.tell('delivered');
  const s = await fetch(`${base}/api/order-dispatch/status`, { method: 'POST', headers: { ...withKey(KEY), 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: [w.key, 'slip:none'] }) });
  const { messages } = await s.json();
  assert.deepEqual([s.status, Object.keys(messages), who(messages[w.key])], [200, [w.key], { state: 'sent', to: w.phones[0], delivered: true, words: '' }]);
  assert.deepEqual([messages[w.key].status, typeof messages[w.key].sentAt, typeof messages[w.key].deliveredAt, messages[w.key].readAt], ['delivered', 'string', 'string', null]);
}));
test('http: a proof the other app could not fetch comes as an empty file, and is told as left out', () => online({}, async (base, g) => {
  const r = await post(base, form(wish(), { invoice: [await pdfOf(1)], proof: [await jpeg(), Buffer.alloc(0)] }));
  assert.deepEqual([r.status, (await r.json()).words], [200, '1 of the 2 proof files could not be opened and was left out.']);
  assert.equal(await pagesOf((await g.uploads())[0]), 2);
}));
test('http: without the key nothing is answered, and the body is not read', () => online({}, async (base, g) => {
  for (const key of [null, 'x'.repeat(64), `${KEY}x`]) {
    for (const r of [await post(base, form(wish(), { invoice: [await pdfOf(1)] }), key), await fetch(`${base}/api/order-dispatch/ping`, { headers: withKey(key) }),
      await fetch(`${base}/api/order-dispatch/status`, { method: 'POST', headers: { ...withKey(key), 'Content-Type': 'application/json' }, body: '{"keys":[]}' })])
      assert.deepEqual([r.status, await r.json()], [401, { error: 'Wrong or missing key.' }]);
  }
  assert.equal((await post(base, form(wish(), {}), KEY, { Cookie: 'x=y' })).status, 400, 'with it, the request is looked at');
  assert.equal(g.calls.length, 0);
}));
test('http: a request that cannot be sent is refused with words that say what is wrong with it', () => online({}, async (base, g) => {
  const pdf = await pdfOf(1), photo = await jpeg(), files = { invoice: [pdf] };
  const cases = [
    [form(undefined, files), /field dispatch is missing/], [form('{no', files), /not valid JSON/], [form('[1]', files), /JSON object/],
    [form(wish({ key: '' }), files), /^key /], [form(wish({ key: 'a b' }), files), /^key /], [form(wish({ key: 'k'.repeat(101) }), files), /^key /],
    [form(wish({ phones: '98' }), files), /^phones /], [form(wish({ phones: [5] }), files), /^phones /], [form(wish({ phones: Array(11).fill('9000000001') }), files), /^phones /],
    [form(wish({ way: 'drone' }), files), /^way /], [form(wish({ amount: '5' }), files), /^amount /], [form(wish({ customer: 5 }), files), /^customer /],
    [form(wish({ customer: 'x'.repeat(301) }), files), /^customer /], [form(wish({ dispatchedAt: 'yesterday' }), files), /^dispatchedAt /],
    [form(wish(), {}), /file invoice is missing/], [form(wish(), { invoice: [pdf, pdf] }), /one invoice/], [form(wish(), { invoice: [pdf], proof: [photo, photo, photo, photo] }), /at most 3/],
    [form(wish(), { invoice: [pdf], other: [photo] }), /"other"/],
  ];
  for (const [body, words] of cases) {
    const r = await post(base, body), { error } = await r.json();
    assert.equal(r.status, 400, `${words}: ${error}`);
    assert.match(error, words);
  }
  const json = await post(base, JSON.stringify(wish()), KEY, { 'Content-Type': 'application/json' });
  assert.deepEqual([json.status, /multipart/.test((await json.json()).error)], [400, true]);
  const big = await post(base, form(wish(), { invoice: [Buffer.concat([pdf, Buffer.alloc(10 * 1024 * 1024)])] }));
  assert.deepEqual([big.status, (await big.json()).error], [413, 'A file is larger than 10 MB. Send a smaller one.']);
  for (const keys of [null, 'x', [5], Array(101).fill('a')]) {
    const r = await fetch(`${base}/api/order-dispatch/status`, { method: 'POST', headers: { ...withKey(KEY), 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }) });
    assert.deepEqual([r.status, /^keys /.test((await r.json()).error)], [400, true]);
  }
  assert.equal(g.calls.length, 0);
}));
test('http: ping names the number it sends from and how each template stands', () => online({ templates: { dispatched_with_invoice: 'APPROVED', dispatched_by_vehicle: 'PENDING', hello_world: 'APPROVED' } }, async base => {
  const r = await fetch(`${base}/api/order-dispatch/ping`, { headers: withKey(KEY) });
  assert.deepEqual([r.status, await r.json()], [200, { phone: '+91 00000 00000', name: 'ACME', status: 'CONNECTED',
    templates: { dispatched_with_invoice: 'APPROVED', dispatched_with_invoice_and_bilty: null, dispatched_by_vehicle: 'PENDING', collected_at_counter: null } }]);
}));
test('http: the list of messages needs the dashboard password, not the other app\'s key', () => online({ to: 'silent' }, async (base, g) => {
  const page = await fetch(`${base}/order-dispatch`);
  assert.deepEqual([page.status, /Dispatch messages/.test(await page.text())], [200, true], 'the page itself holds nothing');
  assert.equal((await fetch(`${base}/api/order-dispatch/messages`, { headers: withKey(KEY) })).status, 401);
  const a = wish({ customer: 'SARAH STORES', invoiceNo: '8123', phones: [number(), number()] }), b = wish({ customer: 'OTHER' });
  await post(base, form(a, { invoice: [await pdfOf(1)], proof: [await jpeg()] }));
  g.tell('failed', UNDELIVERABLE);
  await moveOn();
  g.tell('read');
  await post(base, form(b, { invoice: [Buffer.from('hello')] }));
  const ask = async q => (await fetch(`${base}/api/order-dispatch/messages?${new URLSearchParams(q)}`, { headers: signedIn() })).json();
  const list = async q => (await ask(q)).messages;
  const [m, ...rest] = await list({ q: 'sarah st' });
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...m, at: 0, statusAt: 0 }, { key: a.key, customer: 'SARAH STORES', invoiceNo: '8123', at: 0, state: 'sent', to: a.phones[1], status: 'read', statusAt: 0,
    words: `${masked(a.phones[0])}: Meta error 131026, "Message undeliverable".`, tried: [{ to: a.phones[0], error: 'Meta error 131026, "Message undeliverable"' }],
    text: m.text, filename: 'Invoice 8123 with bilty.pdf', pdf: true });
  assert.match(m.text, /^Dear SARAH STORES,/);
  assert.deepEqual((await list({ q: '8123' })).map(x => x.key), [a.key], 'by the invoice number');
  assert.deepEqual((await list({ q: a.phones[0].slice(2) })).map(x => x.key), [a.key], 'by a number, also one that was refused');
  assert.deepEqual((await list({ q: '100%' })), [], 'a sign of the database\'s own is just a sign');
  const unsent = await list({ unsent: '1' });
  assert.ok(unsent.some(x => x.key === b.key && x.state === 'failed' && x.pdf === false) && !unsent.some(x => x.key === a.key));
  const seen = [];
  for (let before = ''; before !== null;) { const page = await ask({ before, limit: 7 }); seen.push(...page.messages.map(x => x.key)); before = page.older; }
  assert.deepEqual([seen[0], seen[1]], [b.key, a.key], 'the newest first');
  const all = db.prepare('SELECT count(*) AS n FROM order_dispatch').get().n;
  assert.deepEqual([seen.length, new Set(seen).size], [all, all], 'page by page, every message once');
}));
test('http: the very PDF the customer got can be opened while Meta keeps it', () => online({}, async (base, g) => {
  const w = wish();
  await post(base, form(w, { invoice: [await pdfOf(1)], proof: [await jpeg()] }));
  g.kept = (await g.uploads())[0];
  const get = (key, headers = signedIn()) => fetch(`${base}/api/order-dispatch/pdf?${new URLSearchParams({ key })}`, { headers });
  const r = await get(w.key);
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('content-disposition')], [200, 'application/pdf', `inline; filename="Invoice 7002 with bilty.pdf"; filename*=UTF-8''Invoice%207002%20with%20bilty.pdf`]);
  // A file that came from another system opens in a tab that can run nothing, as the app's own media does.
  assert.equal(r.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(g.kept));
  // The other app shows it to its own people, so its key opens it too: the same file, in the same closed tab.
  const byKey = await get(w.key, withKey(KEY)), heads = x => ['content-type', 'content-disposition', 'content-security-policy'].map(h => x.headers.get(h));
  assert.deepEqual([byKey.status, heads(byKey)], [200, heads(r)]);
  assert.ok(Buffer.from(await byKey.arrayBuffer()).equals(g.kept));
  for (const key of [null, 'x'.repeat(64), `${KEY}x`]) assert.equal((await get(w.key, withKey(key))).status, 401, 'neither the key nor the password');
  g.kept = null;
  const gone = await get(w.key);
  assert.deepEqual([gone.status, /keeps a file for 30 days/.test((await gone.json()).error)], [404, true]);
  // Not at this moment is another answer than gone for good: the other app may ask again.
  for (const [now, words] of [[{ error: { code: 190, message: 'The access token has expired.' } }, /at this moment.*190.*expired/], [noDns(), /at this moment.*could not be reached/]]) {
    g.kept = now;
    const later = await get(w.key);
    assert.deepEqual([later.status, words.test((await later.json()).error)], [502, true], String(words));
  }
  assert.equal((await get('slip:none')).status, 404);
}));

// ── Switched on by its key, and never in the way of the app ───────────────────────────────────────────────────────
test('mount: without its key, or with a short one, the add-on is not there; one that cannot load does not stop the app', () => {
  const { S } = require('../../src/state');
  const used = [], fake = { use: (...x) => used.push(x), get: (...x) => used.push(x) }, saved = process.env.ORDER_DISPATCH_KEY;
  const lastWords = () => S.logs.at(-1)?.msg ?? '';
  try {
    delete process.env.ORDER_DISPATCH_KEY;
    integrations.mount(fake);
    assert.equal(used.length, 0);
    process.env.ORDER_DISPATCH_KEY = 'k'.repeat(31);
    integrations.mount(fake);
    assert.equal(used.length, 0);
    assert.match(lastWords(), /order-dispatch is off: ORDER_DISPATCH_KEY must be 32 characters or more/);
    process.env.ORDER_DISPATCH_KEY = KEY;
    integrations.mount(fake, { 'not-there': 'ORDER_DISPATCH_KEY' });
    assert.equal(used.length, 0);
    assert.match(lastWords(), /not-there did not start.*npm ci --omit=dev --prefix integrations\/not-there/);
  } finally { process.env.ORDER_DISPATCH_KEY = saved; }
});

// ── Run them one after another ────────────────────────────────────────────────────────────────────────────────────
(async () => {
  let passed = 0, failed = 0;
  for (const { name, fn } of tests) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${String(e?.stack || e).split('\n').slice(0, 6).join('\n      ')}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
