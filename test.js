'use strict';
// Every DB-backed test runs against a private in-memory database. This must be
// set before ./server is required, because src/lib/db.js opens on import.
process.env.WA_DB_PATH = ':memory:';

// Uploads go to a throwaway directory for the same reason the database does:
// a test run must never write into the repo.
process.env.WA_UPLOAD_DIR = require('path').join(
  require('os').tmpdir(), `wa-uploads-${process.pid}-${Date.now()}`);

// Inbound customer media saved by these tests goes to a throwaway directory
// too. Same reason, different store: MEDIA_DIR holds what customers sent us.
process.env.WA_MEDIA_DIR = require('path').join(
  require('os').tmpdir(), `wa-media-${process.pid}-${Date.now()}`);

// Runtime state — campaign.json, warmup.json, opt-outs.json, inbox.json,
// msg-index.json — goes to a throwaway directory too, for the same reason as
// the two stores above. WA_DATA_DIR used to be blanked below (Object.assign),
// which falls back to ROOT (src/config.js): every run of this suite left a
// live campaign.json in the checkout, and running it in the owner's real
// checkout would silently overwrite their actual campaign state. Unlike the
// two stores above, store.js's writeJSON does not mkdir its target, and
// several tests below write FILES.campaign/warmup directly — so the
// directory has to exist before ./server (and its config) loads.
process.env.WA_DATA_DIR = require('path').join(
  require('os').tmpdir(), `wa-data-${process.pid}-${Date.now()}`);
require('fs').mkdirSync(process.env.WA_DATA_DIR, { recursive: true });

// The free-space floor defaults to 2 GB, which makes every media test a
// referendum on how full the developer's laptop is. The floor is exercised
// deliberately, in its own test, by raising it — so the default here is zero.
process.env.WA_MEDIA_MIN_FREE_BYTES = '0';

// The loop refuses to send between 23:00 and 05:00 IST. The tests that drive the
// real loop would otherwise park until morning for anyone running them at night,
// which is a suite that passes or hangs depending on the wall clock. The gate's
// own arithmetic is tested directly, against fixed timestamps, further down.
process.env.WA_QUIET_HOURS = '0';

// Hermetic credentials. dotenv never overrides a variable that is already set —
// not even one set to '' — so these win over whatever .env sits in the checkout.
// The suite used to pass only on a machine whose .env held a live token: five
// tests failed anywhere else (a fresh clone, a worktree, CI), and a test that
// ever forgot to stub fetch would have spent that token on the real Graph API.
// The fakes are just enough to get past "credentials not configured" to the
// behaviour under test; everything secret is blanked, as on a clean install.
Object.assign(process.env, {
  ACCESS_TOKEN: 'test-token', PHONE_NUMBER_ID: 'test-phone',
  WABA_ID: '', BUSINESS_ID: '', APP_ID: '', APP_SECRET: '', APP_PASSWORD: '',
  WEBHOOK_VERIFY_TOKEN: '', CLAMAV_ADDRESS: '', FRONTEND_URL: '',
  BIND_HOST: '', RENDER: '', ORDER_DISPATCH_KEY: '', SIGN_IN_CODE_KEY: '',
  WA_MEDIA_AUTOSAVE: '', WA_MEDIA_RETENTION_DAYS: '',
});

// Dozens of tests below (and server.js's own singleton, required next) spin up
// a real HTTP server with http.createServer(...).listen(0, …) and tear it down
// with a bare server.close(). Two separate ways that lets a LATER test's
// listen(0) inherit a connection an EARLIER, already-closed server's client
// (Node's global fetch, i.e. undici) still considers good, once the OS
// recycles the ephemeral port — with ~20 such servers created and closed
// across one `npm test` run, that recycling happens often enough to matter:
//
// 1. server.close() stops accepting NEW connections but leaves already-open
//    (idle keep-alive) sockets running until the OTHER side gives them up.
//    closeAllConnections() (Node >=18.2, within this app's >=22.5 floor)
//    forces every socket a server holds shut immediately on close, so there
//    is nothing already-open left for a later test to find.
// 2. Even with (1), undici still POOLS a keep-alive connection the moment a
//    response finishes without saying otherwise — so a socket opened and
//    used by test A can sit in the pool, unused but not yet closed, for the
//    entire gap until test A's teardown runs. A later test B whose server
//    happens to reuse that port before undici has noticed the old socket is
//    gone can have its fetch() reuse it, landing on whatever test A's server
//    (or nothing at all) answers with instead of test B's own server — this
//    is what produced a real 200 where a password-gated route must answer
//    401, on a test that has nothing to do with authentication itself.
//    Telling every response `Connection: close` (Node caps 'connection' on
//    the REQUEST as a forbidden fetch header, so this has to be the SERVER's
//    response header) stops undici from ever pooling the socket in the first
//    place — closing (2) at the source rather than racing to clean up after
//    it like (1) does.
//
// Patched once here, on the http module every createServer call below shares
// — rather than editing every one of the dozens of individual test-server
// call sites — and covers server.js's own singleton (required next; torn down
// via io.close(), which closes this same instance) for free, installed before
// requiring ./server for exactly that reason.
{
  const http = require('http');
  const realCreateServer = http.createServer.bind(http);
  http.createServer = (...args) => {
    // http.createServer([options], [requestListener]) — every call site below
    // passes exactly one function (an Express app or a raw handler). Popped
    // off and re-attached as a SECOND 'request' listener, after our own: both
    // fire for every request (http.Server's requestListener is just its first
    // 'request' listener), in registration order, so ours setting the header
    // always runs before the real handler has a chance to already have sent
    // one — a route that answers synchronously will otherwise have flushed
    // its headers before a listener added after it could touch them.
    const listener = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const srv = realCreateServer(...args);
    srv.on('request', (req, res) => res.setHeader('Connection', 'close'));
    if (listener) srv.on('request', listener);
    // listen(0) with no host binds the WILDCARD address (`::`/`0.0.0.0`).
    // On BSD/Darwin a DIFFERENT process's bind to the SPECIFIC address
    // 127.0.0.1:P is allowed to coexist with our wildcard bind on the same
    // port P, and an incoming connection to 127.0.0.1:P is routed to the
    // MORE SPECIFIC socket — not ours, even though our own listen(0)
    // succeeded and .address().port says P. That is how a request this
    // suite sends to its own freshly-bound port came back "Healthy" or
    // "404 page not found": an unrelated local process (an IDE language
    // server, confirmed with lsof/curl — see flake-report.md) already held
    // 127.0.0.1 specifically on that port. Binding 127.0.0.1 ourselves
    // removes the ambiguity: the OS can never hand listen(0) a port already
    // held specifically on 127.0.0.1, so fetch()'s 127.0.0.1:P always
    // reaches this server. Only the exact `listen(0, …)` shape the call
    // sites below use is rewritten, to (0, '127.0.0.1', …) — anything that
    // already names a host is left alone.
    const realListen = srv.listen.bind(srv);
    srv.listen = (...listenArgs) => {
      if (listenArgs[0] === 0 && (listenArgs.length === 1 || typeof listenArgs[1] === 'function')) {
        listenArgs.splice(1, 0, '127.0.0.1');
      }
      return realListen(...listenArgs);
    };
    const realClose = srv.close.bind(srv);
    // closeAllConnections() is a no-op when nothing is open, so it is always
    // safe to call before close() rather than only when something might be —
    // defense in depth alongside Connection: close above, not a duplicate of
    // it: this covers a socket that never got to send a response at all (a
    // request still in flight when a test's finally block runs).
    srv.close = (...closeArgs) => { srv.closeAllConnections(); return realClose(...closeArgs); };
    return srv;
  };
}

// Run: node test.js
// ponytail: no framework, no fixtures. Pure functions only — nothing here
// touches the network or the campaign loop.

const assert = require('node:assert/strict');
const {
  slugify, templateVars, sanitizeParam, validateTemplateInput,
  buildTemplatePayload, renderBody, normalizePhone, parseCSV, buildParams, verifySignature, explainError, tierToCap, META_ERRORS, S,
  warmupStep, warmupCap, effectiveCap, todayKey, WARMUP_PLAN, W, graduated, dailyCount,
  sentSince, funnelForRun, startOfIstDay, nextIstMidnight, suppressIfPermanent,
  nextPending, recordRecipientRetry, deferPastQuietHours, USER_PAUSE, progressForRun,
  strandedWork, sweepWebhookEvents, WEBHOOK_RETENTION_DAYS, RATE_LIMIT_RETRIES, SWEEP_EVERY_MS,
  applyStatus, countsForRun, missingParams, resizeParamValues,
  rateFor, billableCount, estimateCost, spentCost, formatMoney,
  isWindowOpen, recordInbound, describeInbound, inboxSummary,
  markRead, inboxThread, inboxSearch, sendReply, sendMedia, CAPTION_LIMIT,
  checkPassword, createSession, validSession, destroySession,
  PRICES,
  nodeVersionOk, openDb, SCHEMA,
  recordEnvelope, markEnvelopeProcessed, unprocessedWebhookCount,
  startRun, recordOutbound, buildRun, recordRecipientSent,
  buildState, app,
  migrateJsonToSql, db,
  MEDIA_KINDS, kindFor, saveUpload, listAssets, getAsset, assetPath, deleteAsset,
  ensureHandle, ensureMediaId, MEDIA_ID_TTL_MS, headerComponent, sendTemplate,
  saveInbound, inboundPath, getInbound, INBOUND_TTL_MS, rescanIfNeeded, sweepMedia,
  keepInbound, discardInbound, sha256Hex,
  classify, sniff, extOf, worst, TIERS,
  scanBuffer, parseReply, scannerConfigured, EICAR,
  BUTTON_LIMITS, saveTemplateRow, getTemplateRow, OPT_OUT_LABEL,
  saveCampaignNow, loadCampaign, resumeIfInterrupted, clearCampaignFile,
  overview, listStored, renameAsset, removeMany,
  contacts,
} = require('./server');

// The log is capped at 500 and drops from the front, so a mark is the last entry itself: an index reads nothing once the log is full.
const logMark = () => S.logs.at(-1);
const logsAfter = mark => S.logs.slice(S.logs.lastIndexOf(mark) + 1);

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};

// The existing `test` helper is synchronous; an async assertion would resolve
// after the summary line printed and its failure would never be counted.
const pending = [];

// Async tests run one at a time. They mutate shared state — CFG fields, the
// single :memory: database, global.fetch — so a concurrent runner lets one
// test's cleanup land in the middle of another's request. Each fn() waits for
// the previous test's assertions AND cleanup to settle.
let chain = Promise.resolve();
const testAsync = (name, fn) => {
  const p = chain.then(() => fn())
    .then(() => { passed++; console.log(`  ok   ${name}`); })
    .catch(e => { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; });
  chain = p;
  pending.push(p);
};

console.log('\nslugify');
test('slugify — lowercases, strips symbols, trims underscores, never returns empty, caps at 512', () => {
  assert.equal(slugify('Diwali Offer 2026'), 'diwali_offer_2026', 'lowercases and underscores spaces');
  assert.equal(slugify('50% off — now!'), '50_off_now', 'strips illegal characters');
  assert.equal(slugify('  hi  '), 'hi', 'trims leading/trailing underscores');
  assert.equal(slugify('!!!'), 'template', 'never returns empty');
  assert.equal(slugify('a'.repeat(600)).length, 512, 'caps at 512 chars');
});

console.log('\ntemplateVars');
test('templateVars — finds, sorts, de-dupes, tolerates spaces, empty on plain text', () => {
  assert.deepEqual(templateVars('Hi {{1}}, welcome'), [1], 'finds a single variable');
  assert.deepEqual(templateVars('{{2}} then {{1}}'), [1, 2], 'finds and sorts multiple');
  assert.deepEqual(templateVars('{{1}} and {{1}}'), [1], 'de-duplicates repeats');
  assert.deepEqual(templateVars('Hi {{ 1 }}'), [1], 'tolerates inner spaces');
  assert.deepEqual(templateVars('no vars here'), [], 'returns empty for plain text');
});

console.log('\nsanitizeParam');
test('sanitizeParam — collapses whitespace, falls back on blank/null, caps at 1024', () => {
  assert.equal(sanitizeParam('a\nb'), 'a b', 'collapses newlines');
  assert.equal(sanitizeParam('a\tb'), 'a b', 'collapses tabs');
  assert.equal(sanitizeParam('a     b'), 'a b', 'collapses 4+ spaces');
  assert.equal(sanitizeParam('   '), 'there', 'falls back on empty');
  assert.equal(sanitizeParam(null), 'there', 'falls back on null');
  assert.equal(sanitizeParam('x'.repeat(2000)).length, 1024, 'caps at 1024 chars');
});

console.log('\nvalidateTemplateInput');
const ok = { displayName: 'Test', bodyText: 'Hi {{1}}, our range is live.', sampleValues: ['Rahul'] };
test('validateTemplateInput — accepts a valid input and names every rejection: name, body, length, gaps, edges, samples, footer, category', () => {
  assert.deepEqual(validateTemplateInput(ok), [], 'accepts a valid input');
  for (const language of ['en', 'hi', 'en_US', 'pt_BR', 'ar', 'fil', 'zh_CN']) {
    assert.deepEqual(validateTemplateInput({ ...ok, language }), [], `${language} is a Meta language code`);
  }
  for (const language of ['hindi', 'en-US', 'EN', 'en_us', '']) {
    assert.match(validateTemplateInput({ ...ok, language }).join(), /language code/, `"${language}" would only fail at Meta, after the operator waited for review`);
  }
  assert.match(validateTemplateInput({ ...ok, displayName: '' })[0], /name is required/, 'requires a name');
  assert.match(validateTemplateInput({ ...ok, bodyText: '' }).join(), /body is required/, 'requires a body');
  assert.match(validateTemplateInput({ ...ok, bodyText: 'x'.repeat(1100), sampleValues: [] }).join(), /max 1024/, 'rejects a body over 1024 chars');
  assert.match(validateTemplateInput({ ...ok, bodyText: 'Hi {{1}} and {{3}} here', sampleValues: ['a', 'b'] }).join(), /no gaps/, 'rejects gaps in variable numbering');
  assert.match(validateTemplateInput({ ...ok, bodyText: '{{1}} welcome aboard' }).join(), /cannot start with a variable/, 'rejects a body starting with a variable');
  assert.match(validateTemplateInput({ ...ok, bodyText: 'Welcome aboard {{1}}' }).join(), /cannot end with a variable/, 'rejects a body ending with a variable');
  assert.match(validateTemplateInput({ ...ok, sampleValues: [] }).join(), /sample value/, 'requires a sample per variable');
  assert.match(validateTemplateInput({ ...ok, footerText: 'x'.repeat(70) }).join(), /max 60/, 'rejects an over-length footer');
  assert.match(validateTemplateInput({ ...ok, footerText: 'From {{1}}' }).join(), /Footer cannot contain variables/, 'rejects variables in the footer');
  assert.match(validateTemplateInput({ ...ok, category: 'PROMO' }).join(), /Unknown category/, 'rejects an unknown category');
});

console.log('\nbuildTemplatePayload');
test('buildTemplatePayload — example block, slug name, footer, opt-out button, MARKETING/en defaults', () => {
  // includes the example block when variables exist
  assert.deepEqual(buildTemplatePayload(ok).components[0].example, { body_text: [['Rahul']] });
  // omits the example block when there are none
  assert.equal(buildTemplatePayload({ displayName: 'Flat', bodyText: 'Same text for all.' }).components[0].example, undefined);
  // slugifies the name
  assert.equal(buildTemplatePayload({ ...ok, displayName: 'My Promo!' }).name, 'my_promo');
  // appends the footer when given
  assert.deepEqual(buildTemplatePayload({ ...ok, footerText: 'Mirror PVC' }).components[1], { type: 'FOOTER', text: 'Mirror PVC' });
  // appends the opt-out button when enabled
  assert.equal(buildTemplatePayload({ ...ok, addOptOut: true }).components.at(-1).buttons[0].text, 'Stop promotions');
  // omits buttons when opt-out is off
  assert.equal(buildTemplatePayload({ ...ok, addOptOut: false }).components.some(c => c.type === 'BUTTONS'), false);
  // defaults to MARKETING/en
  const p = buildTemplatePayload(ok);
  assert.equal(p.category, 'MARKETING');
  assert.equal(p.language, 'en');
});

console.log('\ntemplate headers');
const okBase = { displayName: 'Test', bodyText: 'Hi {{1}}, our range is live.', sampleValues: ['Rahul'] };

test('a TEXT header emits its example block', () => {
  const c = buildTemplatePayload({ ...okBase, headerFormat: 'TEXT', headerText: 'Sale {{1}}', headerSample: 'Diwali' })
    .components.find(x => x.type === 'HEADER');
  assert.equal(c.format, 'TEXT');
  assert.deepEqual(c.example, { header_text: ['Diwali'] });
});

test('a plain TEXT header carries no example block', () => {
  const c = buildTemplatePayload({ ...okBase, headerFormat: 'TEXT', headerText: 'Big news' })
    .components.find(x => x.type === 'HEADER');
  assert.equal(c.text, 'Big news');
  assert.equal(c.example, undefined);
});

test('a document header emits header_handle', () => {
  const c = buildTemplatePayload({ ...okBase, headerFormat: 'DOCUMENT', headerHandle: 'h:TESTHANDLE' })
    .components.find(x => x.type === 'HEADER');
  assert.equal(c.format, 'DOCUMENT');
  assert.deepEqual(c.example, { header_handle: ['h:TESTHANDLE'] });
  assert.equal(c.text, undefined, 'a media header has no text');
});

test('the header is the first component — Meta requires that order', () => {
  const p = buildTemplatePayload({ ...okBase, headerFormat: 'IMAGE', headerHandle: 'h:X' });
  assert.equal(p.components[0].type, 'HEADER');
});

test('validateTemplateInput header rejections — missing file, missing text, over-length, extra variable, unknown format', () => {
  assert.match(validateTemplateInput({ ...okBase, headerFormat: 'IMAGE' }).join(), /choose a file/i, 'rejects a media header with no file chosen');
  assert.match(validateTemplateInput({ ...okBase, headerFormat: 'TEXT' }).join(), /header text/i, 'rejects a TEXT header with no text');
  assert.match(validateTemplateInput({ ...okBase, headerFormat: 'TEXT', headerText: 'x'.repeat(61) }).join(), /max 60/, 'rejects an over-length TEXT header');
  assert.match(validateTemplateInput({ ...okBase, headerFormat: 'TEXT', headerText: '{{1}} {{2}}', headerSample: 'a' }).join(), /one variable/i, 'rejects more than one variable in a TEXT header');
  assert.match(validateTemplateInput({ ...okBase, headerFormat: 'LOCATION' }).join(), /header format/i, 'rejects an unknown header format');
});

console.log('\ntemplate buttons');
const qr  = n => Array.from({ length: n }, (_, i) => ({ type: 'QUICK_REPLY', text: `Reply ${i}` }));
const url = n => Array.from({ length: n }, (_, i) => ({ type: 'URL', text: `Link ${i}`, url: `https://example.com/${i}` }));
const tel = n => Array.from({ length: n }, (_, i) => ({ type: 'PHONE_NUMBER', text: `Call ${i}`, phone_number: '+910000000000' }));

test('validateTemplateInput buttons — accepts a legal mix, enforces per-type ceilings, URL/label/type checks', () => {
  assert.deepEqual(validateTemplateInput({ ...okBase, addOptOut: false, buttons: [...qr(2), ...url(2), ...tel(1)] }), [], 'accepts a legal mix');
  assert.match(validateTemplateInput({ ...okBase, buttons: url(3) }).join(), /at most 2 URL/i, 'rejects 3 URL buttons');
  assert.match(validateTemplateInput({ ...okBase, buttons: tel(2) }).join(), /at most 1 (phone|call)/i, 'rejects 2 phone buttons');
  assert.match(validateTemplateInput({ ...okBase, addOptOut: true, buttons: qr(10) }).join(), /at most 10 quick/i, 'the opt-out button counts toward the 10 quick-reply ceiling');
  assert.match(validateTemplateInput({ ...okBase, buttons: [{ type: 'URL', text: 'Shop' }] }).join(), /needs a URL/i, 'rejects a URL button with no url');
  assert.match(validateTemplateInput({ ...okBase, buttons: [{ type: 'URL', text: 'Shop', url: 'javascript:alert(1)' }] }).join(), /https?:/i, 'rejects a non-http URL');
  assert.match(validateTemplateInput({ ...okBase, buttons: [{ type: 'URL', url: 'https://example.com' }] }).join(), /label/i, 'rejects a button with no label');
  assert.match(validateTemplateInput({ ...okBase, buttons: [{ type: 'COPY_CODE', text: 'x' }] }).join(), /button type/i, 'rejects an unknown button type');
});

test('validateTemplateInput buttons — 10 quick replies are current Meta policy, not the old 3', () => {
  assert.deepEqual(validateTemplateInput({ ...okBase, addOptOut: true, buttons: qr(9) }), [],
    '10 total (the opt-out plus 9 more) must be accepted, not just 3');
});

test('validateTemplateInput buttons — quick replies must sit together, opt-out included', () => {
  const mixed = validateTemplateInput({ ...okBase, addOptOut: true, buttons: [url(1)[0], qr(1)[0]] }).join();
  assert.match(mixed, /sit together/i,
    'the opt-out (index 0) and the operator\'s own QUICK_REPLY (index 2) are split by a URL button — Meta rejects that order');

  assert.deepEqual(
    validateTemplateInput({ ...okBase, addOptOut: true, buttons: [...qr(2), ...url(1)] }),
    [], 'both quick replies are contiguous with the opt-out — grouped, so this is fine');
});

test('the opt-out button is emitted first, before the operator\'s own', () => {
  const b = buildTemplatePayload({ ...okBase, addOptOut: true, buttons: url(1) })
    .components.find(c => c.type === 'BUTTONS').buttons;
  assert.equal(b.length, 2);
  assert.equal(b[0].type, 'QUICK_REPLY');
  assert.equal(b[0].text, OPT_OUT_LABEL);
  assert.equal(b[1].type, 'URL');
  assert.equal(b[1].url,  'https://example.com/0');
});

test('a blank sample slot is caught positionally, not by counting non-blanks elsewhere', () => {
  const errs = validateTemplateInput({ displayName: 'x', bodyText: 'Hi {{1}}', sampleValues: ['', 'Asha'] });
  assert.ok(errs.some(e => /\{\{1\}\}/.test(e)),
    "['', 'Asha'] passed the old count-based check and Meta reviewed the 'there' fallback instead of the operator's word");
});

test('an empty CSV still answers with every key the route destructures', () => {
  // The route destructures `duplicates`; the old two-key early return threw a
  // TypeError AFTER an empty run had already replaced the queue.
  assert.deepEqual(parseCSV(Buffer.from('')), { contacts: [], skipped: [], duplicates: [], headers: [], guessedPhone: null, guessedCountry: 0, shortPlus: 0, excelDecimal: 0, sciNotation: 0 });
});

test('csvField — defuses formulas, strips control chars, quotes, and round-trips', () => {
  const { csvField } = require('./server');
  assert.equal(csvField('Asha Rao'), 'Asha Rao');
  assert.equal(csvField('=HYPERLINK("http://evil","x")'), `"'=HYPERLINK(""http://evil"",""x"")"`,
    'a leading = must get the apostrophe defusal — quoting alone does not stop Excel evaluating it');
  assert.equal(csvField('+91 shop'), "'+91 shop", 'leading + is a formula in Excel too');
  assert.equal(csvField('Doe, John'), '"Doe, John"', 'ordinary RFC 4180 quoting still applies');
  assert.equal(csvField('a\nb'), 'a b',
    'newlines become spaces — parseCSV has no multi-line fields, so the export must never emit one');
  // The whole point: what the export writes, the parser reads back as one row.
  const out = ['Name,Mobile Phone', `${csvField('Doe, John')},+919000000031`, `${csvField('=SUM(1)')},+919000000032`].join('\r\n');
  const back = parseCSV(Buffer.from(out));
  assert.equal(back.contacts.length, 2, 'every exported row survives the round trip');
  assert.equal(back.contacts[0].name, 'Doe, John');
});

testAsync('an empty template name never matches the whole WABA', async () => {
  // fetchTemplates('') omits the &name= filter and lists every template, so
  // adoptTemplate('') used to adopt the first one's body and status under a
  // name nobody chose — enough to start a run that fails for every contact.
  const { validateTemplate } = require('./server');
  assert.deepEqual(await validateTemplate(''),   { found: false, name: '' });
  assert.deepEqual(await validateTemplate('  '), { found: false, name: '  ' });
});

console.log('\nfetchTemplates — pagination');
{
  const { fetchTemplates } = require('./server');
  testAsync('follows paging.next so a large WABA is not silently truncated', async () => {
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId;
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-paging';
    const real = global.fetch;
    const urls = [];
    global.fetch = async url => {
      urls.push(String(url));
      return urls.length === 1
        ? { ok: true, status: 200, json: async () => ({
            data: [{ name: 'a', status: 'APPROVED', category: 'MARKETING', language: 'en' }],
            paging: { next: 'https://graph.facebook.com/v23.0/test-waba-paging/message_templates?after=CURSOR' },
          }) }
        : { ok: true, status: 200, json: async () => ({
            data: [{ name: 'b', status: 'APPROVED', category: 'MARKETING', language: 'en' }],
          }) };
    };
    try {
      const r = await fetchTemplates();
      assert.equal(urls.length, 2, 'a second page must be fetched');
      assert.equal(urls[1], 'https://graph.facebook.com/v23.0/test-waba-paging/message_templates?after=CURSOR',
        'the second call must follow paging.next, not repeat the first page');
      assert.deepEqual(r.templates.map(t => t.name), ['a', 'b'], "both pages' templates must be returned, not just the first");
    } finally { global.fetch = real; CFG.accessToken = savedToken; CFG.wabaId = savedWaba; }
  });

  // Without a signal, fetch waits on undici's own ~5-minute timers — a wedged
  // connection here would hold up the templates picker or a delete for minutes.
  testAsync('fetchTemplates carries graphMs on every page', async () => {
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId;
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-timeout';
    const { TIMEOUTS } = require('./src/config');
    const realTimeout = AbortSignal.timeout;
    const seen = [];
    AbortSignal.timeout = ms => { seen.push(ms); return realTimeout(ms); };
    const real = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) });
    try {
      await fetchTemplates();
      assert.deepEqual(seen, [TIMEOUTS.graphMs]);
    } finally { AbortSignal.timeout = realTimeout; global.fetch = real; CFG.accessToken = savedToken; CFG.wabaId = savedWaba; }
  });

  testAsync('deleteTemplate carries graphMs', async () => {
    const { deleteTemplate } = require('./server');
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId;
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-del-timeout';
    const { TIMEOUTS } = require('./src/config');
    const realTimeout = AbortSignal.timeout;
    const seen = [];
    AbortSignal.timeout = ms => { seen.push(ms); return realTimeout(ms); };
    const real = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true }) });
    try {
      await deleteTemplate('some_template');
      assert.deepEqual(seen, [TIMEOUTS.graphMs]);
    } finally { AbortSignal.timeout = realTimeout; global.fetch = real; CFG.accessToken = savedToken; CFG.wabaId = savedWaba; }
  });
}

console.log('\nB18 — template category and quality, and account bans, are acted on or said out loud');
{
  const { processEnvelope } = require('./src/services/ingest');
  const { istDateTime } = require('./src/lib/schedule');
  const { CFG } = require('./src/config');   // the file's own CFG is declared further down, and these tests run now
  const send = (field, value, id = CFG.wabaId || '') =>
    processEnvelope({ object: 'whatsapp_business_account', entry: [{ id, time: 1765100000, changes: [{ field, value }] }] });
  const said = fn => { const mark = logMark(); fn(); return logsAfter(mark); };
  const adopt = (name, language, category) => {
    const saved = { n: S.config.templateName, l: S.config.templateLanguage, c: S.config.templateCategory };
    Object.assign(S.config, { templateName: name, templateLanguage: language, templateCategory: category });
    return () => Object.assign(S.config, { templateName: saved.n, templateLanguage: saved.l, templateCategory: saved.c });
  };

  test('a finished recategorisation of the template being sent moves the cost category and says so', () => {
    const name = `b18_cat_${Date.now().toString(36)}`;   // no long digit run: the log masks those as phone numbers
    saveTemplateRow({ name, displayName: 'B18', language: 'en_US', category: 'UTILITY', headerFormat: null,
                      headerText: null, headerAssetId: null, bodyText: 'Hi {{1}}', varCount: 1 });
    const restore = adopt(name, 'en_US', 'UTILITY');
    const savedWaba = CFG.wabaId; CFG.wabaId = 'b18-ours';
    try {
      const lines = said(() => send('template_category_update', { message_template_id: 1, message_template_name: name,
        message_template_language: 'en-US', previous_category: 'UTILITY', new_category: 'MARKETING' }, 'b18-ours'));
      assert.equal(S.config.templateCategory, 'MARKETING', 'Meta now bills it as marketing, so the estimate and the MM API routing must follow');
      assert.equal(getTemplateRow(name, 'en_US').category, 'MARKETING');
      assert.ok(lines.some(l => l.level === 'warn' && /UTILITY.*MARKETING/.test(l.msg) && l.msg.includes(name)), 'the operator is told, with both categories');
    } finally { restore(); CFG.wabaId = savedWaba; }
  });

  test('a recategorisation from an account this server cannot confirm is said, never applied', () => {
    const name = `b18_unproven_${Date.now().toString(36)}`;
    saveTemplateRow({ name, displayName: 'B18', language: 'en', category: 'UTILITY', headerFormat: null,
                      headerText: null, headerAssetId: null, bodyText: 'Hi {{1}}', varCount: 1 });
    const restore = adopt(name, 'en', 'UTILITY');
    const savedWaba = CFG.wabaId; CFG.wabaId = '';
    try {
      const lines = said(() => send('template_category_update', { message_template_name: name, message_template_language: 'en',
        previous_category: 'UTILITY', new_category: 'MARKETING' }, 'someone-else'));
      assert.equal(S.config.templateCategory, 'UTILITY', 'with WABA_ID unknown, another business\'s template of the same name must not reprice ours');
      assert.equal(getTemplateRow(name, 'en').category, 'UTILITY');
      assert.ok(lines.some(l => l.msg.includes(name) && /WABA_ID/.test(l.msg)), 'the notice is still said, with what to set so it can be applied');
    } finally { restore(); CFG.wabaId = savedWaba; }
  });

  test('an announced recategorisation names its date and changes nothing yet', () => {
    const restore = adopt('b18_soon', 'en', 'UTILITY');
    try {
      const at = Date.UTC(2026, 11, 10, 6, 0) / 1000;
      const lines = said(() => send('template_category_update', { message_template_name: 'b18_soon', message_template_language: 'en',
        correct_category: 'MARKETING', new_category: 'UTILITY', category_update_timestamp: at }));
      assert.equal(S.config.templateCategory, 'UTILITY', 'it has not happened yet');
      assert.ok(lines.some(l => /will be recategorised as MARKETING/.test(l.msg) && l.msg.includes(istDateTime(at * 1000))),
        'a change to what every message costs is announced with its date');
    } finally { restore(); }
  });

  test('a template falling to RED quality is a warning', () => {
    const lines = said(() => send('message_template_quality_update', { previous_quality_score: 'GREEN', new_quality_score: 'RED',
      message_template_name: 'b18_q', message_template_language: 'en' }));
    assert.ok(lines.some(l => l.level === 'warn' && /b18_q/.test(l.msg) && /RED/.test(l.msg)));
  });

  test('a ban or a restriction on the account is an error line naming what and until when', () => {
    const ban = said(() => send('account_update', { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'DISABLE', waba_ban_date: '2026-12-09' } }));
    assert.ok(ban.some(l => l.level === 'error' && /disabled/i.test(l.msg)), 'a banned account must not look like a quiet day');
    const until = Date.UTC(2026, 11, 12, 6, 0) / 1000;
    const rest = said(() => send('account_update', { event: 'ACCOUNT_RESTRICTION',
      restriction_info: [{ restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING', expiration: until }] }));
    assert.ok(rest.some(l => l.level === 'error' && /RESTRICTED_BIZ_INITIATED_MESSAGING/.test(l.msg) && l.msg.includes(istDateTime(until * 1000))));
    const back = said(() => send('account_update', { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'REINSTATE' } }));
    assert.ok(back.some(l => l.level === 'success' && /reinstated/i.test(l.msg)));
  });

  test('these events for another account change nothing', () => {
    const saved = CFG.wabaId; CFG.wabaId = 'b18-ours';
    const restore = adopt('b18_other', 'en', 'UTILITY');
    try {
      const lines = said(() => {
        send('template_category_update', { message_template_name: 'b18_other', message_template_language: 'en',
          previous_category: 'UTILITY', new_category: 'MARKETING' }, 'b18-theirs');
        send('account_update', { event: 'DISABLED_UPDATE', ban_info: { waba_ban_state: 'DISABLE' } }, 'b18-theirs');
      });
      assert.equal(S.config.templateCategory, 'UTILITY');
      assert.ok(!lines.some(l => /disabled/i.test(l.msg)), 'another business\'s ban is not ours');
    } finally { restore(); CFG.wabaId = saved; }
  });
}

console.log('\nB16 — a template deleted at Meta lets go of its header file');
{
  const { deleteTemplate } = require('./server');
  const withMetaDelete = async (answer, fn) => {
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId, real = global.fetch;
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-b16';
    global.fetch = async () => ({ ok: true, status: 200, json: async () => answer });
    try { return await fn(); } finally { global.fetch = real; CFG.accessToken = savedToken; CFG.wabaId = savedWaba; }
  };
  const seed = tag => {
    const up = saveUpload({ originalname: `b16-${tag}.pdf`, mimetype: 'application/pdf',
                            buffer: Buffer.from(`%PDF-1.4 b16 ${tag} ${Date.now()}`), size: 40 });
    assert.equal(up.ok, true, up.error);
    const name = `b16_${tag}_${Date.now()}`;
    for (const language of ['en', 'hi']) {
      saveTemplateRow({ name, displayName: 'B16', language, category: 'MARKETING', headerFormat: 'DOCUMENT',
                        headerText: null, headerAssetId: up.asset.id, bodyText: 'Hi {{1}}', varCount: 1 });
    }
    return { name, assetId: up.asset.id };
  };

  testAsync('after Meta confirms the delete, every language row goes and the file can be deleted', async () => {
    const { name, assetId } = seed('ok');
    const r = await withMetaDelete({ success: true }, () => deleteTemplate(name));
    assert.equal(r.ok, true, r.error);
    assert.ok(!getTemplateRow(name, 'en'), 'Meta deleted every language variant, so the local memory of each goes too');
    assert.ok(!getTemplateRow(name, 'hi'));
    const del = deleteAsset(assetId);
    assert.equal(del.ok, true, `a template that no longer exists must not hold its file "in use" forever: ${del.error}`);
  });

  testAsync('when Meta refuses the delete, the rows and the file reference stay', async () => {
    const { name, assetId } = seed('refused');
    const r = await withMetaDelete({ error: { code: 100, message: 'nope' } }, () => deleteTemplate(name));
    assert.equal(r.ok, false);
    assert.ok(getTemplateRow(name, 'en'), 'the template still exists at Meta, so its local row is still the truth');
    assert.equal(deleteAsset(assetId).ok, false, 'and its header file is still referenced');
  });
}

console.log('\ntemplate row memory');
test('a saved template row round-trips its header asset link', () => {
  const name = `plan_test_${Date.now()}`;
  saveTemplateRow({ name, displayName: 'Plan Test', language: 'en', category: 'MARKETING',
                    headerFormat: 'DOCUMENT', headerText: null, headerAssetId: null,
                    bodyText: 'Hi {{1}}', footerText: null, buttons: [], varCount: 1, status: 'PENDING' });
  const row = getTemplateRow(name);
  assert.equal(row.display_name,  'Plan Test');
  assert.equal(row.header_format, 'DOCUMENT');
  assert.equal(row.var_count,     1);
});

console.log('\nadopting a template — the attachment picked this session survives the poll');
{
  const { adoptTemplate } = require('./server');
  // adoptTemplate runs on every validate-template call and on the UI's
  // 15-second status poll. Each run used to reset headerAssetId to the row's
  // approval-time asset — null for a template created outside this app — so
  // the file the operator picked in the Attachment picker vanished within
  // seconds and the Start button went back to "choose the file to send".
  const shapedFor = name => ({ found: true, templates: [{
    name, status: 'APPROVED', category: 'MARKETING', language: 'en',
    bodyText: 'Hi {{1}}', headerFormat: 'IMAGE', headerText: null,
    qualityScore: null, rejectedReason: null, buttons: [],
  }] });
  const before = JSON.parse(JSON.stringify(S.config));
  // node:sqlite enforces the REFERENCES on templates.header_asset, so the rows
  // these templates point at have to exist.
  const mkAsset = sha => Number(db.prepare(
    `INSERT INTO media_assets (sha256, path, filename, mime_type, file_size, kind, uploaded_at, last_used_at)
     VALUES (?, ?, 'a.jpg', 'image/jpeg', 10, 'image', 1, 1)`).run(sha, sha).lastInsertRowid);
  const approvedAsset = mkAsset('adopt-a'.padEnd(64, '0'));
  const otherAsset    = mkAsset('adopt-b'.padEnd(64, '0'));
  const pickedAsset   = mkAsset('adopt-c'.padEnd(64, '0'));

  test('the first adopt restores the approval-time asset from the row', () => {
    saveTemplateRow({ name: 'adopt_media', displayName: 'Adopt', headerFormat: 'IMAGE',
                      headerAssetId: approvedAsset, bodyText: 'Hi {{1}}', varCount: 1, status: 'APPROVED' });
    S.config.templateName = '';
    adoptTemplate('adopt_media', shapedFor('adopt_media'));
    assert.equal(S.config.headerAssetId, approvedAsset);
  });
  test('re-adopting the active template keeps the operator\'s own pick', () => {
    S.config.headerAssetId = pickedAsset;              // /api/config, Attachment picker
    adoptTemplate('adopt_media', shapedFor('adopt_media'));  // the 15s status poll
    assert.equal(S.config.headerAssetId, pickedAsset,
      'the poll must not clobber a file the operator chose seconds ago');
  });
  test('a cleared selection is refilled from the row, as /api/config promises', () => {
    S.config.headerAssetId = null;
    adoptTemplate('adopt_media', shapedFor('adopt_media'));
    assert.equal(S.config.headerAssetId, approvedAsset);
  });
  test('switching templates restores that template\'s own approval-time asset', () => {
    saveTemplateRow({ name: 'adopt_other', displayName: 'Other', headerFormat: 'IMAGE',
                      headerAssetId: otherAsset, bodyText: 'Yo {{1}}', varCount: 1, status: 'APPROVED' });
    adoptTemplate('adopt_other', shapedFor('adopt_other'));
    assert.equal(S.config.headerAssetId, otherAsset,
      'a session pick belongs to the template it was picked for');
  });

  test('adoptTemplate refuses to switch template while a campaign is active', () => {
    const savedPhase = S.phase;
    S.config.templateName = 'promo_a';
    S.phase = 'waiting';
    try {
      const r = adoptTemplate('promo_b', shapedFor('promo_b'));
      assert.deepEqual(r, { ok: false, error: 'A campaign is sending “promo_a” right now — stop it before switching templates.' },
        'the remaining contacts of a live run must get the message the operator started');
      assert.equal(S.config.templateName, 'promo_a', 'nothing is mutated by a refused switch');
    } finally { S.phase = savedPhase; }
  });

  test('adoptTemplate still allows re-validating the SAME template mid-campaign', () => {
    const savedPhase = S.phase;
    S.config.templateName = 'promo_a';
    S.phase = 'waiting';
    try {
      const r = adoptTemplate('promo_a', shapedFor('promo_a'));
      assert.equal(r, undefined, 'a status refresh of the template already sending must not be refused');
      assert.equal(S.config.templateStatus, 'APPROVED');
    } finally { S.phase = savedPhase; }
  });

  // The name half of the lock is covered above by a different-name switch,
  // which leaves `language` undefined on both calls and so is vacuously true
  // for sameLang regardless of what that clause does — deleting `sameLang`
  // entirely from templateLocked would not fail that test. This one holds
  // the name fixed and only changes the language, which only a real sameLang
  // check can catch.
  test('adoptTemplate refuses a language switch even when the name stays the same', () => {
    const savedPhase = S.phase;
    S.config.templateName = 'promo_a';
    S.config.templateLanguage = 'en';
    S.phase = 'waiting';
    const variants = { found: true, templates: [
      { name: 'promo_a', language: 'en', status: 'APPROVED', category: 'MARKETING', bodyText: 'Hi {{1}}', headerFormat: null, headerText: null, buttons: [] },
      { name: 'promo_a', language: 'hi', status: 'APPROVED', category: 'MARKETING', bodyText: 'Hi {{1}}, hi copy', headerFormat: null, headerText: null, buttons: [] },
    ] };
    try {
      const r = adoptTemplate('promo_a', variants, 'hi');
      assert.deepEqual(r, { ok: false, error: 'A campaign is sending “promo_a” right now — stop it before switching templates.' },
        'the same name under a different language is still a different outbound message');
      assert.equal(S.config.templateLanguage, 'en', 'nothing is mutated by a refused language switch');
    } finally { S.phase = savedPhase; }
  });

  test('Meta header shape wins over a stale row — no header on Meta clears both fields', () => {
    saveTemplateRow({ name: 'adopt_stale_header', displayName: 'Stale', headerFormat: 'DOCUMENT',
                      headerAssetId: approvedAsset, bodyText: 'Hi {{1}}', varCount: 1, status: 'APPROVED' });
    S.config.templateName = '';
    adoptTemplate('adopt_stale_header', { found: true, templates: [{
      name: 'adopt_stale_header', status: 'APPROVED', category: 'MARKETING', language: 'en',
      bodyText: 'Hi {{1}}', headerFormat: null, headerText: null, buttons: [],
    }] });
    assert.equal(S.config.headerFormat, null,
      'Meta\'s current copy has no header — the row remembering DOCUMENT must not resurrect one');
    assert.equal(S.config.headerAssetId, null, 'nothing to send a file for once there is no header');
  });

  test('Meta DOCUMENT header with a row still supplies which file', () => {
    saveTemplateRow({ name: 'adopt_doc_header', displayName: 'Doc', headerFormat: 'DOCUMENT',
                      headerAssetId: approvedAsset, bodyText: 'Hi {{1}}', varCount: 1, status: 'APPROVED' });
    S.config.templateName = '';
    adoptTemplate('adopt_doc_header', { found: true, templates: [{
      name: 'adopt_doc_header', status: 'APPROVED', category: 'MARKETING', language: 'en',
      bodyText: 'Hi {{1}}', headerFormat: 'DOCUMENT', headerText: null, buttons: [],
    }] });
    assert.equal(S.config.headerFormat, 'DOCUMENT', 'Meta decides the shape');
    assert.equal(S.config.headerAssetId, approvedAsset, 'and the row still says which file for that shape');
  });

  Object.assign(S.config, before);   // adoptTemplate writes broadly; leave S as found
}

console.log('\nadoptTemplate — language variants');
{
  const { adoptTemplate } = require('./server');
  const before = JSON.parse(JSON.stringify(S.config));
  const variants = { found: true, templates: [
    { name: 'promo', language: 'en', status: 'REJECTED', category: 'MARKETING', bodyText: 'Hi {{1}}, en copy.', headerFormat: null, headerText: null },
    { name: 'promo', language: 'hi', status: 'APPROVED', category: 'MARKETING', bodyText: 'Hi {{1}}, hi copy.', headerFormat: null, headerText: null },
  ] };

  test('an explicit language adopts that variant, not whichever came first', () => {
    S.config.templateName = '';
    adoptTemplate('promo', variants, 'hi');
    assert.equal(S.config.templateLanguage, 'hi');
    assert.equal(S.config.templateStatus, 'APPROVED');
    assert.equal(S.config.templateBody, 'Hi {{1}}, hi copy.');
  });

  test('no language given prefers the APPROVED variant over whichever Graph listed first', () => {
    S.config.templateName = '';
    adoptTemplate('promo', variants);
    assert.equal(S.config.templateLanguage, 'hi', 'hi is APPROVED and en (listed first) is REJECTED');
    assert.equal(S.config.templateStatus, 'APPROVED');
  });

  test('an explicit language Meta has no variant for is NOT_FOUND, not a silent fallback to another', () => {
    S.config.templateName = '';
    adoptTemplate('promo', variants, 'fr');
    assert.equal(S.config.templateStatus, 'NOT_FOUND',
      'sending under "fr" when only en/hi exist would be worse than silently sending a different language');
  });

  test('exact name beats a fuzzy match — a differently-named entry is never selected', () => {
    const withDecoy = { found: true, templates: [
      ...variants.templates,
      // Graph's own &name= filter would never return this for name=promo;
      // kept to prove the local selection does not trust an unfiltered
      // result either. APPROVED, so a filter that forgot the name check
      // would wrongly prefer it over BOTH real "promo" variants.
      { name: 'promo_2', language: 'en', status: 'APPROVED', category: 'MARKETING', bodyText: 'decoy', headerFormat: null, headerText: null },
    ] };
    S.config.templateName = '';
    adoptTemplate('promo', withDecoy);
    assert.equal(S.config.templateLanguage, 'hi', 'still the APPROVED promo variant, never promo_2');
    assert.notEqual(S.config.templateBody, 'decoy');
  });

  // GET /api/validate-template?name=<running template> with no ?language= is
  // exactly what the 15s status poll sends. With two APPROVED variants, "no
  // language given" used to fall into the same "prefer APPROVED" branch as a
  // fresh pick and could adopt whichever variant Meta's list happened to list
  // first — switching the language of a campaign already sending, mid-run,
  // from a request that only meant to ask "is it still approved".
  test('a bare re-validate of the running template does not switch its language', () => {
    // hi listed FIRST and en running: "prefer first APPROVED" (the no-language
    // branch used by a genuinely fresh pick) would adopt hi here if the running
    // identity were not checked first — the order below is what makes this
    // test able to fail.
    const bothApproved = { found: true, templates: [
      { name: 'promo', language: 'hi', status: 'APPROVED', category: 'MARKETING', bodyText: 'Hi {{1}}, hi copy.', headerFormat: null, headerText: null },
      { name: 'promo', language: 'en', status: 'APPROVED', category: 'MARKETING', bodyText: 'Hi {{1}}, en copy.', headerFormat: null, headerText: null },
    ] };
    const savedPhase = S.phase;
    S.config.templateName = 'promo';
    S.config.templateLanguage = 'en';
    S.phase = 'waiting';
    try {
      adoptTemplate('promo', bothApproved);   // no third argument at all
      assert.equal(S.config.templateLanguage, 'en', 'the campaign is sending en; a bare re-validate must stay on en');
      assert.equal(S.config.templateBody, 'Hi {{1}}, en copy.');
    } finally { S.phase = savedPhase; }
  });

  Object.assign(S.config, before);
}

console.log('\nadoptTemplate — named-variable templates are refused, not sent empty');
{
  const { adoptTemplate } = require('./server');
  const before = JSON.parse(JSON.stringify(S.config));
  const shapedBody = (name, bodyText, headerText = null) => ({ found: true, templates: [{
    name, status: 'APPROVED', category: 'MARKETING', language: 'en',
    bodyText, headerFormat: headerText ? 'TEXT' : null, headerText, buttons: [],
  }] });

  test('a body with a named variable sets templateUnsupported, naming the fix', () => {
    S.config.templateName = '';
    adoptTemplate('named_body', shapedBody('named_body', 'Hi {{first_name}}, welcome.'));
    assert.match(S.config.templateUnsupported, /named variables/,
      'the sentence must say why /start has to refuse this template rather than sending it empty');
  });

  test('a header with a named variable also sets templateUnsupported', () => {
    S.config.templateName = '';
    adoptTemplate('named_header', shapedBody('named_header', 'Hi {{1}}, welcome.', 'Sale {{promo_code}}'));
    assert.match(S.config.templateUnsupported, /named variables/, 'a named header variable is just as unfillable as a named body one');
  });

  test('a positional-only body clears a stale templateUnsupported', () => {
    S.config.templateName = '';
    S.config.templateUnsupported = 'stale from a previous template';
    adoptTemplate('positional', shapedBody('positional', 'Hi {{1}}, welcome.'));
    assert.equal(S.config.templateUnsupported, null,
      'switching to a {{1}}, {{2}}… template must clear the sentence left by the last one');
  });

  Object.assign(S.config, before);
}

console.log('\ntemplate routes — identity locked mid-campaign');
{
  // http/express are required locally: the module-level const of the same name
  // further down the file is in the temporal dead zone at this point in the
  // file's own top-to-bottom execution.
  const http    = require('http');
  const express = require('express');

  const startTemplateServer = () => {
    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/templates'));
    const s = http.createServer(a);
    return new Promise(r => s.listen(0, () => r(s)));
  };
  const startSettingsServer = () => {
    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/settings'));
    const s = http.createServer(a);
    return new Promise(r => s.listen(0, () => r(s)));
  };

  testAsync('/validate-template refuses a different template mid-campaign, and adopts nothing', async () => {
    const savedPhase = S.phase, savedName = S.config.templateName;
    S.phase = 'waiting'; S.config.templateName = 'promo_a';
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/validate-template`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'promo_b' }) })).json();
      assert.equal(r.ok, false, 'the remaining contacts of a live run must get the message the operator started');
      assert.equal(S.config.templateName, 'promo_a', 'nothing is mutated by a refused switch');
    } finally { s.close(); S.phase = savedPhase; S.config.templateName = savedName; }
  });

  testAsync('/validate-template still lets the same template re-validate mid-campaign', async () => {
    const savedPhase = S.phase, savedName = S.config.templateName, savedToken = CFG.accessToken;
    S.phase = 'waiting'; S.config.templateName = 'promo_a';
    // No token: fetchTemplates answers 'Access Token not set' rather than hitting
    // the network. Getting THAT sentence back (not the lock's) is what proves the
    // request reached the Graph call instead of being refused up front.
    CFG.accessToken = '';
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/validate-template`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'promo_a' }) })).json();
      assert.equal(r.error, 'Access Token not set', 'a same-template refresh reaches the Graph call rather than being refused by the lock');
      assert.notEqual(r.ok, false, 'a same-template refresh must not read as a lock refusal');
    } finally { s.close(); S.phase = savedPhase; S.config.templateName = savedName; CFG.accessToken = savedToken; }
  });

  testAsync('templates Meta refuses to show: its words, and its whole error for an add-on that tells its number; the screens get the words alone', async () => {
    const { fetchTemplates, validateTemplate } = require('./server');
    const savedName = S.config.templateName, savedToken = CFG.accessToken, savedWaba = CFG.wabaId, real = global.fetch;
    const refusal = { code: 190, error_subcode: 463, type: 'OAuthException', message: 'Error validating access token: Session has expired.' };
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-refused';
    global.fetch = (url, opts) => (String(url).startsWith('http://127.0.0.1') ? real(url, opts) : Promise.resolve({ ok: false, status: 400, json: async () => ({ error: refusal }) }));
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      for (const r of [await fetchTemplates(), await validateTemplate('promo_a')]) assert.deepEqual(r, { error: refusal.message, refusal });
      const checked = await fetch(`${base}/api/validate-template`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'promo_a' }) });
      assert.deepEqual(await checked.json(), { error: refusal.message });
      assert.deepEqual(await (await fetch(`${base}/api/templates`)).json(), { error: refusal.message, templates: [] });
      // Without words it is a refusal all the same, and not a template that Meta does not have.
      refusal.message = '';
      const error = 'Meta gave no reason';
      for (const r of [await fetchTemplates(), await validateTemplate('promo_a')]) assert.deepEqual(r, { error, refusal });
      const again = await fetch(`${base}/api/validate-template`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'promo_a' }) });
      assert.deepEqual(await again.json(), { error });
      assert.deepEqual(await (await fetch(`${base}/api/templates`)).json(), { error, templates: [] });
    } finally { global.fetch = real; s.close(); S.config.templateName = savedName; CFG.accessToken = savedToken; CFG.wabaId = savedWaba; }
  });

  // C11: choosing a template changes what a campaign sends, so it is a POST and passes the Origin check.
  testAsync('C11: GET /validate-template adopts nothing — only a POST can change the template', async () => {
    const savedName = S.config.templateName, savedToken = CFG.accessToken;
    S.config.templateName = 'promo_a'; CFG.accessToken = '';
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await fetch(`${base}/api/validate-template?name=promo_b`);
      assert.notEqual(r.status, 200, 'a GET (an <img> tag, a prefetch) must not reach the handler that adopts a template');
      assert.equal(S.config.templateName, 'promo_a', 'and nothing was adopted');
    } finally { s.close(); S.config.templateName = savedName; CFG.accessToken = savedToken; }
  });

  testAsync('POST /api/config refuses a templateName change mid-campaign, unchanged', async () => {
    const savedPhase = S.phase, savedName = S.config.templateName;
    S.phase = 'waiting'; S.config.templateName = 'promo_a';
    const s = await startSettingsServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/config`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ templateName: 'promo_b' }),
      })).json();
      assert.equal(r.ok, false, '/config {templateName} must be refused while a campaign is sending promo_a');
      assert.equal(S.config.templateName, 'promo_a', 'nothing is mutated by a refused switch');
    } finally { s.close(); S.phase = savedPhase; S.config.templateName = savedName; }
  });

  testAsync('POST /api/config refuses a templateLanguage change even with the same templateName, mid-campaign', async () => {
    const savedPhase = S.phase, savedName = S.config.templateName, savedLang = S.config.templateLanguage;
    S.phase = 'waiting'; S.config.templateName = 'promo_a'; S.config.templateLanguage = 'en';
    const s = await startSettingsServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/config`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ templateName: 'promo_a', templateLanguage: 'hi' }),
      })).json();
      assert.equal(r.ok, false, 'the same template under a different language is still a different outbound message');
      assert.equal(S.config.templateLanguage, 'en', 'nothing is mutated by a refused switch');
    } finally { s.close(); S.phase = savedPhase; S.config.templateName = savedName; S.config.templateLanguage = savedLang; }
  });

  testAsync('POST /api/config refuses before touching credentials, not just after, when the same request also switches templates mid-campaign', async () => {
    // accessToken/phoneNumberId/wabaId used to be written unconditionally
    // before the template-lock check below them in the handler, so a request
    // refused for its templateName half had already landed its credential
    // half — a refusal is supposed to mean "nothing happened", not "the part
    // I checked first didn't happen".
    const savedPhase = S.phase, savedName = S.config.templateName, savedToken = CFG.accessToken;
    S.phase = 'waiting'; S.config.templateName = 'promo_a';
    CFG.accessToken = 'token-before';
    const s = await startSettingsServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/config`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken: 'token-after', templateName: 'promo_b' }),
      })).json();
      assert.equal(r.ok, false, 'the template half of this request is refused mid-campaign');
      assert.equal(CFG.accessToken, 'token-before', 'a refused request must mutate nothing, including fields the lock does not itself guard');
    } finally { s.close(); S.phase = savedPhase; S.config.templateName = savedName; CFG.accessToken = savedToken; }
  });

  testAsync('POST /api/template/create still submits to Meta but does not adopt, mid-campaign', async () => {
    const savedPhase = S.phase, savedName = S.config.templateName;
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId;
    S.phase = 'waiting'; S.config.templateName = 'promo_a';
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-id';
    const real = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('http://127.0.0.1')) return real(url, opts);
      return { ok: true, status: 200, json: async () => ({ id: 'meta-tpl-1', status: 'PENDING' }) };
    };
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/template/create`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'Promo B Lock', bodyText: 'Hi {{1}}, our range is live.', sampleValues: ['Asha'] }),
      })).json();
      assert.equal(r.ok, false, 'C4: create still submits but does not adopt mid-campaign');
      assert.equal(r.adopted, false);
      assert.equal(S.config.templateName, 'promo_a', 'the live run keeps sending what it started with');
      assert.ok(getTemplateRow('promo_b_lock'), 'Meta accepted the submission, so the local row still remembers it');
    } finally {
      global.fetch = real; s.close();
      S.phase = savedPhase; S.config.templateName = savedName;
      CFG.accessToken = savedToken; CFG.wabaId = savedWaba;
    }
  });

  // The composer must not create what the send path cannot fill: a named variable is
  // refused before anything is submitted, rather than approved and then refused at Start.
  testAsync('POST /api/template/create refuses a named-variable body before submitting it', async () => {
    const savedToken = CFG.accessToken, savedWaba = CFG.wabaId;
    CFG.accessToken = 'test-token'; CFG.wabaId = 'test-waba-named';
    const real = global.fetch;
    let submitted = 0;
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('http://127.0.0.1')) return real(url, opts);
      submitted++;
      return { ok: true, status: 200, json: async () => ({ id: 'meta-tpl-named', status: 'PENDING' }) };
    };
    const s = await startTemplateServer();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const r = await (await fetch(`${base}/api/template/create`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'Named Var', bodyText: 'Hi {{first_name}}, welcome.' }),
      })).json();
      assert.equal(r.ok, false, 'a template nobody here can fill must not reach Meta\'s review');
      assert.ok((r.errors || [r.error]).some(e => /numbered variables/.test(e)), 'and the refusal names the fix');
      assert.equal(submitted, 0);
    } finally {
      global.fetch = real; s.close();
      CFG.accessToken = savedToken; CFG.wabaId = savedWaba;
    }
  });
}

console.log('\nbuildParams');
const slots = (...v) => { resizeParamValues(v.length); S.config.paramValues = v; };
test('buildParams — name slots, sanitization, fallback, fixed values, mixed slots', () => {
  // returns nothing when the template has no variables
  slots();
  assert.deepEqual(buildParams({ name: 'Rahul' }), []);
  // maps a name slot to the contact name, sanitizes it, falls back when blank
  slots({ source: 'name', value: '' });
  assert.deepEqual(buildParams({ name: 'Rahul' }), [{ type: 'text', text: 'Rahul' }]);
  assert.deepEqual(buildParams({ name: 'Ra\nhul' }), [{ type: 'text', text: 'Ra hul' }], 'sanitizes a multi-line name');
  assert.deepEqual(buildParams({ name: '' }), [{ type: 'text', text: 'there' }], 'falls back when the name is blank');
  // a fixed slot sends the same value to everyone
  slots({ source: 'fixed', value: '12' });
  assert.deepEqual(buildParams({ name: 'Rahul' }), [{ type: 'text', text: '12' }]);
  assert.deepEqual(buildParams({ name: 'Priya' }), [{ type: 'text', text: '12' }]);
  // mixes a per-contact slot with fixed ones
  slots({ source: 'name', value: '' }, { source: 'fixed', value: '12' }, { source: 'fixed', value: '1 March' });
  assert.deepEqual(buildParams({ name: 'Rahul' }).map(p => p.text), ['Rahul', '12', '1 March']);
});
test('missingParams — an unfilled fixed slot is reported, a filled template reports nothing', () => {
  slots({ source: 'name', value: '' }, { source: 'fixed', value: '  ' });
  assert.deepEqual(missingParams(), [2], 'an unfilled fixed slot is reported, not silently sent');
  slots({ source: 'name', value: '' }, { source: 'fixed', value: '12' });
  assert.deepEqual(missingParams(), [], 'a fully filled template reports nothing missing');
});
test('resizeParamValues — shrinking keeps surviving slots, growing defaults only {{1}} to the name', () => {
  slots({ source: 'fixed', value: '12' }, { source: 'fixed', value: '1 March' });
  resizeParamValues(1);
  assert.deepEqual(S.config.paramValues, [{ source: 'fixed', value: '12' }], 'resizing keeps values for slots that still exist');
  resizeParamValues(0); resizeParamValues(2);
  assert.deepEqual(S.config.paramValues.map(p => p.source), ['name', 'fixed'], 'growing adds fixed slots, defaulting only {{1}} to the contact name');
});
resizeParamValues(0);

console.log('\nrenderBody');
const p = t => ({ type: 'text', text: t });
test('renderBody — substitutes positionally, tolerates spaces and repeats, keeps unsupplied placeholders, null on missing body', () => {
  assert.equal(renderBody('Hi {{1}}, order {{2}}', [p('Sam'), p('A12')]), 'Hi Sam, order A12', 'substitutes positionally');
  assert.equal(renderBody('Hi {{ 1 }}', [p('Sam')]), 'Hi Sam', 'tolerates inner spaces');
  assert.equal(renderBody('{{1}} and {{1}}', [p('Sam')]), 'Sam and Sam', 'repeats a variable used twice');
  assert.equal(renderBody('Plain text', []), 'Plain text', 'returns the body unchanged when it has no variables');
  // A missing param must stay visibly unresolved. Writing "undefined" into a
  // customer thread would read as text we actually sent.
  assert.equal(renderBody('Hi {{1}}, order {{2}}', [p('Sam')]), 'Hi Sam, order {{2}}', 'leaves an unsupplied slot as its literal placeholder');
  // returns null for a missing body so the caller can fall back
  assert.equal(renderBody(null, [p('Sam')]), null);
  assert.equal(renderBody('', [p('Sam')]), null);
  assert.equal(renderBody(undefined), null);
});

console.log('\ntemplate body capture');
test('startRun snapshots the active body and language onto the run', () => {
  const saved = { ...S.config };
  Object.assign(S.config, { templateBody: 'Hi {{1}}', templateLanguage: 'en_GB', headerAssetId: null });
  const id = startRun('promo_run');
  const row = db.prepare('SELECT label, template_body, template_lang FROM campaign_runs WHERE id = ?').get(id);
  Object.assign(S.config, saved);
  assert.equal(row.label,         'promo_run');
  assert.equal(row.template_body, 'Hi {{1}}');
  assert.equal(row.template_lang, 'en_GB');
});

test('a recorded send stores the rendered text, not the template name', () => {
  const wamid = `wamid.test.render.${Date.now()}`;
  const body  = renderBody('Hi {{1}}, our sale is live', [p('Asha')]);
  // A number no other test asserts on: recordOutbound stamps `at` with
  // Date.now(), so this row would otherwise become the preview of a shared
  // thread and break the inbox summary assertions further down.
  recordOutbound({ wamid, waId: '910000000009', name: 'Asha', body, runId: null });
  const row = db.prepare('SELECT body FROM messages WHERE wamid = ?').get(wamid);
  assert.equal(row.body, 'Hi Asha, our sale is live');
});

test('a run with no captured body falls back to the placeholder', () => {
  const saved = S.config.templateBody;
  S.config.templateBody = null;
  const text = renderBody(S.config.templateBody, [p('Asha')]) ?? `[template: ${S.config.templateName}]`;
  S.config.templateBody = saved;
  assert.match(text, /^\[template: /);
});

console.log('\nnormalizePhone');
test('normalizePhone — prefixes 91, strips zero and formatting, rejects toll-free, short and empty', () => {
  assert.equal(normalizePhone('9000000001'), '919000000001', 'prefixes a 10-digit Indian number');
  assert.equal(normalizePhone('09000000001'), '919000000001', 'strips a leading zero');
  assert.equal(normalizePhone('+91 90000-00001'), '919000000001', 'strips formatting characters');
  assert.equal(normalizePhone('18001234567'), null, 'rejects toll-free numbers');
  assert.equal(normalizePhone('12345'), null, 'rejects numbers that are too short');
  assert.equal(normalizePhone(''), null, 'rejects empty input');
});
test('normalizePhone reads the 00 international prefix', () => {
  assert.equal(normalizePhone('0044 20 7946 0958'), '442079460958', 'no country code starts with 0 — sending 0044… always fails');
  assert.equal(normalizePhone('00971 50 123 4567'), '971501234567');
});
test('an explicit international prefix is trusted as the whole number — no India guess on top of it', () => {
  // A Danish "+45 1234 5678" is 10 raw digits once formatting is stripped —
  // the same length as a bare Indian mobile — so the d.length === 10 branch
  // used to prepend 91 onto a number that already named its own country,
  // producing 914512345678: not Denmark, not India, a wrong number nobody
  // owns rather than either of the two real candidates.
  assert.equal(normalizePhone('+45 1234 5678'), '4512345678', 'an explicit + names the country; there is nothing left here to guess');
  assert.equal(normalizePhone('0045 1234 5678'), '4512345678', 'a stripped 00 access prefix is just as explicit as a +');
  // Regression guards: this fix is scoped to "an explicit prefix was given",
  // not "skip the guess always" — an explicit +91 number was never broken,
  // and a number with no prefix at all must still fall back to the guess.
  assert.equal(normalizePhone('+91 90000 00001'), '919000000001', 'an explicit +91 number is unaffected');
  assert.equal(normalizePhone('9000000001'), '919000000001', 'no prefix at all still falls back to the India guess');
});
test('toll-free rules: explicit + is trusted, Indian service lines are not', () => {
  assert.equal(normalizePhone('+1 860 555 1234'), '18605551234', 'Hartford, Connecticut is a real area code');
  assert.equal(normalizePhone('1860 123 4567'), null, 'a bare 1860 line is an Indian service number');
  assert.equal(normalizePhone('+91 1800 123 4567'), null, 'the Indian toll-free the rule exists for, written the way CSV-FORMAT.md asks');
  assert.equal(normalizePhone('91 1800 123 4567'), null);
  assert.equal(normalizePhone('+91 90000 00001'), '919000000001', 'an ordinary Indian mobile is untouched');
});
test('the Indian toll-free rule is checked against the number AFTER the +91 guess, not the bare digits', () => {
  // Checking the pre-guess digits misread this bare 10-digit mobile as the
  // +91 1800 line, because the raw string "9118001234" starts with "91" +
  // "1800" by coincidence — a country code that did not exist yet, since
  // nothing had prefixed one. The same person written with a leading zero
  // took the OTHER branch (strip the 0, prefix 91) and was untouched by the
  // rule either way, so one person got two different answers depending on
  // which spelling they used.
  assert.equal(normalizePhone('9118001234'), '919118001234', 'a bare mobile, not the toll-free line it coincidentally starts with');
  assert.equal(normalizePhone('09118001234'), '919118001234', 'the same person, written with a leading zero, must agree with the bare form');
});

// Item 6 (b81ba20) found ONE row in the operator's real list broken by its own
// fix: a stray "+" in front of a 10-digit Indian mobile with no "91" at all
// used to guess India (correct) and, after that fix, was trusted as a
// complete E.164 number instead — a malformed foreign number nobody owns, and
// the real person silently missed the campaign. These two amendments narrow
// the explicit-prefix rule back down without reopening the Danish/+45 case.
test('no E.164 country code starts with 0, so a leading zero overrules an explicit prefix', () => {
  // "+0…" and "00…" both carry no real country code — the prefix was stray —
  // so the Indian trunk-zero reading is the only one left, unlike the plain
  // 10-digit guess just above it, which an explicit prefix still skips.
  assert.equal(normalizePhone('+0 98765 43210'), '919876543210', 'the + is stray; read as a bare Indian mobile with its own leading zero');
  assert.equal(parseCSV(Buffer.from('name,phone\nAsha,+0 98765 43210\n')).guessedCountry, 1,
    'still a guess, so guessedCountry counts it the same as any other assumed-Indian number');
});
test('a "+" in front of exactly 10 digits shaped like an Indian mobile is dialled as written, and flagged', () => {
  // The shape (a leading 6-9) is ALSO a real Singapore, New Zealand or
  // Maldives number, so it is never re-guessed — only said out loud, the same
  // one-per-contact rule as guessedCountry, for the operator to check.
  assert.equal(normalizePhone('+98765 43210'), '9876543210', 'dialled exactly as written, not turned into a 12-digit +91 guess');
  assert.equal(parseCSV(Buffer.from('name,phone\nAsha,+98765 43210\n')).shortPlus, 1,
    'counted once, the same one-per-contact rule as guessedCountry');
  assert.equal(normalizePhone('+45 1234 5678'), '4512345678', 'unaffected — first digit 4 is not the shape of an Indian mobile');
  assert.equal(parseCSV(Buffer.from('name,phone\nAsha,+45 1234 5678\n')).shortPlus, 0);
  assert.equal(normalizePhone('+91 90000 00001'), '919000000001', 'unaffected — a real country code is already there, 12 digits not 10');
  assert.equal(parseCSV(Buffer.from('name,phone\nAsha,+91 90000 00001\n')).shortPlus, 0);
});

console.log('\nparseCSV');
test('reads name and mobile, and dedupes', () => {
  const csv = 'First Name,Mobile Phone\nRahul,9000000001\nPriya,9000000002\nDupe,+91 90000 00001\n';
  const { contacts } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 2);
  assert.equal(contacts[0].name, 'Rahul');
  assert.equal(contacts[0].dialStr, '919000000001');
});
test('defaults a missing name to Contact', () => {
  const { contacts } = parseCSV(Buffer.from('First Name,Mobile Phone\n,9000000001\n'));
  assert.equal(contacts[0].name, 'Contact');
});

// Every case below silently produced ZERO contacts before the RFC 4180 split
// and the widened header match. A CSV that half-parses is worse than one that
// fails outright: the operator sees a plausible number and never learns which
// customers were left out.
test('a quoted comma in a name does not shift the phone column', () => {
  const csv = 'Name,Mobile Phone,Notes\n"Doe, John",+919000000001,"member 2024"\n';
  const { contacts, skipped } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, 'Doe, John');
  assert.equal(contacts[0].dialStr, '919000000001');
  assert.equal(skipped.length, 0);
});
test('a doubled quote inside a quoted field is one literal quote', () => {
  const { contacts } = parseCSV(Buffer.from('Name,Phone\n"Ali ""Bo"" Rao",+919000000001\n'));
  assert.equal(contacts[0].name, 'Ali "Bo" Rao');
});
test('reads a modern Google Contacts export', () => {
  const csv = 'First Name,Last Name,Phone 1 - Type,Phone 1 - Value\nAsha,Rao,Mobile,+919000000001\n';
  const { contacts, skipped } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, 'Asha Rao');
  assert.equal(contacts[0].dialStr, '919000000001');
  assert.equal(skipped.length, 0, 'the "- Type" column holds "Mobile", which is not a failed row');
});
test('a row with no usable number is reported, not dropped in silence', () => {
  const csv = 'Name,Mobile Phone\nAsha,+919000000001\nRahul,not-a-number\nPriya,\n';
  const { contacts, skipped } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1);
  assert.equal(skipped.length, 2);
  assert.deepEqual(skipped.map(s => s.row), [3, 4]);
  assert.equal(skipped[0].name, 'Rahul');
});
test('an account number column is never mistaken for a phone number', () => {
  // 11 digits, so normalizePhone would happily accept it. The header match is
  // the only thing standing between a membership id and a message to a stranger.
  const csv = 'Name,Account Number,Mobile Phone\nAsha,12345678901,+919000000001\n';
  const { contacts } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].dialStr, '919000000001');
});
test('two phone columns on one row both count, deduped', () => {
  const csv = 'Name,Mobile Phone,Home Phone\nAsha,+919000000001,+919000000002\nDup,+919000000003,+919000000003\n';
  const { contacts, skipped } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 3);
  assert.equal(skipped.length, 0, 'a duplicate number is not a row that failed to parse');
});
test('a CRLF file does not leave a stray return on the last column', () => {
  const { contacts } = parseCSV(Buffer.from('Name,Mobile Phone\r\nAsha,+919000000001\r\n'));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].dialStr, '919000000001');
});

// Every case below loaded ZERO contacts (or, worse, wrong numbers) before the
// whole-file tokenizer, the delimiter sniff, the UTF-16 decode and the value
// fallback. Each one is a real export format: the reported symptom was
// "uploaded 1000 contacts, the app shows only the old ones".
test('a quoted field may contain newlines — Google Contacts Notes columns do', () => {
  const csv = 'Name,Notes,Mobile Phone\n'
    + 'Asha,"first line\nsecond line",+919000000001\n'
    + 'Rahul,plain,+919000000002\n'
    + 'Meera,"a, comma\nand a line",+919000000003\n';
  const { contacts, skipped } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 3,
    'the per-line splitter parsed a third of such a file and reported the rest as rows with no phone');
  assert.equal(skipped.length, 0);
  assert.equal(contacts[2].dialStr, '919000000003');
});
test('an Excel "Unicode CSV" (UTF-16 with BOM) loads instead of parsing to zero', () => {
  const body = 'Name,Mobile Phone\nAsha,+919000000001\n';
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
  const { contacts } = parseCSV(buf);
  assert.equal(contacts.length, 1, 'decoded as UTF-8 every header check fails on the NUL neighbours');
  assert.equal(contacts[0].dialStr, '919000000001');
});
test('a semicolon-separated file parses on ";" and never fuses the name into the number', () => {
  const { contacts } = parseCSV(Buffer.from('Name;Mobile Phone\nUser7;+91 90000 00001\n'));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].dialStr, '919000000001',
    'split on the wrong delimiter the whole line is one field, and the name\'s digits joined the phone — a message to a stranger');
  assert.equal(contacts[0].name, 'User7');
});
test('a tab-separated file parses on tabs', () => {
  const { contacts } = parseCSV(Buffer.from('Name\tMobile Phone\nAsha\t+919000000001\n'));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].dialStr, '919000000001');
});
test('a bare list of numbers with no header row loads — the first number is not eaten as a header', () => {
  const { contacts, guessedPhone } = parseCSV(Buffer.from('+919000000001\n+919000000002\n'));
  assert.equal(contacts.length, 2);
  assert.equal(contacts[0].name, 'Contact');
  assert.ok(guessedPhone, 'a guess this large is said out loud, never made in silence');
});
test('"Contact Number", "WhatsApp Number" and friends are phone headers', () => {
  for (const h of ['Contact Number', 'Contact No.', 'WhatsApp Number', 'Whatsapp']) {
    const { contacts, guessedPhone } = parseCSV(Buffer.from(`Name,${h}\nAsha,+919000000001\n`));
    assert.equal(contacts.length, 1, `header "${h}" names a phone`);
    assert.equal(guessedPhone, null, 'matched by name, so nothing was guessed');
  }
});
test('a header nothing matches falls back to sniffing the values, and says so', () => {
  const { contacts, guessedPhone } = parseCSV(Buffer.from('Name,Digits\nAsha,+919000000001\nRahul,+919000000002\n'));
  assert.equal(contacts.length, 2, 'the numbers are the point of the file, whatever the column is called');
  assert.match(String(guessedPhone), /Digits/, 'and the operator is told which column was guessed');
});
test('the value sniff never runs when a real phone header exists', () => {
  const csv = 'Name,Account Number,Mobile Phone\nAsha,12345678901,+919000000001\n';
  const { contacts, guessedPhone } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].dialStr, '919000000001', 'the account id stays an account id');
  assert.equal(guessedPhone, null);
});
test('parseCSV counts how many numbers were assumed Indian for lacking a country code', () => {
  const csv = 'name,phone\nAsha,9000000001\nRahul,+91 90000 00002\n';
  assert.equal(parseCSV(Buffer.from(csv)).guessedCountry, 1,
    'one of the two rows carried no country code and was assumed +91 — the operator needs the count, not just a loaded file');
});
test('a fully +-written file guesses no country at all', () => {
  const csv = 'name,phone\nAsha,+919000000001\nRahul,+919000000002\n';
  assert.equal(parseCSV(Buffer.from(csv)).guessedCountry, 0);
});
test('guessedCountry never exceeds the contacts it describes, even when a guessed duplicate collapses away', () => {
  // Two different spellings of the same number — one bare 10-digit, one with a
  // leading zero — both need the +91 guess, and both normalize to one contact.
  const csv = 'name,phone\nAsha,9000000001\nRahul,09000000001\n';
  const { contacts, guessedCountry } = parseCSV(Buffer.from(csv));
  assert.equal(contacts.length, 1, 'the two rows collapse to one contact');
  assert.equal(guessedCountry, 1,
    'a guessed row that turns out to be a duplicate must not inflate the count past what "N of TOTAL numbers" can mean');
});
test('guessedCountry still counts a bare 10-digit number that collides with the toll-free digit pattern', () => {
  const csv = 'name,phone\nAsha,9118001234\n';
  const { contacts, guessedCountry } = parseCSV(Buffer.from(csv));
  assert.equal(contacts[0].dialStr, '919118001234');
  assert.equal(guessedCountry, 1, 'still a guess — the toll-free rule only rejects it once a 91 country code is actually in the number');
});

console.log('\nverifySignature');
{
  const secret = 'test_app_secret';
  const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account' }));
  const good = 'sha256=' + require('node:crypto').createHmac('sha256', secret).update(body).digest('hex');
  test('verifySignature — accepts a correct signature and rejects tampering, wrong/missing secret, bad headers', () => {
    assert.equal(verifySignature(body, good, secret), true, 'accepts a correctly signed body');
    assert.equal(verifySignature(Buffer.from('{"object":"evil"}'), good, secret), false, 'rejects a tampered body');
    assert.equal(verifySignature(body, good, 'other_secret'), false, 'rejects a wrong secret');
    assert.equal(verifySignature(body, undefined, secret), false, 'rejects a missing header');
    assert.equal(verifySignature(body, good, ''), false, 'rejects when no secret is configured');
    assert.equal(verifySignature(body, 'sha256=abc', secret), false, 'rejects a short header without throwing');
  });
}

console.log('\nexplainError');
test('explainError — explains known codes with an action, null for unknown or missing, owns code -1', () => {
  assert.match(explainError(131042), /Billing not set up/, 'explains a known send failure');
  assert.match(explainError(190), /Generate a fresh System User token/, 'includes an action, not just a label');
  assert.equal(explainError(999999), null, 'returns null for an unknown code');
  // -1 is this app's own code for "fetch threw", not one of Meta's. Without an
  // entry the skip report told the operator to look it up in Meta's error
  // reference, which does not list it.
  assert.match(explainError(-1), /Could not reach Meta from this server/, 'explains our own network code rather than blaming Meta');
  assert.doesNotMatch(explainError(-1), /error reference/);
  assert.equal(explainError(undefined), null, 'returns null for a missing code');
});
test('every entry has both a cause and an action', () => {
  for (const [code, v] of Object.entries(META_ERRORS)) {
    assert.equal(v.length, 2, `code ${code} is malformed`);
    assert.ok(v[0].length && v[1].length, `code ${code} has an empty field`);
  }
});

console.log('\ntierToCap');
test('tierToCap — expands K suffixes, reads numeric tiers, null for UNLIMITED/UNKNOWN/undefined', () => {
  assert.equal(tierToCap('TIER_1K'), 1000, 'expands the K suffix');
  assert.equal(tierToCap('TIER_100K'), 100000, 'expands a larger K tier');
  assert.equal(tierToCap('TIER_250'), 250, 'reads a plain numeric tier');
  assert.equal(tierToCap('TIER_UNLIMITED'), null, 'returns null for UNLIMITED so the UI keeps its default');
  assert.equal(tierToCap('UNKNOWN'), null, 'returns null for UNKNOWN');
  assert.equal(tierToCap(undefined), null, 'returns null for undefined');
});

console.log('\nwarm-up ladder');
{
  const restore = { days: [...W.days], enabled: W.enabled, quality: S.quality, cap: S.config.dailyCap };
  const setup = (days, quality = 'GREEN') => { W.days = days; S.quality = quality; W.enabled = true; };

  test('warmupStep/warmupCap — one rung per sending day, from the bottom to the last', () => {
    // day one starts at the bottom rung
    setup([]); assert.equal(warmupCap(), WARMUP_PLAN[0]);
    // a day already sent on keeps its own rung
    setup([todayKey()]);
    assert.equal(warmupStep(), 0, 'today is day 1, not day 2');
    // a fresh day climbs one rung
    setup(['2026-01-01']); assert.equal(warmupCap(), WARMUP_PLAN[1]);
    // climbs one rung per sending day
    setup(['a', 'b', 'c']); assert.equal(warmupCap(), WARMUP_PLAN[3]);
    // the last rung is still the last rung on its own day
    setup(new Array(WARMUP_PLAN.length - 1).fill(0).map((_, i) => 'd' + i));
    assert.equal(warmupCap(), WARMUP_PLAN[WARMUP_PLAN.length - 1]);
  });
  // The regression this exists for: graduation used to be
  // `W.days.length >= WARMUP_PLAN.length`, and markWarmupDay() appends today
  // after the FIRST send of the day — so on the top rung's own day the length
  // reached the plan length one message in and the ceiling lifted for the rest
  // of that day. The top rung was applied to exactly one message and the real
  // ladder was 20 → 50 → 100 → 250 → 500 → uncapped, which is not the ladder
  // the README documents.
  test('the last rung holds for its whole day, not just its first message', () => {
    const earlier = new Array(WARMUP_PLAN.length - 1).fill(0).map((_, i) => 'd' + i);
    setup([...earlier, todayKey()]);        // markWarmupDay has just run
    assert.equal(graduated(), false, 'the top rung has not had its day yet — it is having it');
    assert.equal(warmupCap(), WARMUP_PLAN[WARMUP_PLAN.length - 1],
      'a ceiling that lifts one message into its own day was never a ceiling');
  });
  test('the day after the last rung is off the ladder', () => {
    setup(new Array(WARMUP_PLAN.length).fill(0).map((_, i) => 'd' + i));
    assert.equal(graduated(), true, 'every rung has now HAD its sending day');
    assert.equal(warmupCap(), null);
  });
  // The ladder is a warm-UP, not a permanent ceiling: once every rung has had a
  // sending day the number has proved itself and Meta's own messaging tier is
  // the real limit. Leaving a homemade 1000 on top of it refuses campaigns the
  // account is entitled to send, with nothing on screen saying which cap said no.
  test('graduates once every rung has had a sending day', () => {
    setup(new Array(50).fill(0).map((_, i) => 'd' + i));
    assert.equal(graduated(), true);
    assert.equal(warmupCap(), null, 'a finished ladder is no ceiling at all');
  });
  test('a quality slip puts a graduated number back on the ladder', () => {
    setup(new Array(50).fill(0).map((_, i) => 'd' + i), 'YELLOW');
    assert.equal(graduated(), false, 'falling quality is exactly when volume should come down');
    assert.equal(warmupCap(), WARMUP_PLAN[WARMUP_PLAN.length - 1]);
  });
  test('an unknown quality rating does not hold a finished ladder back', () => {
    // Credentials missing or the Graph call failed. Refusing to graduate on a
    // rating nobody could read would cap a mature number forever on a network
    // blip; only an actual RED or YELLOW is evidence to slow down.
    setup(new Array(50).fill(0).map((_, i) => 'd' + i), null);
    assert.equal(graduated(), true);
  });
  test('warmupCap — quality holds a rung back, never below the bottom rung, disabling lifts the ceiling', () => {
    setup(['a', 'b'], 'RED');    assert.equal(warmupCap(), WARMUP_PLAN[1], 'holds a rung back while quality is RED');
    setup(['a', 'b'], 'YELLOW'); assert.equal(warmupCap(), WARMUP_PLAN[1], 'holds a rung back while quality is YELLOW');
    setup([], 'RED');            assert.equal(warmupCap(), WARMUP_PLAN[0], 'cannot be held below the bottom rung');
    setup([]); W.enabled = false; assert.equal(warmupCap(), null, 'disabling it lifts the ceiling entirely');
  });

  test('effectiveCap — the lower of warm-up and your own cap, and 0 is "no cap of your own", never zero sends', () => {
    setup([]); S.config.dailyCap = 1000;
    assert.equal(effectiveCap(), WARMUP_PLAN[0], 'warm-up is lower on day 1');
    // your own cap wins when it is the stricter one
    setup(['a', 'b', 'c', 'd', 'e']); S.config.dailyCap = 300;
    assert.equal(effectiveCap(), 300);
    // warm-up off falls back to your own cap
    setup([]); W.enabled = false; S.config.dailyCap = 750;
    assert.equal(effectiveCap(), 750);
    // 0 is the operator saying "no cap of mine". It is a value, not a missing
    // one — `if (dailyCap)` in the config route could not express it, so typing 0
    // used to leave the old cap in place with no sign that it had been ignored.
    setup([]); W.enabled = false; S.config.dailyCap = 0;
    assert.equal(effectiveCap(), null, 'null is no ceiling; 0 would read as "send nothing"');
    // the warm-up ceiling still applies when you have set no cap of your own
    setup([]); S.config.dailyCap = 0;
    assert.equal(effectiveCap(), WARMUP_PLAN[0], 'a new number does not skip the ladder by clearing its cap');
    // a finished ladder plus no cap of your own is no cap at all
    setup(new Array(50).fill(0).map((_, i) => 'd' + i)); S.config.dailyCap = 0;
    assert.equal(effectiveCap(), null);
  });

  // The day-start log announces the window the cap in force counts over.
  // capWindow() says which: a rolling 24 hours while the rung governs, the IST
  // day once your own lower cap does. The log named "any 24 hours"
  // unconditionally, which is exactly wrong when your own cap is the one
  // actually counting the calendar day instead.
  test('the day-start log says "today" when your own lower cap governs, not "any 24 hours"', () => {
    const { markWarmupDay, capWindow } = require('./server');
    setup([]); S.config.dailyCap = 0;               // nothing of your own: the rung governs, rolling
    markWarmupDay();
    assert.equal(capWindow(), '24h', 'precondition: the rung is the cap in force');
    assert.match(S.logs[S.logs.length - 1].msg, /at most 20 people in any 24 hours/);

    setup([]); S.config.dailyCap = 5;                // below day 1's rung of 20: your own cap governs
    markWarmupDay();
    assert.equal(capWindow(), 'day', 'precondition: your own lower cap is the one counting');
    assert.match(S.logs[S.logs.length - 1].msg, /at most 20 people today/,
      'your own cap counts the IST day, not a rolling 24 hours, and the log must say so');
  });
  // The shipped default, read from a pristine copy of the module rather than
  // from the S every other test has been writing to. It was 1000, and a number
  // this file invents is a number nothing on screen can explain: it outlived the
  // warm-up ladder in campaign.json, so a graduated number sat at "Meta's tier
  // is the limit now / 0 of 1,000" and campaigns stopped at a thousand with
  // nothing naming what stopped them.
  test('the app ships with no daily cap of its own', () => {
    const id = require.resolve('./src/state');
    const held = require.cache[id];
    delete require.cache[id];
    const fresh = require('./src/state').S;
    require.cache[id] = held;   // everything else still holds the original singleton
    assert.equal(fresh.config.dailyCap, 0,
      'a cap the operator never chose is one they cannot find to turn off');
  });

  Object.assign(W, { days: restore.days, enabled: restore.enabled });
  S.quality = restore.quality; S.config.dailyCap = restore.cap;
}

// warmup.json is the smallest and most losable file in a deployment — it is not
// in the database backup a self-hoster actually takes — and losing it put a
// number that had been sending for months back on rung one at 20 a day, with
// nothing on screen explaining why every campaign suddenly stopped at 20. This
// runs at every boot and can change today's ceiling, and had no test at all.
console.log('\nwarm-up reconciliation against the message rows');
{
  const { reconcileWarmupDays, sendingDays } = require('./server');
  const { FILES } = require('./src/config');
  const fsw = require('node:fs');
  const restore = [...W.days];
  // reconcileWarmupDays writes warmup.json on a change, and that file is the
  // REPO's — the same hazard CLAUDE.md flags for the migrations. Snapshot it and
  // put it back, so a test run cannot alter the ladder on a developer's machine.
  const had  = fsw.existsSync(FILES.warmup);
  const prev = had ? fsw.readFileSync(FILES.warmup) : null;

  const istDay = (d, h = 12) => Date.parse(`${d}T${String(h).padStart(2, '0')}:00:00+05:30`);
  const seed = (wamid, day, { status = 'delivered', type = 'template' } = {}) =>
    db.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status) "
      + "VALUES (?, '919000009999', 'out', ?, 'x', ?, ?)").run(wamid, type, istDay(day), status);

  test('a day is a sending day in IST, not in the server\'s own zone', () => {
    // 23:00 UTC on the 9th is 04:30 IST on the 10th. A server outside India
    // would otherwise credit the ladder for the wrong day.
    db.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status) "
      + "VALUES ('rec-tz', '919000009999', 'out', 'template', 'x', ?, 'delivered')")
      .run(Date.parse('2026-04-09T23:00:00Z'));
    assert.ok(sendingDays().includes('2026-04-10'), 'the IST date is the one the ladder counts');
  });

  test('a day whose every send Meta refused is not a sending day', () => {
    seed('rec-fail', '2026-04-11', { status: 'failed' });
    assert.equal(sendingDays().includes('2026-04-11'), false,
      'no evidence this number sends steadily, which is the only thing the ladder measures');
    seed('rec-mixed', '2026-04-11', { status: 'delivered' });
    assert.ok(sendingDays().includes('2026-04-11'), 'one send that landed is enough');
  });

  test('a day spent answering the inbox is not a sending day', () => {
    seed('rec-text', '2026-04-12', { type: 'text' });
    assert.equal(sendingDays().includes('2026-04-12'), false,
      'free-form replies go out inside the service window and are not the traffic being warmed up');
  });

  test('a lost warmup.json is rebuilt from the message rows', () => {
    W.days = [];
    const r = reconcileWarmupDays();
    assert.ok(r.added > 0, 'the ladder must not restart at rung one because a small file went missing');
    assert.deepEqual(W.days, sendingDays(), 'and it recovers exactly the days that were actually sent on');
  });

  test('it merges rather than replaces, and running it twice writes nothing', () => {
    W.days = ['2019-01-01', ...sendingDays()];   // a day only the file knows about
    const again = reconcileWarmupDays();
    assert.equal(again.added, 0, 'idempotent — it runs at every boot');
    assert.ok(W.days.includes('2019-01-01'),
      'either source knowing about a day is evidence the day happened; rows can age out');
  });

  W.days = restore;
  if (had) fsw.writeFileSync(FILES.warmup, prev); else fsw.rmSync(FILES.warmup, { force: true });
}

console.log('\nIST day arithmetic');
{
  const { IST_OFFSET_MS } = require('./server');
  // 2026-03-15T18:30:00Z is exactly midnight IST on the 16th.
  const midnightIst = Date.parse('2026-03-15T18:30:00Z');

  test('startOfIstDay — midnight, late-day and one-ms-early instants all map to the right IST day', () => {
    assert.equal(startOfIstDay(midnightIst), midnightIst, 'midnight IST is the start of that IST day');
    assert.equal(startOfIstDay(midnightIst + 23 * 3600000), midnightIst, 'an instant late in the IST day still maps back to its own midnight');
    assert.equal(startOfIstDay(midnightIst - 1), midnightIst - 86400000, 'one millisecond earlier belongs to the previous IST day');
  });
  // The server may run anywhere. If this used the host's own zone, the daily
  // counter would roll over at the wrong hour on every deploy outside India.
  test('the answer does not depend on the host time zone', () => {
    const asIst = new Date(startOfIstDay(midnightIst + 3600000) + IST_OFFSET_MS);
    assert.equal(asIst.getUTCHours(), 0);
    assert.equal(asIst.getUTCMinutes(), 0);
  });
  test('the next midnight is a day ahead, with slack so the loop cannot re-park', () => {
    const next = nextIstMidnight(midnightIst + 3600000);
    assert.equal(next, midnightIst + 86400000 + 120000);
    assert.ok(next > startOfIstDay(next) - 1, 'it must land inside the new day, never on the boundary');
  });
}

console.log("\ntoday's send count — refused sends give the slot back");
{
  const { startRun: openRun, recordOutbound: out } = require('./server');
  // A window of its own, well clear of every other test's rows. The suite shares
  // one in-memory database and writes outbound messages throughout, so a window
  // anchored on Date.now() would count whatever the previous block just sent.
  const BASE  = Date.parse('2030-06-01T00:00:00Z');
  const since = BASE - 1;
  const run   = openRun('daily-count');

  test('an accepted send counts', () => {
    out({ wamid: 'day-1', waId: '919600000001', name: 'One', body: 'x', at: BASE, runId: run });
    assert.equal(sentSince(since), 1);
  });
  test('a delivered send still counts', () => {
    applyStatus({ id: 'day-1', status: 'delivered' });
    assert.equal(sentSince(since), 1);
  });
  // The whole point. Meta answers the send with a 200 and a wamid, then refuses
  // to deliver hours later over the status webhook — for the recipient's
  // per-user marketing cap, or on quality grounds. The counter this replaces had
  // already spent that slot and never gave it back, so a day of 800 accepts with
  // 200 refusals parked the loop for the night on 600 real messages.
  test('a send Meta later refuses stops counting against the cap', () => {
    out({ wamid: 'day-2', waId: '919600000002', name: 'Two', body: 'x', at: BASE, runId: run });
    assert.equal(sentSince(since), 2);
    applyStatus({ id: 'day-2', status: 'failed', errors: [{ code: 131049, title: 'refused' }] });
    assert.equal(sentSince(since), 1, 'the refused send must hand its slot back');
  });
  // Counted per person, not per row: the retry ladder writes a second outbound
  // row for the same contact, and Meta's own limit is on unique users per day.
  test('a contact reached on the second attempt costs one slot, not two', () => {
    out({ wamid: 'day-3a', waId: '919600000003', name: 'Three', body: 'x', at: BASE, runId: run });
    applyStatus({ id: 'day-3a', status: 'failed', errors: [{ code: 131049, title: 'refused' }] });
    out({ wamid: 'day-3b', waId: '919600000003', name: 'Three', body: 'x', at: BASE, runId: run });
    assert.equal(sentSince(since), 2, 'One plus Three, each once');
  });
  test('yesterday does not count against today', () => {
    assert.equal(sentSince(BASE + 86400000), 0);
  });
  // Answering a customer inside the 24-hour service window is not marketing, and
  // Meta does not count it against the messaging tier this cap exists to respect.
  // Spending a campaign's allowance on a reply would be the app inventing a limit.
  test('a free-form inbox reply does not spend the campaign allowance', () => {
    out({ wamid: 'day-reply', waId: '919600000004', name: 'Four', type: 'text',
          body: 'sure, here you go', at: BASE, runId: null });
    assert.equal(sentSince(since), 2, 'still One and Three');
  });
  test('the live daily count is the same query, asked about the IST day', () => {
    assert.equal(dailyCount(), sentSince(startOfIstDay()));
  });

  // The ladder counts sending days and warmup.json is the smallest, most losable
  // file in a deployment. The message rows know the same fact.
  test('sending days are read back from the message rows in IST', () => {
    const days = require('./server').sendingDays();
    assert.ok(days.includes('2030-06-01'),
      'a send at midnight UTC on 1 June is 05:30 IST the same day');
    assert.deepEqual(days, [...days].sort(), 'returned in order');
    assert.equal(new Set(days).size, days.length, 'one entry per day');
  });
  test('a day whose only send Meta refused is not a sending day', () => {
    const { recordOutbound: o } = require('./server');
    const lonely = Date.parse('2031-02-02T06:00:00Z');
    o({ wamid: 'lonely-1', waId: '919600000009', name: 'Lone', body: 'x', at: lonely, runId: run });
    assert.ok(require('./server').sendingDays().includes('2031-02-02'));
    applyStatus({ id: 'lonely-1', status: 'failed', errors: [{ code: 131049, title: 'refused' }] });
    assert.equal(require('./server').sendingDays().includes('2031-02-02'), false,
      'a day on which nothing was actually delivered is no evidence the number sends steadily');
  });

  // Meta redelivers statuses and promises no order. A `failed` arriving after
  // `delivered` for the same wamid used to overwrite the status and return a
  // retry descriptor — which walked a contact whose message was on their phone
  // onto the retry ladder, re-sending the same copy every three hours.
  test('a failure webhook landing after delivered is stale and changes nothing', () => {
    out({ wamid: 'day-5', waId: '919600000005', name: 'Five', body: 'x', at: BASE, runId: run });
    applyStatus({ id: 'day-5', status: 'delivered' });
    const r = applyStatus({ id: 'day-5', status: 'failed', errors: [{ code: 131049, title: 'refused' }] });
    assert.equal(r, undefined, 'no descriptor — a delivered message must never be requeued');
    const row = db.prepare('SELECT status, error_code FROM messages WHERE wamid = ?').get('day-5');
    assert.equal(row.status, 'delivered', 'the device acknowledged it; a later failure is the stale event');
    assert.equal(row.error_code, null, 'nothing about the stale failure is recorded on the row');
    assert.equal(sentSince(since), 3, 'the delivered send keeps its cap slot');
  });
  test('a read message shrugs off a stale failure the same way', () => {
    out({ wamid: 'day-6', waId: '919600000006', name: 'Six', body: 'x', at: BASE, runId: run });
    applyStatus({ id: 'day-6', status: 'read' });
    assert.equal(applyStatus({ id: 'day-6', status: 'failed', errors: [{ code: 131049 }] }), undefined);
    assert.equal(db.prepare('SELECT status FROM messages WHERE wamid = ?').get('day-6').status, 'read');
  });

  // ── Meta's window is rolling, and so is the rung's ─────────────────────────
  // Meta counts its messaging limit over a ROLLING 24 hours. While the warm-up
  // rung is the cap in force — a new number, the one with no track record — a
  // calendar-day count let a batch at 23:00 and another at 00:05 put twice the
  // rung inside one rolling window. The operator's own cap is a daily number
  // they chose, so it keeps counting the IST day. Last in this block: the rows
  // below are dated after BASE, and the assertions above count from BASE.
  const DAY = 86400000;
  const { capCount, capWindow, slotFreesAt, SLOT_FREES_SQL } = require('./server');
  const withLadder = (fn) => {
    const saved = { days: [...W.days], enabled: W.enabled, cap: S.config.dailyCap, quality: S.quality };
    try { fn(); } finally {
      Object.assign(W, { days: saved.days, enabled: saved.enabled });
      S.config.dailyCap = saved.cap; S.quality = saved.quality;
    }
  };

  test('the rung counts a rolling 24 hours; your own lower cap counts the IST day', () => withLadder(() => {
    Object.assign(W, { enabled: true, days: ['2026-01-01'] }); S.quality = 'GREEN';
    S.config.dailyCap = 0;
    assert.equal(capWindow(), '24h', 'day 2 with no cap of your own: the warm-up rung is the cap in force');
    assert.equal(capCount(), sentSince(Date.now() - DAY), 'so the count is asked over the last 24 hours');
    S.config.dailyCap = 10;                       // below day 2's rung of 50
    assert.equal(capWindow(), 'day', 'your own lower cap is a daily number you chose — it counts the IST day');
    assert.equal(capCount(), dailyCount(), 'which is exactly today\'s count');
    S.config.dailyCap = 0; W.enabled = false;
    assert.equal(capWindow(), 'day', 'no ceiling of any kind has nothing rolling to count');
  }));

  test('a send 24 hours and a second old has left the rolling count; one a minute inside it has not', () => withLadder(() => {
    Object.assign(W, { enabled: true, days: ['2026-01-01'] }); S.quality = 'GREEN'; S.config.dailyCap = 0;
    const before = capCount();
    out({ wamid: 'roll-old', waId: '919600000021', name: 'Asha', body: 'x', at: Date.now() - DAY - 1000, runId: run });
    assert.equal(capCount(), before, 'a send outside Meta\'s window must not hold one of the rung\'s slots');
    try {
      out({ wamid: 'roll-in', waId: '919600000022', name: 'Rahul', body: 'x', at: Date.now() - DAY + 60000, runId: run });
      assert.equal(capCount(), before + 1, 'one still inside it does, whichever IST day it fell on');
    } finally {
      // Gone once asserted: 'roll-in' leaves the real window a minute from now,
      // and a slot freeing mid-suite would decide how long a later test's loop
      // parks at the ceiling.
      db.prepare("DELETE FROM messages WHERE wamid IN ('roll-old', 'roll-in')").run();
      db.prepare("DELETE FROM threads WHERE wa_id IN ('919600000021', '919600000022')").run();
    }
  }));

  // When the next counted contact leaves the window. A contact stays counted
  // while ANY non-failed send of theirs is inside it, so they leave at their
  // LATEST send + 24h, and the earliest of those is the next free slot. Asked
  // at a fixed instant later than every other row in this shared database.
  test('slotFreesAt — the earliest-leaving contact, at their latest send + 24h + 1s', () => {
    const T = Date.parse('2035-01-01T12:00:00Z'), H = 3600000;
    assert.equal(slotFreesAt(T), null, 'nothing inside the window, nothing to wait for');
    out({ wamid: 'slot-a1', waId: '919600000031', name: 'Asha', body: 'x', at: T - 23 * H, runId: run });
    out({ wamid: 'slot-a2', waId: '919600000031', name: 'Asha', body: 'x', at: T - 2 * H, runId: run });
    assert.equal(sentSince(T - DAY), 1, 'two sends to one person are one of the rung\'s slots');
    assert.equal(slotFreesAt(T), T - 2 * H + DAY + 1000,
      'and it frees at their LATER send — the earlier one leaving the window frees nothing');
    out({ wamid: 'slot-b', waId: '919600000032', name: 'Rahul', body: 'x', at: T - 10 * H, runId: run });
    assert.equal(slotFreesAt(T), T - 10 * H + DAY + 1000, 'the earliest of the contacts\' latest sends is the next free slot');
    out({ wamid: 'slot-c', waId: '919600000033', name: 'Marco', body: 'x', at: T - 20 * H, runId: run });
    applyStatus({ id: 'slot-c', status: 'failed', errors: [{ code: 131049, title: 'refused' }] });
    assert.equal(slotFreesAt(T), T - 10 * H + DAY + 1000,
      'a refused send holds no slot, so it cannot be the one that frees next');
  });

  test('the next free slot is a seek on the cap index — it is asked at every cap park', () => {
    const d = openDb(':memory:');
    const plan = d.prepare('EXPLAIN QUERY PLAN ' + SLOT_FREES_SQL).all(0).map(r => r.detail).join(' | ');
    assert.match(plan, /idx_messages_cap/, 'the last 24 hours are a range on the covering cap index');
    assert.doesNotMatch(plan, /SCAN messages/, 'never a read of the whole message history');
  });
}

console.log('\nthe funnel — every contact in exactly one bucket');
{
  const M = require('./server');
  const { buildRun, recordRecipientSent, recordRecipientSkipped, recordRecipientRetry,
          recordOutbound: out, startRun: openRun } = M;

  // Sums to `total` by construction, which is the contract the dashboard renders.
  // `read` is the one deliberate exception: it is a subset of delivered, so it is
  // left out of the sum rather than counted beside it.
  const sums = f => f.delivered + f.sent + f.pending + f.retrying + f.stopped
                  + f.failed + f.unreachable + f.optedOut;

  let seq = 0;
  const who = n => Array.from({ length: n },
    () => ({ name: `F${seq}`, dialStr: `919500${String(++seq).padStart(6, '0')}` }));

  test('an empty run is all zeroes and no run at all is too', () => {
    assert.deepEqual(funnelForRun(null), funnelForRun(openRun('funnel-empty')));
  });

  test('every outcome lands in its own bucket and the buckets sum to the CSV', () => {
    const run = openRun('funnel-full');
    const p = who(8);
    // Someone an earlier run already found undeliverable: never attempted here,
    // and the reason is the one the operator asked to see broken out.
    M.contacts.disable(p[7].dialStr, 'failed_hard', p[7].name);
    buildRun(run, p, phone => (M.contacts.isDisabled(phone) ? 'disabled' : null));

    // read
    recordRecipientSent(run, p[0].dialStr, 'fn-0');
    out({ wamid: 'fn-0', waId: p[0].dialStr, name: p[0].name, body: 'x', runId: run });
    applyStatus({ id: 'fn-0', status: 'read' });
    // delivered
    recordRecipientSent(run, p[1].dialStr, 'fn-1');
    out({ wamid: 'fn-1', waId: p[1].dialStr, name: p[1].name, body: 'x', runId: run });
    applyStatus({ id: 'fn-1', status: 'delivered' });
    // accepted, no status back yet
    recordRecipientSent(run, p[2].dialStr, 'fn-2');
    out({ wamid: 'fn-2', waId: p[2].dialStr, name: p[2].name, body: 'x', runId: run });
    // on the retry ladder
    recordRecipientRetry(run, p[3].dialStr, 131049, Date.now() + 3600000);
    // attempted, given up on, and it was about the moment rather than the number
    recordRecipientSkipped(run, p[4].dialStr, 'failed', 131000);
    // attempted, and Meta says the number itself cannot receive messages
    recordRecipientSkipped(run, p[5].dialStr, 'skipped', 131026);
    // p[6] untouched — still pending
    // p[7] disabled before the run, reason failed_hard

    const f = funnelForRun(run);
    assert.equal(f.total, 8);
    assert.equal(f.read, 1);
    assert.equal(f.delivered, 2, 'a read message was also delivered');
    assert.equal(f.sent, 1);
    assert.equal(f.retrying, 1);
    assert.equal(f.pending, 1);
    assert.equal(f.failed, 1);
    assert.equal(f.unreachable, 2, 'the 131026 and the contact an earlier run switched off');
    assert.equal(f.optedOut, 0);
    assert.equal(sums(f), f.total,
      'the buckets must account for every contact in the CSV — a number missing here is a number the operator cannot see');
  });

  // The invariant the drill-down rests on. Clicking "12 failed" filters the
  // recipient list on `bucket`, so if the list and the count were built from two
  // readings of the rules an operator would be shown eleven names under a
  // heading that says twelve — and would have no way to tell which was wrong.
  test('the per-contact list groups exactly as the counts count', () => {
    const run = openRun('funnel-agrees');
    const p = who(7);
    M.contacts.disable(p[6].dialStr, 'failed_hard', p[6].name);
    buildRun(run, p, phone => (M.contacts.isDisabled(phone) ? 'disabled' : null));
    recordRecipientSent(run, p[0].dialStr, 'ag-0');
    out({ wamid: 'ag-0', waId: p[0].dialStr, name: p[0].name, body: 'x', runId: run });
    applyStatus({ id: 'ag-0', status: 'read' });
    recordRecipientSent(run, p[1].dialStr, 'ag-1');
    out({ wamid: 'ag-1', waId: p[1].dialStr, name: p[1].name, body: 'x', runId: run });
    applyStatus({ id: 'ag-1', status: 'failed', errors: [{ code: 131049, title: 'x' }] });
    recordRecipientRetry(run, p[2].dialStr, 131049, Date.now() + 3600000);
    recordRecipientSkipped(run, p[3].dialStr, 'skipped', 131026);
    recordRecipientSkipped(run, p[4].dialStr, 'failed', 131000);

    const f    = funnelForRun(run);
    const rows = M.recipientsForRun(run);
    assert.equal(rows.length, f.total, 'one row per contact in the run');

    const counted = {};
    for (const r of rows) counted[r.bucket] = (counted[r.bucket] || 0) + 1;
    for (const k of ['delivered', 'sent', 'pending', 'retrying', 'stopped', 'failed', 'unreachable', 'optedOut']) {
      assert.equal(counted[k] || 0, f[k],
        `the "${k}" list has ${counted[k] || 0} contacts but the card says ${f[k]}`);
    }
    // read stays a subset: the contact is in the delivered list AND flagged read.
    assert.equal(rows.filter(r => r.wasRead).length, f.read);
    assert.equal(rows.filter(r => r.wasRead).every(r => r.bucket === 'delivered'), true);
    // Every row can explain itself — a bare Meta code is not an explanation.
    assert.equal(rows.find(r => r.bucket === 'unreachable' && r.code)?.explanation?.length > 0, true);
  });

  // Every place a run's numbers are read must carry the funnel, or the screen
  // that lost it silently renders zeroes for a run that really sent.
  test('the funnel travels with the run everywhere it is reported', () => {
    const run = openRun('funnel-shape');
    buildRun(run, who(2));
    for (const [where, obj] of [['listRuns', M.listRuns().find(r => r.id === run)],
                                ['runDetail', M.runDetail(run)],
                                ['lastRunSummary', M.lastRunSummary()]]) {
      assert.ok(obj && obj.funnel, `${where} lost the funnel`);
      assert.equal(obj.funnel.total, 2, `${where} reported the wrong total`);
    }
  });

  test('an opt-out is not filed as unreachable', () => {
    const run = openRun('funnel-optout');
    const p = who(1);
    M.contacts.disable(p[0].dialStr, 'opt_out', p[0].name);
    buildRun(run, p, () => 'disabled');
    const f = funnelForRun(run);
    assert.equal(f.optedOut, 1);
    assert.equal(f.unreachable, 0, '"asked us to stop" and "cannot receive messages" are different facts');
    assert.equal(sums(f), f.total);
  });

  // An ATTEMPTED contact reaches optedOut only through bucketOf — the half of the
  // rule SQL cannot express — so 131050 is exactly where the card and the list
  // behind it could disagree, if one asked bucketOf and the other did not.
  test('a contact who turned marketing off is an opt-out in the counts and the list alike', () => {
    const run = openRun('funnel-131050');
    const p = who(3);
    buildRun(run, p);
    recordRecipientSkipped(run, p[0].dialStr, 'failed', 131050);             // met at send time
    recordRecipientSent(run, p[1].dialStr, 'fo-1');                           // accepted, refused by webhook
    out({ wamid: 'fo-1', waId: p[1].dialStr, name: p[1].name, body: 'x', runId: run });
    applyStatus({ id: 'fo-1', status: 'failed', errors: [{ code: 131050, title: 'x' }] });
    recordRecipientSkipped(run, p[2].dialStr, 'skipped', 131026);           // a number that cannot receive

    const f = funnelForRun(run);
    assert.equal(f.optedOut, 2, 'both entrances file a 131050 with the opt-outs');
    assert.equal(f.unreachable, 1, 'only the number Meta cannot deliver to is unreachable');
    assert.equal(sums(f), f.total, 'and the buckets still sum to the list');
    const counted = {};
    for (const r of M.recipientsForRun(run)) counted[r.bucket] = (counted[r.bucket] || 0) + 1;
    for (const k of ['delivered', 'sent', 'pending', 'retrying', 'stopped', 'failed', 'unreachable', 'optedOut']) {
      assert.equal(counted[k] || 0, f[k], `the "${k}" list has ${counted[k] || 0} contacts but the card says ${f[k]}`);
    }
  });

  // A delivery failure the webhook put back on the ladder un-stamps the wamid.
  // The contact is owed another attempt, so they read as retrying rather than as
  // the send Meta already refused.
  test('a contact the webhook requeued reads as retrying, not failed', () => {
    const run = openRun('funnel-requeue');
    const p = who(1);
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'fn-rq');
    out({ wamid: 'fn-rq', waId: p[0].dialStr, name: p[0].name, body: 'x', runId: run });
    assert.equal(funnelForRun(run).sent, 1);
    M.requeueFailedRecipient(run, p[0].dialStr, 'fn-rq', 131049, Date.now() + 3600000);
    const f = funnelForRun(run);
    assert.equal(f.retrying, 1);
    assert.equal(f.failed, 0);
    assert.equal(sums(f), f.total);
  });
}

console.log('\nundeliverable numbers switch themselves off');
{
  const M = require('./server');
  // One decision, three callers — the send response, the delivery-failure
  // webhook, and a test send — so none of them can grow its own idea of which
  // codes mean "this number will never receive a message".
  test('a permanent code disables the contact and records the suppression', () => {
    const phone = '919400000001';
    assert.equal(suppressIfPermanent(phone, 131026, 'Ghost'), true);
    assert.equal(M.contacts.isDisabled(phone), true);
    assert.equal(M.contacts.getRow(phone).disabled_reason, 'failed_hard');
  });
  test('running it again is a no-op, so webhook redeliveries cost nothing', () => {
    assert.equal(suppressIfPermanent('919400000001', 131026, 'Ghost'), false);
  });
  test('a moment-based failure leaves the contact enabled', () => {
    const phone = '919400000002';
    assert.equal(suppressIfPermanent(phone, 131049, 'Busy'), false);
    assert.equal(M.contacts.isDisabled(phone), false,
      'the per-user marketing cap is about this moment — switching the contact off would lose them forever');
  });
  test('a code nobody has classified never writes a customer off', () => {
    const phone = '919400000003';
    assert.equal(suppressIfPermanent(phone, 999999, 'Unknown'), false);
    assert.equal(M.contacts.isDisabled(phone), false);
  });

  // Meta has this one error for several causes and never says which, so neither does the app.
  test('131026 is told as Meta tells it: its three reasons, none chosen, and what to do', () => {
    const says = M.explainError(131026);
    for (const part of [/Meta names three reasons and does not say which/, /the number is not on WhatsApp/, /terms are not accepted on that phone/, /the WhatsApp there is too old/,
      /ask them to update WhatsApp and to accept the terms/, /press Enable beside it under Contacts/]) assert.match(says, part);
    assert.match(says, /too old\. First ask the person in another way than WhatsApp, such as a call, to send you a message on WhatsApp: that shows whether the number is on it\. /, 'what Meta says to do first, and the only step that tells the reasons apart');
    assert.doesNotMatch(says, /quality/, 'Meta does not give that reason');
  });
  test('131062, 131066 and 131052 are told as Meta tells them, each with its own reason', () => {
    const says = M.explainError;
    for (const part of [/^This kind of message cannot go to a user ID /, /it needs a phone number/]) assert.match(says(131062), part);
    assert.doesNotMatch(says(131062), /can only be reached/);
    for (const part of [/the quality of the template/, /the price/, /Neither is a promise/]) assert.match(says(131066), part);
    assert.equal(M.retryReason(131066), 'the template\'s quality or price');
    assert.doesNotMatch(says(131066), /per-user|per-person|Not your error/, 'that limit stays with 131049');
    assert.match(says(131049), /per-user marketing limit/);
    for (const part of [/^A file the customer sent could not be downloaded /, /Ask them to send it another way/]) assert.match(says(131052), part);
    assert.doesNotMatch(says(131052), /attachment|re-upload/i, 'and not one of ours');
  });
  testAsync('a contact Meta could not deliver to is one that could not be reached: in the log, and on every screen that counts them', async () => {
    await withLoop(async () => graphErr({ code: 131026, message: 'Message undeliverable' }), async h => {
      const mark = logMark();
      h.stage([{ dialStr: '919000131026', name: 'Asha' }], 'not-reached');
      h.start();
      await h.until(() => h.M.S.phase === 'done');
      const said = logsAfter(mark).map(l => l.msg);
      assert.ok(said.some(m => /Asha switched off — Meta could not deliver to this number, so no later run will try it$/.test(m)), said.join('\n'));
      assert.ok(said.some(m => /^Done — 1 contacts: .* 1 could not be reached, 0 opted out$/.test(m)), said.join('\n'));
    });
    const read = (...p) => require('fs').readFileSync(require('path').join(__dirname, 'public', ...p), 'utf8').replace(/\{?\/\*[\s\S]*?\*\/\}?|^\s*\/\/.*$/gm, '');
    for (const view of ['dashboard.jsx', 'history.jsx']) {
      const src = read('views', view);
      assert.doesNotMatch(src, /not on WhatsApp/i, view);
      assert.match(src, /<Stat label="Could not be reached" value=\{num\((f\.)?unreachable\)\}/, `${view}: the tile`);
      assert.match(src, /unreachable\)\}<\/strong> could not be reached</, `${view}: the line of a campaign`);
    }
    assert.match(/key: 'unreachable'[\s\S]*?hint: '([^']*)'/.exec(read('ui.jsx'))[1], /^Meta could not deliver to these numbers\./, 'and the breakdown says no more than Meta does');
  });

  // Meta sometimes puts the real reason in error_subcode under a generic code —
  // 100 "invalid parameter" carrying 131026. The skip branch matched on the
  // subcode but reported the CODE, so everything downstream saw 100, which
  // skipDisposition calls 'fix': the number was never switched off, the next run
  // paid to try it again, and the report told the operator to re-check the
  // template.
  testAsync('a skip signalled by subcode is acted on by the code that matched', async () => {
    const phone = '919400000011';
    await withLoop(async () => graphErr({ code: 100, error_subcode: 131026, message: 'x' }), async h => {
      const r = await M.sendTemplate({ name: 'Marco', dialStr: phone });
      assert.equal(r.skip, true, 'the subcode is a skippable code, so this is a skip');
      assert.equal(r.errorCode, 131026,
        'the code acted on is the code that matched — reporting 100 files a dead number under "fix the template"');
      assert.match(r.hint || '', /not on WhatsApp/, 'and the hint explains that code, not the generic one');

      const run = h.stage([{ dialStr: phone, name: 'Marco' }], 'subcode-skip');
      h.start();
      await h.until(() => h.M.S.phase === 'done');
      assert.equal(M.contacts.isDisabled(phone), true,
        'switched off like any other 131026 — or every later run pays to try it again');
      assert.equal(h.row(run, phone).error_code, 131026, 'and the queue row carries the code the report explains');
    });
  });

  // 131050 is the person turning marketing from this business off inside
  // WhatsApp. Switched off by the same one decision, but as an OPT-OUT: filed
  // with the people who asked us to stop, never with the numbers that cannot
  // receive messages — and still off when the next run is staged.
  testAsync('a 131050 at send time switches the contact off as an opt-out, not as unreachable', async () => {
    const phone = '919400000031';
    await withLoop(async () => graphErr({ code: 131050, message: 'Unable to deliver message: the user has stopped marketing messages' }), async h => {
      const run = h.stage([{ dialStr: phone, name: 'Asha' }], 'optout-send');
      h.start();
      await h.until(() => h.M.S.phase === 'done');
      assert.equal(M.contacts.getRow(phone)?.disabled_reason, 'opt_out',
        'they asked to stop — "could not be reached" would be the report inventing a fact about their number');
      const f = M.funnelForRun(run);
      assert.equal(f.optedOut, 1, 'counted with the people who asked us to stop');
      assert.equal(f.unreachable, 0, 'and not as a number Meta cannot deliver to');
      assert.equal(f.delivered + f.sent + f.pending + f.retrying + f.failed + f.unreachable + f.optedOut, f.total,
        'the buckets still sum to the list');
      assert.equal(h.row(run, phone).skipped_reason, 'skipped',
        'a skip, like 131026 — an opt-out is not a failure the operator can fix');
      assert.equal(h.M.S.failLog.some(x => x.phone === phone), false, 'so it stays out of the failure list');

      const next = h.M.stageRun([{ dialStr: phone, name: 'Asha' }], 'optout-next');
      assert.equal(h.row(next, phone).skipped_reason, 'disabled', 'the next run stages them already switched off');
      assert.equal(M.funnelForRun(next).optedOut, 1, 'and counts them as an opt-out there too');
    });
  });

  // The subcode case 3.6 fixed for 131026 applies here too: under a generic 100
  // the person would be filed as "fix the template" and messaged again next run.
  testAsync('a 131050 signalled by subcode is still the person opting out', async () => {
    await withLoop(async () => graphErr({ code: 100, error_subcode: 131050, message: 'x' }), async () => {
      const r = await M.sendTemplate({ name: 'Rahul', dialStr: '919400000032' });
      assert.equal(r.skip, true, 'about the recipient, so a skip');
      assert.equal(r.errorCode, 131050, 'acted on by the code that matched, which is what switches them off as an opt-out');
    });
  });
}

console.log('\nstatus');
const { db: testDb } = require('./server');
const ensureRun = (runId) => {
  try {
    testDb.prepare('INSERT INTO campaign_runs (id, started_at) VALUES (?, ?)').run(runId, Date.now());
  } catch (e) {
    // already exists
  }
};
const seedOut = (wamid, waId = '911', runId = null, status = 'accepted') => {
  if (runId !== null) ensureRun(runId);
  testDb.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES (?,?, 'out','template','hi',1000,?,?)")
        .run(wamid, waId, status, runId);
};
const statusOf = wamid => testDb.prepare('SELECT status, error_code, error_title FROM messages WHERE wamid = ?').get(wamid);
// A run of the test's own, taken from the sequence. These tests used fixed ids
// (7, 9, 10, 11), which only held while no earlier test happened to create that
// many runs: one more run anywhere above, and run 9 was a funnel test's run with
// its own messages, counted into these assertions.
const freshRun = () => Number(testDb.prepare('INSERT INTO campaign_runs (started_at) VALUES (?)')
  .run(Date.now()).lastInsertRowid);

test('status advances sent to delivered to read', () => {
  seedOut('m1');
  applyStatus({ id: 'm1', status: 'sent' });
  assert.equal(statusOf('m1').status, 'sent');
  applyStatus({ id: 'm1', status: 'delivered' });
  assert.equal(statusOf('m1').status, 'delivered');
  applyStatus({ id: 'm1', status: 'read' });
  assert.equal(statusOf('m1').status, 'read');
});
test('a late delivered after read is ignored', () => {
  seedOut('m2');
  applyStatus({ id: 'm2', status: 'read' });
  applyStatus({ id: 'm2', status: 'delivered' });
  assert.equal(statusOf('m2').status, 'read');
});
test('a read with no preceding delivered counts as delivered', () => {
  const run = freshRun();
  seedOut('m3', '911', run);
  applyStatus({ id: 'm3', status: 'read' });
  assert.equal(countsForRun(run).delivered, 1);
});
test('an unknown status value is ignored', () => {
  seedOut('m4', '911', null, 'sent');
  applyStatus({ id: 'm4', status: 'teleported' });
  assert.equal(statusOf('m4').status, 'sent');
});
test('failed records the error code and title', () => {
  seedOut('m5');
  applyStatus({ id: 'm5', status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] });
  const r = statusOf('m5');
  assert.equal(r.status, 'failed');
  assert.equal(r.error_code, 131026);
  assert.equal(r.error_title, 'Message undeliverable');
});
test('a failure after delivered is the stale event and is ignored', () => {
  seedOut('m6');
  applyStatus({ id: 'm6', status: 'delivered' });
  const r = applyStatus({ id: 'm6', status: 'failed', errors: [{ code: 470, title: 'Expired' }] });
  assert.equal(statusOf('m6').status, 'delivered',
    'the device acknowledged receipt — a message cannot un-deliver, so the failure is the lie');
  assert.equal(r, undefined, 'and no retry descriptor, or the ladder would re-send a delivered message');
});
test('failed is terminal — a late delivered or read cannot resurrect it', () => {
  seedOut('m5b');
  applyStatus({ id: 'm5b', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable' }] });
  applyStatus({ id: 'm5b', status: 'delivered' });
  assert.equal(statusOf('m5b').status, 'failed');
  applyStatus({ id: 'm5b', status: 'read' });
  assert.equal(statusOf('m5b').status, 'failed');
});
test('a status for an unknown wamid changes nothing and does not throw', () => {
  assert.doesNotThrow(() => applyStatus({ id: 'never-sent', status: 'read' }));
  assert.equal(statusOf('never-sent'), undefined);
});
// Meta stamps every status with the moment it happened. status_at used to be
// the server's clock at processing time, so a Diagnostics replay days after a
// parser fix re-dated every delivery and failure to the replay day — and that
// is the time runDetail and the downloadable report show.
test('a status keeps the time Meta says it happened, not the time it was processed', () => {
  const statusAt = wamid => testDb.prepare('SELECT status_at FROM messages WHERE wamid = ?').get(wamid).status_at;
  const t0 = 1700000000;   // seconds, the way Meta sends it
  seedOut('ts-deliv'); seedOut('ts-fail'); seedOut('ts-none');
  applyStatus({ id: 'ts-deliv', status: 'delivered', timestamp: String(t0) });
  applyStatus({ id: 'ts-fail', status: 'failed', timestamp: String(t0 + 60),
                errors: [{ code: 131049, title: 'x' }] });
  assert.equal(statusAt('ts-deliv'), t0 * 1000, 'replay must not re-date history to the replay day');
  assert.equal(statusAt('ts-fail'), (t0 + 60) * 1000, 'nor a failure — its time is in the report too');

  const before = Date.now();
  applyStatus({ id: 'ts-none', status: 'sent' });
  assert.ok(statusAt('ts-none') >= before, 'a status with no timestamp is still stamped — with the moment it was seen');
});
test('countsForRun sums per-contact statuses', () => {
  const run = freshRun();
  seedOut('r1', '9111', run); seedOut('r2', '9112', run); seedOut('r3', '9113', run); seedOut('r4', '9114', run);
  applyStatus({ id: 'r1', status: 'read' });
  applyStatus({ id: 'r2', status: 'delivered' });
  applyStatus({ id: 'r3', status: 'failed', errors: [{ code: 1, title: 'x' }] });
  assert.deepEqual(countsForRun(run), { accepted: 4, delivered: 2, read: 1, failed: 1 });
});
// The counts are about people, not rows. A contact the retry ladder reaches on
// a second attempt has TWO outbound rows in one run, and counting rows reported
// three accepted on a run of two while leaving the recovered contact inside
// `failed` beside their own `delivered`.
const laterRun = freshRun();          // shared with the test after this one
test('a contact reached on a later attempt is delivered, not accepted twice and not still failed', () => {
  seedOut('r5a', '9115', laterRun); seedOut('r6', '9116', laterRun);
  applyStatus({ id: 'r5a', status: 'failed', errors: [{ code: 131049, title: 'cap' }] });
  applyStatus({ id: 'r6', status: 'delivered' });
  assert.deepEqual(countsForRun(laterRun), { accepted: 2, delivered: 1, read: 0, failed: 1 },
    'while the retry is still pending the contact is honestly a failure');

  seedOut('r5b', '9115', laterRun);                 // the retry goes out
  applyStatus({ id: 'r5b', status: 'delivered' });
  assert.deepEqual(countsForRun(laterRun), { accepted: 2, delivered: 2, read: 0, failed: 0 },
    'two people were on this run, and both of them heard from us');
});
test('a contact whose every attempt failed stays failed', () => {
  const run = freshRun();
  seedOut('r7a', '9117', run); seedOut('r7b', '9117', run);
  applyStatus({ id: 'r7a', status: 'failed', errors: [{ code: 131049, title: 'cap' }] });
  applyStatus({ id: 'r7b', status: 'failed', errors: [{ code: 131049, title: 'cap' }] });
  assert.deepEqual(countsForRun(run), { accepted: 1, delivered: 0, read: 0, failed: 1 });
});
test('countsForRun on an empty run returns zeros, not nulls', () => {
  assert.deepEqual(countsForRun(999), { accepted: 0, delivered: 0, read: 0, failed: 0 });
});
// Meta's status webhook can beat the send API's own response, and the message
// row only exists once recordOutbound runs — after the send's awaits. A status
// landing in that window used to be logged and dropped, with the envelope
// stamped processed, so not even Replay could bring it back.
// Below the tests above on purpose: they bind run ids 7–11 by hand, and an
// auto-numbered run made before them could take one of those ids.
const newRunRow = label => Number(testDb
  .prepare('INSERT INTO campaign_runs (started_at, label) VALUES (?, ?)').run(Date.now(), label).lastInsertRowid);
test('a status that beats its own send is applied when the send is recorded', () => {
  const runId = newRunRow('race');
  applyStatus({ id: 'wamid.RACE', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)),
                errors: [{ code: 131049, title: 'x' }], recipient_id: '919000004301' });
  assert.equal(statusOf('wamid.RACE'), undefined, 'nothing to update yet — the send has not been recorded');

  const f = recordOutbound({ wamid: 'wamid.RACE', waId: '919000004301', name: 'Asha', body: 'x', runId });
  assert.equal(statusOf('wamid.RACE').status, 'failed', 'the early status is applied, not lost');
  assert.deepEqual(f, { failed: true, waId: '919000004301', runId, wamid: 'wamid.RACE', code: 131049, title: 'x' },
    'and handed back in the shape handleDeliveryFailure takes — a failure the ladder never sees is a contact never retried');

  assert.equal(recordOutbound({ wamid: 'wamid.CALM', waId: '919000004302', name: 'Rahul', body: 'x', runId }), null,
    'a send nothing raced returns null, so the caller has nothing to hand on');
  applyStatus({ id: 'wamid.EARLY-SENT', status: 'sent' });
  assert.equal(recordOutbound({ wamid: 'wamid.EARLY-SENT', waId: '919000004303', name: 'Marco', body: 'x', runId }), null,
    'an early status that is not a failure is applied quietly — there is nothing to retry');
  assert.equal(statusOf('wamid.EARLY-SENT').status, 'sent');
});
// The hold keeps one entry PER STATUS VALUE, not one per wamid (onUnknownStatus
// above) — a send that raced two DIFFERENT statuses before this server had
// recorded it at all has to replay both, in arrival order, when recordOutbound
// finally claims them. Nothing above isolates this: every race test so far
// holds exactly one status ahead of the row.
test('two different statuses held for one wamid are both replayed, in order', () => {
  const runId = newRunRow('race-multi');
  applyStatus({ id: 'wamid.RACE2', status: 'sent' });
  applyStatus({ id: 'wamid.RACE2', status: 'failed', errors: [{ code: 131049, title: 'x' }] });
  assert.equal(statusOf('wamid.RACE2'), undefined, 'still nothing to update — the send has not been recorded');

  const f = recordOutbound({ wamid: 'wamid.RACE2', waId: '919000004305', name: 'Asha', body: 'x', runId });
  assert.equal(statusOf('wamid.RACE2').status, 'failed',
    'both held statuses are replayed in arrival order — sent, then the failure that followed it');
  assert.deepEqual(f, { failed: true, waId: '919000004305', runId, wamid: 'wamid.RACE2', code: 131049, title: 'x' },
    'the descriptor from the SECOND held status is still handed back, so the ladder sees the failure');
});
test('a held failure survives a stale held status that arrived after it', () => {
  const runId = newRunRow('race-stale');
  applyStatus({ id: 'wamid.RACE3', status: 'failed', errors: [{ code: 131049, title: 'x' }] });
  applyStatus({ id: 'wamid.RACE3', status: 'delivered' });      // Meta redelivers and promises no order
  assert.equal(statusOf('wamid.RACE3'), undefined);

  const f = recordOutbound({ wamid: 'wamid.RACE3', waId: '919000004306', name: 'Rahul', body: 'x', runId });
  assert.equal(statusOf('wamid.RACE3').status, 'failed',
    'a device cannot un-receive a message — the stale held "delivered" must not overwrite the failure');
  assert.deepEqual(f, { failed: true, waId: '919000004306', runId, wamid: 'wamid.RACE3', code: 131049, title: 'x' },
    'claimHeld must not let the later no-op status (the || in its loop) erase the earlier failure descriptor');
});
test('the early-status hold is bounded — statuses nobody claims cannot grow it forever', () => {
  // Another tool sending from the same number produces a status for every
  // message it sends, and none of them will ever be claimed. The hold keeps the
  // newest 500. Muted and restored: 501 identical warnings say nothing, and a
  // full ring buffer would break every later test that reads S.logs.
  const logs = S.logs.slice(), out = console.log;
  console.log = () => {};
  try {
    for (let i = 0; i <= 500; i++) applyStatus({ id: `wamid.FLOOD${i}`, status: 'delivered' });
  } finally { console.log = out; S.logs.splice(0, S.logs.length, ...logs); }

  recordOutbound({ wamid: 'wamid.FLOOD0', waId: '919000004304', name: 'Sarah', body: 'x' });
  assert.equal(statusOf('wamid.FLOOD0').status, 'accepted', 'the oldest was let go — the hold is capped, not a leak');
  recordOutbound({ wamid: 'wamid.FLOOD500', waId: '919000004304', name: 'Sarah', body: 'x' });
  assert.equal(statusOf('wamid.FLOOD500').status, 'delivered', 'while the newest is still there to be claimed');
});


console.log('\npricing');
test('rateFor — configured price, case-insensitive, unknown category falls back to the dearest rate', () => {
  PRICES.MARKETING = 0.78;
  assert.equal(rateFor('MARKETING'), 0.78, 'marketing rate comes from the configured price');
  assert.equal(rateFor('marketing'), 0.78, 'category is case-insensitive');
  // an unknown category falls back to the dearest rate, not zero
  PRICES.MARKETING = 0.78; PRICES.UTILITY = 0.115;
  assert.equal(rateFor('NONSENSE'), 0.78);
  assert.equal(rateFor(null), 0.78);
});
// A predicate rather than a Set: the answer lives in SQL now, and lib/ must not
// import the database.
const disabled = (...off) => p => off.includes(p);
test('billableCount — excludes disabled numbers, tolerates an empty list and a missing predicate', () => {
  const contacts = [{ dialStr: '911' }, { dialStr: '922' }, { dialStr: '933' }];
  assert.equal(billableCount(contacts, disabled('922')), 2, 'billable excludes disabled numbers');
  assert.equal(billableCount([{ dialStr: '911' }, { dialStr: '922' }], disabled()), 2, 'billable counts everything when nobody is disabled');
  assert.equal(billableCount([], disabled()), 0, 'billable of an empty list is zero, not NaN');
  assert.equal(billableCount([{ dialStr: '911' }, { dialStr: '922' }]), 2, 'billable with no predicate counts the whole list rather than throwing');
});
test('estimateCost/spentCost/formatMoney — rounds to paise, never negative, failures are free, two decimals', () => {
  assert.equal(estimateCost(988, 0.78), 770.64, 'estimate multiplies and rounds to paise');
  assert.equal(estimateCost(-5, 0.78), 0, 'estimate never goes negative');
  assert.equal(spentCost(529, 0.78), 412.62, 'spend counts delivered only — failures are free');
  assert.equal(spentCost(0, 0.78), 0, 'spend is zero before anything is delivered');
  assert.equal(formatMoney(770.6, '₹'), '₹770.60', 'money is formatted with the currency symbol and two decimals');
});

console.log('\n24-hour reply window');
const HOUR = 3600000;
test('isWindowOpen — no inbound means no window; open up to 23h59m, shut at and past 24h', () => {
  assert.equal(isWindowOpen({ lastInboundAt: 0 }), false, 'a thread with no inbound message has no open window');
  assert.equal(isWindowOpen(null), false);
  const now = Date.now();
  assert.equal(isWindowOpen({ lastInboundAt: now - HOUR }, now), true, 'a reply one hour ago leaves the window open');
  assert.equal(isWindowOpen({ lastInboundAt: now - (24 * HOUR - 60000) }, now), true, 'the window is still open at 23h59m');
  assert.equal(isWindowOpen({ lastInboundAt: now - 24 * HOUR }, now), false, 'the window is shut at exactly 24h');
  assert.equal(isWindowOpen({ lastInboundAt: now - 25 * HOUR }, now), false, 'the window is shut past 24h');
});

// The old S.inbox-backed assertions here (record a reply, redeliver it, count
// unread) moved to the 'inbound' and 'threads' sections below, which exercise
// the same behaviour against SQL instead of the in-memory object recordInbound
// no longer writes to. describeInbound is describe() — a pure function,
// untouched by the storage migration — so those two stay.
console.log('\ninbound messages');
test('describeInbound — a button tap keeps its label, an unsupported type is labelled rather than dropped', () => {
  assert.equal(describeInbound({ type: 'button', button: { text: 'Stop promotions' } }), 'Stop promotions', 'a button tap is described by its label, not left blank');
  assert.equal(describeInbound({ type: 'image' }), '[image]', 'an unsupported type is labelled rather than dropped silently');
});

console.log('\ninbound');
const inbound = (id, from = '919812345678', extra = {}) =>
  recordInbound({ id, from, type: 'text', timestamp: '1700000000', text: { body: 'hello' }, ...extra }, 'Rahul');
const threadRow = waId => testDb.prepare('SELECT * FROM threads WHERE wa_id = ?').get(waId);

test('an inbound message creates the thread and the row', () => {
  const e = inbound('in-1');
  assert.equal(e.dir, 'in');
  assert.equal(e.text, 'hello');
  assert.equal(e.at, 1700000000000);
  const t = threadRow('919812345678');
  assert.equal(t.name, 'Rahul');
  assert.equal(t.unread, 1);
  assert.equal(t.last_inbound_at, 1700000000000);
});
test('a redelivered wamid neither duplicates nor double-counts unread', () => {
  const again = inbound('in-1');
  assert.equal(again, null);
  assert.equal(threadRow('919812345678').unread, 1);
  const n = testDb.prepare("SELECT count(*) AS n FROM messages WHERE wamid = 'in-1'").get().n;
  assert.equal(n, 1);
});
test('a second distinct message increments unread', () => {
  inbound('in-2');
  assert.equal(threadRow('919812345678').unread, 2);
});
test('markRead zeroes unread', () => {
  markRead('919812345678');
  assert.equal(threadRow('919812345678').unread, 0);
});
test('markRead on an unknown thread returns null', () => {
  assert.equal(markRead('910000000000'), null);
});

// "Mark as unread" — the operator read it and wants it back on the pile.
// Required here rather than in the list at the top so these tests sit beside
// the markRead ones they mirror, in one block.
const { markUnread, unreadCount } = require('./server');
test('markUnread puts a read thread back to one unread', () => {
  assert.equal(threadRow('919812345678').unread, 0, 'precondition: markRead above left this thread read');
  const r = markUnread('919812345678');
  assert.equal(r.ok, true, r.error);
  assert.equal(threadRow('919812345678').unread, 1,
    'a read conversation marked unread must count as one, or neither the badge nor the Unread filter shows it');
  markRead('919812345678');
});
test('markUnread never lowers an existing count', () => {
  testDb.prepare("UPDATE threads SET unread = 3 WHERE wa_id = '919812345678'").run();
  assert.equal(markUnread('919812345678').ok, true);
  assert.equal(threadRow('919812345678').unread, 3,
    'max(unread, 1), not = 1: marking a thread with three unread must not quietly claim two of them were read');
  markRead('919812345678');
});
test('markUnread on an unknown thread returns null, as markRead does, and creates nothing', () => {
  assert.equal(markUnread('910000000000'), null, 'the route turns null into its 404 — the same contract as markRead');
  assert.equal(threadRow('910000000000'), undefined,
    'an UPDATE, never an upsert: a number nobody wrote from must not become a conversation by being marked');
});
test('markUnread pushes the thread list once, as markRead does', () => {
  const { setIO } = require('./src/state');
  const heard = [];
  setIO({ emit: (event, payload) => heard.push({ event, payload }) });
  try { markUnread('919812345678'); } finally { setIO(require('./server').io); }
  const pushes = heard.filter(h => h.event === 'inbox');
  assert.equal(pushes.length, 1, 'an open inbox learns about it without a reload — one push, not one per thread');
  assert.equal(pushes[0].payload.threads.find(t => t.waId === '919812345678')?.unread, 1,
    'and the list it pushes already carries the raised count, so the Unread filter shows the thread at once');
  markRead('919812345678');
});
test('the raw envelope is stored for later phases', () => {
  const raw = JSON.parse(testDb.prepare("SELECT raw FROM messages WHERE wamid = 'in-1'").get().raw);
  assert.equal(raw.text.body, 'hello');
});
test('an image records a media row with no bytes fetched', () => {
  const before = global.fetch;
  let called = false;
  global.fetch = () => { called = true; throw new Error('P1 must not call the network'); };
  try {
    recordInbound({ id: 'in-img', from: '919812345678', type: 'image', timestamp: '1700000100',
      image: { id: 'MEDIA-1', mime_type: 'image/jpeg', sha256: 'abc', file_size: 2048 } }, 'Rahul');
  } finally { global.fetch = before; }
  assert.equal(called, false);
  const m = testDb.prepare("SELECT * FROM media WHERE media_id = 'MEDIA-1'").get();
  assert.equal(m.wamid, 'in-img');
  assert.equal(m.mime_type, 'image/jpeg');
  assert.equal(m.file_size, 2048);
  assert.equal(m.path, null);
  assert.equal(m.downloaded_at, null);
});
test('a document records its filename', () => {
  recordInbound({ id: 'in-doc', from: '919812345678', type: 'document', timestamp: '1700000200',
    document: { id: 'MEDIA-2', mime_type: 'application/pdf', filename: 'invoice.pdf' } }, 'Rahul');
  assert.equal(testDb.prepare("SELECT filename FROM media WHERE media_id = 'MEDIA-2'").get().filename, 'invoice.pdf');
});
test('a media message with no id stores the message but no media row', () => {
  recordInbound({ id: 'in-broken', from: '919812345678', type: 'image', timestamp: '1700000300', image: {} }, 'Rahul');
  assert.ok(testDb.prepare("SELECT 1 AS ok FROM messages WHERE wamid = 'in-broken'").get());
  assert.equal(testDb.prepare("SELECT count(*) AS n FROM media WHERE wamid = 'in-broken'").get().n, 0);
});
test('a message with no timestamp falls back to now', () => {
  const before = Date.now();
  const e = recordInbound({ id: 'in-nots', from: '919812345678', type: 'text', text: { body: 'x' } }, 'Rahul');
  assert.ok(e.at >= before);
});
// This section leaves 919812345678 with unread > 0 (four recordInbound calls
// land after the markRead test above). Cleaning that up here — rather than
// leaving it for the next section to blanket-reset away — is what makes this
// section self-contained: any later section that shares the :memory: DB (this
// one included, on a re-run of the suite in one process) sees the thread the
// way an operator who actually read it would, and nobody downstream needs to
// know or care that this section ran first.
markRead('919812345678');

console.log('\nthreads');
// This section owns the 9100000000xx wa_id range and touches nothing outside
// it. A reset scoped to that prefix — rather than a blanket
// `UPDATE threads SET unread = 0` — means a future section inserted anywhere
// before this one keeps whatever thread state it set up; only this section's
// own fixtures get zeroed between runs.
testDb.prepare("UPDATE threads SET unread = 0 WHERE wa_id LIKE '9100000000%'").run();
const seedThread = (waId, name, lastInboundAt, lastAt) =>
  testDb.prepare('INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?,?,0,?,?)')
        .run(waId, name, lastInboundAt, lastAt);

test('summary hides campaign-only threads by default', () => {
  seedThread('910000000001', 'Replied',  1700000000000, 1700000000000);
  seedThread('910000000002', 'BlastOnly', 0,            1700000000000);
  const ids = inboxSummary().threads.map(t => t.waId);
  assert.ok(ids.includes('910000000001'));
  assert.ok(!ids.includes('910000000002'));
});
test('summary all:true shows campaign-only threads', () => {
  const ids = inboxSummary({ all: true }).threads.map(t => t.waId);
  assert.ok(ids.includes('910000000002'));
});
test('summary sorts most recent first', () => {
  seedThread('910000000003', 'Newest', 1700000000000, 1900000000000);
  assert.equal(inboxSummary().threads[0].waId, '910000000003');
});
test('summary carries the last message as the preview', () => {
  testDb.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at) VALUES ('p1','910000000001','in','text','first',1)").run();
  testDb.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at) VALUES ('p2','910000000001','out','text','latest reply',2)").run();
  const t = inboxSummary().threads.find(x => x.waId === '910000000001');
  assert.equal(t.preview, 'latest reply');
  assert.equal(t.lastDir, 'out');
});
test('summary unread is the sum across visible threads', () => {
  // Two threads, both non-zero, so this actually exercises summation — one
  // thread reading back its own value would still pass if unread() summed
  // wrong (e.g. returned the max, or just the first row).
  testDb.prepare("UPDATE threads SET unread = 3 WHERE wa_id = '910000000001'").run();
  testDb.prepare("UPDATE threads SET unread = 2 WHERE wa_id = '910000000003'").run();
  assert.equal(inboxSummary().unread, 5);
  testDb.prepare("UPDATE threads SET unread = 0 WHERE wa_id IN ('910000000001', '910000000003')").run();
});
test('markUnread shows in summary() and in unreadCount(), which the nav badge reads', () => {
  const before = { list: inboxSummary().unread, badge: unreadCount() };
  assert.equal(markUnread('910000000001').ok, true);
  assert.equal(inboxSummary().threads.find(t => t.waId === '910000000001').unread, 1,
    'the thread list carries it — that is what the Unread filter and its count are made of');
  assert.equal(inboxSummary().unread, before.list + 1, 'the list total moves by exactly one');
  assert.equal(unreadCount(), before.badge + 1,
    'and so does unreadCount(), which buildState publishes as the nav badge instead of rebuilding summary()');
  markRead('910000000001');
});
test('markUnread refuses a thread nobody has written in from, so the badge cannot count one the list hides', () => {
  // 'BlastOnly' above: a campaign send gave it a thread, but it never replied.
  const before = unreadCount();
  const r = markUnread('910000000002');
  assert.equal(r.ok, false,
    'the replied-only list never shows this thread, so an unread on it is a badge nobody can find to clear');
  assert.ok(r.error && r.error.length > 20, 'refused with a sentence the route can hand the operator');
  assert.equal(threadRow('910000000002').unread, 0, 'and nothing was written');
  assert.equal(unreadCount(), before, 'the nav badge did not move');
  assert.equal(unreadCount(), inboxSummary().unread,
    'unreadCount() sums every thread and the list only replied ones — they agree only while unread stays on replied threads');
});

// Over real HTTP: the normalised number, the 404 sentence and the badge
// broadcast are the route's job, not the service's. The fixtures are seeded
// inside each test because async tests run after every synchronous one.
{
  const http = require('http');
  const { CFG } = require('./src/config');
  const { setIO } = require('./src/state');
  const withServer = async fn => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    try { await fn(`http://127.0.0.1:${s.address().port}`, { cookie: `wa_session=${createSession()}` }); }
    finally { s.close(); CFG.appPassword = savedPw; }
  };

  testAsync('POST /api/inbox/:waId/unread marks a read conversation unread and tells the nav badge', async () => {
    seedThread('910000000011', 'Asha', 1600000000000, 1600000000000);
    const heard = [];
    try {
      await withServer(async (base, cookie) => {
        // Typed the way an operator pastes a number. The route normalises it
        // exactly as GET /inbox/:waId does, or it marks a thread that is not
        // the one on screen.
        const url = `${base}/api/inbox/${encodeURIComponent('+91 00000 00011')}/unread`;
        assert.equal((await fetch(url, { method: 'POST' })).status, 401,
          'an anonymous caller must not be able to change what the operator sees as unread');

        const badgeBefore = buildState().inboxUnread;
        setIO({ emit: (event, payload) => heard.push({ event, payload }) });
        const r = await fetch(url, { method: 'POST', headers: cookie });
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.ok, true, body.error);
        assert.equal(threadRow('910000000011').unread, 1, 'the formatted number reached the stored thread');
        assert.equal(buildState().inboxUnread, badgeBefore + 1,
          'the state the nav badge renders carries the new count');
        // broadcast() is coalesced, so the push can trail the response by one
        // window (250 ms, or 4× a slow rebuild). Three seconds out-margins it.
        const told = () => heard.some(h => h.event === 'state' && h.payload.inboxUnread === badgeBefore + 1);
        for (let waited = 0; !told() && waited < 3000; waited += 25) await new Promise(r2 => setTimeout(r2, 25));
        assert.ok(told(), 'the route broadcasts, or the nav badge keeps the old number until something else happens');
      });
    } finally { setIO(require('./server').io); markRead('910000000011'); }
  });

  testAsync('POST /api/inbox/:waId/unread answers 404 for an unknown number and 400 for a campaign-only thread', async () => {
    seedThread('910000000012', 'Rahul', 0, 1600000000000);   // only ever received a campaign send
    await withServer(async (base, cookie) => {
      const post = waId => fetch(`${base}/api/inbox/${waId}/unread`, { method: 'POST', headers: cookie });

      const unknown = await post('910000000019');
      assert.equal(unknown.status, 404, 'a number with no conversation is not found, as GET /inbox/:waId says');
      const u = await unknown.json();
      assert.equal(u.ok, false);
      assert.match(u.error, /conversation/i,
        'the route\'s own sentence — the /api catch-all also answers 404, but for a mistyped endpoint');
      assert.equal(threadRow('910000000019'), undefined, 'and no thread was created for it');

      const blast = await post('910000000012');
      assert.equal(blast.status, 400, 'refused: the thread exists, but the inbox list never shows it');
      const b = await blast.json();
      assert.equal(b.ok, false);
      assert.ok(b.error && b.error.length > 20, 'with a sentence, not a bare status');
      assert.equal(threadRow('910000000012').unread, 0, 'and nothing was written');
    });
  });
}
test('the window is open inside 24h and closed outside it', () => {
  const now = 1700000000000;
  seedThread('910000000004', 'Fresh', now - 1000, now);
  seedThread('910000000005', 'Stale', now - 25 * 3600 * 1000, now);
  const t = inboxSummary({ now });
  assert.equal(t.threads.find(x => x.waId === '910000000004').windowOpen, true);
  assert.equal(t.threads.find(x => x.waId === '910000000005').windowOpen, false);
});
test('the window boundary holds exactly at WINDOW_MS', () => {
  const now = 1700000000000;
  const WINDOW = 24 * 60 * 60 * 1000;
  seedThread('910000000006', 'Edge', now - WINDOW + 1, now);
  seedThread('910000000007', 'Past', now - WINDOW,     now);
  const t = inboxSummary({ now });
  assert.equal(t.threads.find(x => x.waId === '910000000006').windowOpen, true);
  assert.equal(t.threads.find(x => x.waId === '910000000007').windowOpen, false);
});
test('thread returns messages oldest first in the shape the UI reads', () => {
  const t = inboxThread('910000000001');
  assert.equal(t.name, 'Replied');
  assert.equal(t.messages[0].id, 'p1');
  assert.equal(t.messages[0].text, 'first');
  assert.equal(t.messages[1].id, 'p2');
  assert.equal(t.messages[1].dir, 'out');
  assert.ok('status' in t.messages[1]);
});
test('thread returns null for an unknown number', () => {
  assert.equal(inboxThread('910000009999'), null);
});
test('there is no per-thread message cap — a page is a page, not a ceiling', () => {
  for (let i = 0; i < 250; i++) {
    testDb.prepare('INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(`bulk-${i}`, '910000000008', 'in', 'text', `m${i}`, 1000 + i);
  }
  seedThread('910000000008', 'Chatty', 1700000000000, 1700000000000);
  assert.equal(inboxThread('910000000008').total, 250, 'all 250 are still there');
  // Walk the whole transcript a page at a time and confirm nothing is lost
  // between pages — the failure this keyset cursor exists to prevent.
  const seen = [];
  let before = null, guard = 0;
  do {
    const page = inboxThread('910000000008', { before, limit: 30 });
    seen.push(...page.messages.map(m => m.id));
    before = page.nextBefore;
  } while (before && ++guard < 20);
  assert.equal(new Set(seen).size, 250, 'every message is reachable by paging, exactly once');
});

// ── P4: search and pagination ─────────────────────────────────────────────────
console.log('\ninbox — pagination');
{
  // A conversation where several messages share one timestamp. Meta sends whole
  // seconds, so this is the normal case in a busy thread, not a contrived one —
  // and a cursor on `at` alone would silently drop every message that ties with
  // a page boundary.
  seedThread('910000007777', 'Paged', 1700000000000, 1700000000000);
  for (let i = 0; i < 7; i++) {
    testDb.prepare('INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(`pg-${i}`, '910000007777', 'in', 'text', `msg ${i}`, 5000 + Math.floor(i / 3) * 1000);
  }

  test('a thread opens on its newest page, oldest first within it', () => {
    const t = inboxThread('910000007777', { limit: 3 });
    assert.equal(t.messages.length, 3);
    assert.deepEqual(t.messages.map(m => m.id), ['pg-4', 'pg-5', 'pg-6'],
      'the three newest, in reading order');
    assert.equal(t.total, 7, 'and it still says how many there are in total');
    assert.equal(t.hasMore, true);
    assert.ok(t.nextBefore);
  });

  test('paging back reaches every message exactly once, across timestamp ties', () => {
    const seen = [];
    let before = null, guard = 0;
    do {
      const page = inboxThread('910000007777', { before, limit: 3 });
      seen.push(...page.messages.map(m => m.id));
      before = page.nextBefore;
    } while (before && ++guard < 10);
    assert.equal(seen.length, 7);
    assert.equal(new Set(seen).size, 7, 'no message is skipped and none is repeated');
  });

  test('the last page reports no more, and hands back no cursor', () => {
    let before = null, page, guard = 0;
    do { page = inboxThread('910000007777', { before, limit: 3 }); before = page.nextBefore; }
    while (before && ++guard < 10);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextBefore, null, 'a cursor that leads nowhere would page forever');
  });

  test('a junk cursor is ignored rather than throwing', () => {
    for (const junk of ['nonsense', '12:', ':45', '-1:-1', 'a:b', '']) {
      const t = inboxThread('910000007777', { before: junk, limit: 3 });
      assert.equal(t.messages.length, 3, `"${junk}" should fall back to the newest page`);
    }
  });

  test('a page size beyond the ceiling is clamped, not honoured', () => {
    // The ceiling is what stops a crafted request pulling a 200k-row thread
    // into memory in one response.
    assert.ok(inboxThread('910000000008', { limit: 99999 }).messages.length <= 200);
  });
}

console.log('\ninbox — search');
{
  seedThread('910000008881', 'Asha Rao',  1700000000000, 1700000000000);
  seedThread('910000008882', 'Rahul Mehta', 1700000000000, 1700000000000);
  const say = (wamid, waId, body, at) =>
    testDb.prepare('INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(wamid, waId, 'in', 'text', body, at);
  say('s-1', '910000008881', 'my invoice never arrived', 9000);
  say('s-2', '910000008881', 'thanks for the invoice',   9001);
  say('s-3', '910000008882', 'where is the receipt',      9002);
  say('s-4', '910000008882', 'discount was 50% off',      9003);
  say('s-5', '910000008882', 'my_order failed',           9004);

  test('a global search finds the word wherever it was said', () => {
    const r = inboxSearch('invoice');
    assert.equal(r.messages.length, 2);
    assert.ok(r.messages.every(m => m.waId === '910000008881'));
    assert.equal(r.messages[0].name, 'Asha Rao', 'results name the person, not just the number');
  });

  test('search is newest first', () => {
    const r = inboxSearch('invoice');
    assert.ok(r.messages[0].at >= r.messages[1].at);
  });

  test('scoping to a thread excludes every other conversation', () => {
    assert.equal(inboxSearch('the', { waId: '910000008882' }).messages
      .every(m => m.waId === '910000008882'), true);
    assert.equal(inboxSearch('invoice', { waId: '910000008882' }).messages.length, 0);
  });

  // % and _ are LIKE wildcards. Unescaped, "50%" matches every message ever
  // sent — which reads as a broken search rather than a broken query.
  test('a percent sign is a literal, not a wildcard', () => {
    const r = inboxSearch('50%');
    assert.equal(r.messages.length, 1);
    assert.equal(r.messages[0].id, 's-4');
  });

  test('an underscore is a literal, not a single-character wildcard', () => {
    const r = inboxSearch('my_order');
    assert.equal(r.messages.length, 1, 'unescaped, this would also match "my order"');
    assert.equal(r.messages[0].id, 's-5');
  });

  test('a backslash does not corrupt the escape sequence', () => {
    assert.doesNotThrow(() => inboxSearch('back\\slash'));
    assert.doesNotThrow(() => inboxSearch('\\'));
  });

  test('a global search also finds people by name and by number', () => {
    const byName = inboxSearch('Rahul');
    assert.ok(byName.people.some(p => p.waId === '910000008882'));
    const byNumber = inboxSearch('910000008881');
    assert.ok(byNumber.people.some(p => p.waId === '910000008881'));
  });

  test('a thread-scoped search returns no people — you know who it is', () => {
    assert.deepEqual(inboxSearch('Rahul', { waId: '910000008882' }).people, []);
  });

  test('one character is refused rather than matching most of the database', () => {
    const r = inboxSearch('a');
    assert.equal(r.tooShort, true);
    assert.deepEqual(r.messages, []);
  });

  test('an empty or missing query is not an error', () => {
    for (const q of ['', '   ', null, undefined]) {
      assert.equal(inboxSearch(q).tooShort, true);
    }
  });

  test('a term that matches nothing is an empty result, not a failure', () => {
    const r = inboxSearch('zzzznothinghere');
    assert.equal(r.tooShort, false);
    assert.deepEqual(r.messages, []);
    assert.deepEqual(r.people, []);
  });
}

// ── Everyone a message went to, and how far it got ────────────────────────────
// "I never got it" is asked about people who did not write in, so the replied list cannot answer it.
console.log('\ninbox: everyone a message went to');
{
  const { everyone, EVERYONE_SQL } = require('./src/services/inbox');
  const fs = require('fs'), path = require('path');
  const T = 4e12;   // far ahead, so these people come before all that other sections left in the shared database
  const id = n => `9199000000${String(n).padStart(2, '0')}`;
  const person = (n, name, { lastIn = 0, lastAt = T } = {}) => seedThread(id(n), name, lastIn, lastAt);
  const put = (wamid, n, dir, body, at, more = {}) => testDb.prepare(`INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, status_at, delivered_at, error_code, error_title)
    VALUES (?, ?, ?, 'template', ?, ?, ?, ?, ?, ?, ?)`).run(wamid, id(n), dir, body, at, more.status ?? null, more.statusAt ?? null, more.deliveredAt ?? null, more.code ?? null, more.title ?? null);
  const wipe = () => testDb.exec("DELETE FROM messages WHERE wa_id LIKE '9199000000%'; DELETE FROM threads WHERE wa_id LIKE '9199000000%'");
  const mine = r => r.people.filter(p => p.waId.startsWith('9199000000'));
  const seed = () => {
    person(1, 'Asha Traders'); put('ev-1', 1, 'out', 'Your order 7001 has left', T + 9000, { status: 'read', statusAt: T + 9700, deliveredAt: T + 9100 });
    person(2, 'Rahul Stores'); put('ev-2', 2, 'out', 'Your order 7002 has left', T + 8000, { status: 'delivered', statusAt: T + 8100, deliveredAt: T + 8100 });
    person(3, 'Marco Foods');  put('ev-3', 3, 'out', 'Your order 7003 has left', T + 7000, { status: 'accepted' });
    person(4, 'Sarah and Sons', { lastAt: 0 });   // as applyStatus leaves a thread whose only message was refused
    put('ev-4', 4, 'out', 'Your order 7004 has left', T + 6000, { status: 'failed', statusAt: T + 6500, code: 131026, title: 'Message undeliverable' });
    person(5, 'Only wrote in', { lastIn: T + 5000 }); put('ev-5', 5, 'in', 'Is anyone there?', T + 5000);
    person(6, 'Wrote back', { lastIn: T + 4000 });
    put('ev-6', 6, 'out', 'Your order 7006 has left', T + 3000, { status: 'read', statusAt: T + 3500, deliveredAt: T + 3100 });
    put('ev-7', 6, 'in', 'Got it, thanks', T + 4000);
  };
  const seeded = fn => () => { try { seed(); return fn(); } finally { wipe(); } };

  test('everyone: who never replied is listed with who did, and so is who was only ever refused, the newest first', seeded(() => {
    const p = mine(everyone());
    assert.deepEqual(p.map(x => [x.name, x.out?.status ?? null]), [
      ['Asha Traders', 'read'], ['Rahul Stores', 'delivered'], ['Marco Foods', 'sent'], ['Sarah and Sons', 'failed'], ['Only wrote in', null], ['Wrote back', 'read'],
    ], 'taken by Meta reads as sent, and a person nothing was sent to has no such state');
    assert.equal(p[3].lastAt, T + 6000, 'a refused message is news here, though the thread clock leaves it out');
    const replied = inboxSummary().threads.map(t => t.waId);
    assert.deepEqual([1, 2, 3, 4, 5, 6].filter(n => replied.includes(id(n))), [5, 6], 'the list as it was still holds only who wrote in');
  }));

  test('everyone: a row has the time of each step, and of a refusal what Meta said and what to do', seeded(() => {
    const [asha, , marco, sarah] = mine(everyone());
    assert.deepEqual(asha.out, { status: 'read', at: T + 9000, deliveredAt: T + 9100, readAt: T + 9700, refused: null });
    assert.deepEqual(marco.out, { status: 'sent', at: T + 7000, deliveredAt: null, readAt: null, refused: null });
    assert.deepEqual([sarah.out.status, sarah.out.refused.at, sarah.out.refused.code, sarah.out.refused.title], ['failed', T + 6500, 131026, 'Message undeliverable']);
    assert.match(sarah.out.refused.hint, /WhatsApp/, 'the app\'s own words for the code, not the code alone');
  }));

  test('everyone: the preview is what was really said, so a refused message is not in it', seeded(() => {
    const by = Object.fromEntries(mine(everyone()).map(p => [p.name, [p.lastDir, p.preview]]));
    assert.deepEqual(by['Asha Traders'], ['out', 'Your order 7001 has left']);
    assert.deepEqual(by['Wrote back'], ['in', 'Got it, thanks']);
    assert.deepEqual(by['Sarah and Sons'], [null, ''], 'the one rule for every place that shows the conversation');
  }));

  test('everyone: page after page reaches each person exactly once, also where times tie, and says how many are left', () => {
    try {
      for (let n = 1; n <= 11; n++) { person(n, `P${n}`); put(`pg-ev-${n}`, n, 'out', 'x', T + Math.floor(n / 4) * 1000, { status: 'sent' }); }
      const seen = [], left = [];
      for (let before = null, i = 0; i < 4; i++) {
        const page = everyone({ before, limit: 3 });
        seen.push(...mine(page).map(p => p.waId)); left.push(page.left); before = page.nextBefore;
      }
      assert.equal(seen.length, 11);
      assert.equal(new Set(seen).size, 11, 'nobody skipped and nobody twice');
      assert.deepEqual(left.map(n => left[0] - n), [0, 3, 6, 9], 'each page takes its rows off the count');
      const all = everyone({ limit: 200 });
      assert.ok(all.people.length <= 200 && everyone({ limit: 99999 }).people.length <= 200, 'a crafted request cannot pull everybody at once');
      for (const junk of ['nonsense', '12:', ':45', '']) assert.equal(everyone({ before: junk, limit: 3 }).people[0].waId, all.people[0].waId, `"${junk}" is the first page`);
    } finally { wipe(); }
  });

  test('everyone: a message between two pages moves that person up and hides nobody else', () => {
    try {
      for (let n = 1; n <= 6; n++) { person(n, `P${n}`); put(`mv-${n}`, n, 'out', 'x', T + 7000 - n * 1000, { status: 'sent' }); }
      const first = everyone({ limit: 3 });
      put('mv-new', 5, 'out', 'again', T + 9000, { status: 'sent' });
      const second = everyone({ before: first.nextBefore, limit: 3 });
      assert.deepEqual(mine(second).map(p => p.name), ['P4', 'P6'], 'P5 is at the top now, where the screen asks again');
      assert.equal(everyone({ limit: 1 }).people[0].name, 'P5');
    } finally { wipe(); }
  });

  test('everyone: each person costs a look into the index, so it stays quick with thousands of them and years of messages', () => {
    const d = openDb(':memory:');
    const plan = d.prepare('EXPLAIN QUERY PLAN ' + EVERYONE_SQL).all({ at: null, id: '', n: 50 }).map(r => r.detail).join(' | ');
    assert.doesNotMatch(plan, /SCAN m\b|SCAN o\b|SCAN messages/, plan);
    assert.match(plan, /idx_messages_thread/);
    d.close();
  });

  test('everyone: only its own request builds it, never a push or the state every message sends out', () => {
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const users = walk(path.join(__dirname, 'src')).filter(f => /\beveryone\(/.test(fs.readFileSync(f, 'utf8'))).map(f => path.relative(__dirname, f));
    assert.deepEqual(users.sort(), ['src/routes/inbox.js', 'src/services/inbox.js'], 'it grows with every campaign; a push of it would slow every send');
  });

  test('a chat has the times each message of ours was delivered and read', seeded(() => {
    const [m] = inboxThread(id(1)).messages;
    assert.deepEqual([m.status, m.at, m.deliveredAt, m.readAt], ['read', T + 9000, T + 9100, T + 9700]);
    const [said] = inboxThread(id(5)).messages;
    assert.deepEqual([said.deliveredAt, said.readAt], [null, null], 'nothing of the kind on what a customer wrote');
    assert.equal(inboxThread(id(2)).messages[0].readAt, null, 'the time it was delivered is not a time it was read');
  }));

  test('a chat lists its refused messages apart from the conversation, with Meta\'s reason, the newest 20', () => {
    try {
      person(4, 'Sarah and Sons', { lastAt: 0 });
      for (let i = 1; i <= 25; i++) put(`rf-${i}`, 4, 'out', `try ${i}`, T + i * 1000, { status: 'failed', statusAt: T + i * 1000 + 500, code: 131026, title: 'Message undeliverable' });
      for (let i = 1; i <= 3; i++) put(`ok-${i}`, 4, 'out', `arrived ${i}`, T + i, { status: 'delivered', statusAt: T + i, deliveredAt: T + i });
      const t = inboxThread(id(4), { limit: 2 });
      assert.deepEqual(t.messages.map(m => m.text), ['arrived 2', 'arrived 3'], 'the conversation holds what arrived and nothing else');
      assert.equal(t.undelivered, 25);
      assert.equal(t.refused.length, 20);
      assert.deepEqual([t.refused[0].id, t.refused[0].text, t.refused[0].at, t.refused[0].code, t.refused[0].title], ['rf-25', 'try 25', T + 25000, 131026, 'Message undeliverable']);
      assert.match(t.refused[0].hint, /WhatsApp/);
      assert.deepEqual(inboxThread(id(4), { limit: 2, before: t.nextBefore }).refused, [], 'once, with the newest page, and not again with each older one');
    } finally { wipe(); }
  });

  test('an add-on can name the file that went with a message of ours, and a fault in it costs the link, not the chat', seeded(() => {
    const { addFileLookup } = require('./src/services/inbox');
    const file = { name: 'Invoice 7001.pdf', href: '/api/some-add-on/file?of=7001' };
    assert.equal(inboxThread(id(1)).messages[0].file, null, 'without an add-on there is nothing to name');
    addFileLookup(wamid => { if (wamid === 'ev-2') throw new Error('its table is gone'); return wamid === 'ev-1' || wamid === 'ev-7' ? file : undefined; });
    assert.deepEqual(inboxThread(id(1)).messages[0].file, file);
    const mark = logMark();
    for (let i = 0; i < 3; i++) assert.deepEqual(inboxThread(id(2)).messages.map(m => [m.text, m.file]), [['Your order 7002 has left', null]]);
    assert.equal(logsAfter(mark).filter(l => /add-on.*its table is gone/.test(l.msg)).length, 1, 'told once: an open chat asks every half minute');
    assert.deepEqual(inboxThread(id(6)).messages.map(m => m.file), [null, null], 'a message we sent without one, and what a customer wrote');
  }));

  test('search finds people who never replied, also one whose only message was refused, by name and by number', seeded(() => {
    for (const [q, n] of [['Asha Traders', 1], ['Sarah and', 4], [`+91 ${id(4).slice(2)}`, 4]])
      assert.ok(inboxSearch(q).people.some(p => p.waId === id(n)), `"${q}"`);
  }));

  test('search shows ten people and says when more match, so a customer further down is not taken for missing', () => {
    try {
      for (let n = 1; n <= 11; n++) person(n, `Zephyr Stores ${n}`, { lastAt: T + n });
      const r = inboxSearch('zephyr');
      assert.deepEqual([r.people.length, r.people[0].name, r.morePeople], [10, 'Zephyr Stores 11', true]);
      assert.equal(inboxSearch('zephyr stores 1').morePeople, false, 'three match, and all three are there');
      assert.equal(inboxSearch('z').morePeople ?? false, false);
    } finally { wipe(); }
  });

  testAsync('everyone and a look at a chat over HTTP: behind the password, a page at a time, and a look changes nothing', async () => {
    const { CFG } = require('./src/config');
    const { setIO } = require('./src/state');
    const savedPw = CFG.appPassword, heard = [];
    CFG.appPassword = 'test-password';
    const s = require('http').createServer(app);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    try {
      seed();
      const base = `http://127.0.0.1:${s.address().port}/api`, headers = { cookie: `wa_session=${createSession()}` };
      const get = async p => (await fetch(base + p, { headers })).json();
      assert.equal((await fetch(`${base}/inbox/everyone`)).status, 401, 'numbers and names of customers');
      const first = await get('/inbox/everyone?limit=2');
      assert.deepEqual(first.people.map(p => p.name), ['Asha Traders', 'Rahul Stores'], 'its own address, not the chat of a person called "everyone"');
      const next = await get(`/inbox/everyone?limit=2&before=${encodeURIComponent(first.nextBefore)}`);
      assert.deepEqual(next.people.map(p => p.name), ['Marco Foods', 'Sarah and Sons']);

      testDb.prepare('UPDATE threads SET unread = 2 WHERE wa_id = ?').run(id(5));
      setIO({ emit: event => heard.push(event) });
      const look = await get(`/inbox/${id(5)}?peek=1`);
      assert.equal(look.messages.at(-1).text, 'Is anyone there?');
      assert.deepEqual([threadRow(id(5)).unread, heard], [2, []], 'the look every half minute at an open chat is not somebody reading it, and pushes no list to every screen');
      await get(`/inbox/${id(5)}`);
      assert.equal(threadRow(id(5)).unread, 0, 'opening it still is');
    } finally { setIO(require('./server').io); s.close(); CFG.appPassword = savedPw; wipe(); }
  });
}

console.log('\nauthentication');
test('the right password is accepted', () => {
  process.env.APP_PASSWORD = 'correct horse';
  require('./src/config').CFG.appPassword = 'correct horse';
  assert.equal(checkPassword('correct horse'), true);
});
test('a wrong password is rejected', () => assert.equal(checkPassword('wrong horse'), false));
test('a password of a different length is rejected without throwing', () => {
  assert.equal(checkPassword('x'), false);
  assert.equal(checkPassword(''), false);
  assert.equal(checkPassword(undefined), false);
});
test('no password configured means nothing authenticates', () => {
  const cfg = require('./src/config').CFG;
  const saved = cfg.appPassword;
  cfg.appPassword = '';
  assert.equal(checkPassword(''), false);
  assert.equal(checkPassword('anything'), false);
  cfg.appPassword = saved;
});
test('a fresh session token validates', () => {
  const t = createSession();
  assert.equal(validSession(t), true);
});
test('an unknown token does not validate', () => assert.equal(validSession('deadbeef'), false));
test('a destroyed session stops validating', () => {
  const t = createSession();
  destroySession(t);
  assert.equal(validSession(t), false);
});

console.log('\nconfig — where the app listens and where it writes');
{
  // A pristine config for one environment, without disturbing the singleton
  // every other module already holds.
  const configWith = env => {
    const id = require.resolve('./src/config');
    const held = require.cache[id];
    const saved = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    delete require.cache[id];
    try { return require('./src/config'); }
    finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      require.cache[id] = held;
    }
  };

  test('the server binds loopback unless told otherwise', () => {
    assert.equal(configWith({ BIND_HOST: '', RENDER: '' }).CFG.bindHost, '127.0.0.1',
      'a caller who reaches the port directly can spoof X-Forwarded-For past trust proxy 1 — the login limiter keys on it');
    assert.equal(configWith({ BIND_HOST: '', RENDER: 'true' }).CFG.bindHost, '0.0.0.0',
      'Render routes to 0.0.0.0 — loopback there is an app nobody can reach');
    assert.equal(configWith({ BIND_HOST: '10.0.0.5', RENDER: 'true' }).CFG.bindHost, '10.0.0.5',
      'an explicit BIND_HOST always wins');
  });

  test('WA_DATA_DIR moves every file the app writes, and unset changes nothing', () => {
    const pathx = require('path');
    const plain = configWith({ WA_DATA_DIR: '', WA_UPLOAD_DIR: undefined, WA_MEDIA_DIR: undefined });
    assert.equal(plain.DATA_DIR, plain.ROOT, 'every existing deployment keeps its files exactly where they are');
    assert.equal(plain.FILES.db, pathx.join(plain.ROOT, 'wa.db'));
    const boxed = configWith({ WA_DATA_DIR: '/data', WA_UPLOAD_DIR: undefined, WA_MEDIA_DIR: undefined });
    assert.equal(boxed.FILES.campaign, '/data/campaign.json',
      'state files follow the volume, or an image update forgets a mid-run campaign');
    assert.equal(boxed.FILES.db, '/data/wa.db');
    assert.equal(boxed.MEDIA_DIR, '/data/media');
    assert.equal(boxed.UPLOAD_DIR, '/data/uploads');
    assert.equal(boxed.PUBLIC_DIR, pathx.join(boxed.ROOT, 'public'), 'the code the app serves does not move');
  });

  test('the suite itself writes state files outside the checkout, not just when boxed', () => {
    // This checks the LIVE config the whole suite runs against (the module
    // require('./server') already loaded at the top of this file), not a
    // pristine configWith() re-require. The hermetic block used to set
    // WA_DATA_DIR to '', which falls back to ROOT — every run of this suite
    // then left a real campaign.json (and warmup.json) in the checkout root,
    // and running the suite in the owner's actual checkout would silently
    // overwrite their live campaign state.
    const { FILES, ROOT } = require('./src/config');
    assert.ok(!FILES.campaign.startsWith(ROOT), 'campaign.json must land in a throwaway dir during tests, not the checkout');
    assert.ok(!FILES.warmup.startsWith(ROOT), 'warmup.json must land in a throwaway dir during tests, not the checkout');
  });

  test('every Meta call has a timeout, and byte transfers get longer than JSON calls', () => {
    const { TIMEOUTS } = require('./src/config');
    assert.ok(TIMEOUTS.graphMs > 0 && TIMEOUTS.graphMs <= 60_000,
      'one wedged connection must not hold the single send loop for minutes');
    assert.ok(TIMEOUTS.transferMs > TIMEOUTS.graphMs, 'a 100 MB upload is not a JSON call');
  });
}

console.log('\ndb');
test('nodeVersionOk — 22.5 and above accepted, anything below rejected', () => {
  assert.equal(nodeVersionOk('22.5.0'), true);
  assert.equal(nodeVersionOk('23.7.0'), true);
  assert.equal(nodeVersionOk('24.0.1'), true);
  assert.equal(nodeVersionOk('22.4.9'), false, 'node below 22.5 is rejected');
  assert.equal(nodeVersionOk('20.11.0'), false);
  assert.equal(nodeVersionOk('18.20.0'), false);
});
test('the schema creates every table', () => {
  const d = openDb(':memory:');
  const names = d.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  assert.deepEqual(names, ['audit_log', 'campaign_runs', 'contacts', 'csv_uploads', 'forward_cap_notes', 'forward_links',
                           'forward_reminders', 'forwards', 'known_devices', 'media', 'media_assets', 'messages', 'repairs', 'run_recipients',
                           'service_notices', 'suppressed', 'template_events', 'template_seen', 'templates', 'threads',
                           'webhook_events']);
});
test('the schema creates the thread and run indexes', () => {
  const d = openDb(':memory:');
  const names = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name").all().map(r => r.name);
  assert.deepEqual(names, ['idx_audit_at', 'idx_contacts_enabled', 'idx_forward_links_expiry', 'idx_forward_links_media',
                           'idx_forwards_pending', 'idx_forwards_sent', 'idx_forwards_sent_at', 'idx_forwards_unnoted',
                           'idx_media_path', 'idx_media_wamid',
                           'idx_messages_asset', 'idx_messages_cap', 'idx_messages_run', 'idx_messages_service',
                           'idx_messages_thread', 'idx_run_recipients_pending', 'idx_run_recipients_retry',
                           'idx_run_recipients_seq', 'idx_template_events_latest', 'idx_template_events_unseen',
                           'idx_webhook_unprocessed']);
});
// The two indexes the loop's per-message queries actually need, asserted on the
// PLAN rather than on the schema — an index that exists but is not chosen is
// worse than no index, because it costs writes and buys nothing. Both of these
// regressed exactly that way: the retry ladder widened nextPending's WHERE into
// a disjunction that no longer implied the old partial index's predicate, and
// sentSince's GROUP BY made SQLite prefer the (wa_id, at) thread index — which
// cannot seek on `at`, so it scanned the whole message history once per send.
test('the two per-message queries are answered by an index, not by a scan', () => {
  const d = openDb(':memory:');
  const plan = sql => d.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail).join(' | ');

  // nextPending is TWO queries now, asked in order, and each half has to be its
  // own clean seek. Merged into one disjunction they were neither: the WHERE
  // implied no index's predicate, so SQLite fell back to the primary key plus a
  // temp b-tree sort — a full scan of the run, once per message sent.
  //
  // The SQL EXPLAINed is the SQL the app prepares, exported for the purpose. A
  // copy retyped here stays green while the shipped statement drifts off its
  // index — the one regression this test exists to catch.
  const { NEXT_UNTRIED_SQL, NEXT_DUE_RETRY_SQL } = require('./server');
  const untried = plan(NEXT_UNTRIED_SQL);
  assert.match(untried, /idx_run_recipients_pending/,
    'the untried half must seek the run rather than scan it — this is once per message sent');
  assert.doesNotMatch(untried, /TEMP B-TREE/,
    'and the index must supply the ORDER BY, or every send sorts the whole queue again');

  const due = plan(NEXT_DUE_RETRY_SQL);
  assert.match(due, /idx_run_recipients_retry/,
    'and the ladder half must use its own partial index, on (run_id, retry_after)');
  assert.doesNotMatch(due, /TEMP B-TREE/,
    'which orders by the deadline for free — a sort here means the index was not chosen');

  // The statement sentSince() actually runs, not a retyped copy of it: a copy
  // keeps passing while the shipped query drifts off its index, which is the
  // exact regression this assertion exists to catch.
  const cap = plan(require('./server').SENT_SINCE_SQL);
  assert.match(cap, /idx_messages_cap/,
    "today's send count must be answered from today's rows — the scan it replaces grew with all history, forever");
  assert.doesNotMatch(cap, /SCAN messages/,
    'a full table scan here is once per message sent, on a synchronous driver, blocking webhook ingestion');
});
// Two lookups that had no index at all. The Storage page counts the sent
// messages that use each library file — a full scan of the message history
// per file, measured at a second for sixty files — and /health, outside the
// password gate, counted unprocessed envelopes by scanning ninety days of them
// on every probe.
test('the storage and replay lookups are answered by an index, not by a scan', () => {
  const d = openDb(':memory:');
  const plan = sql => d.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail).join(' | ');

  // assetRefCounts is private to services/storage.js, so its SQL is read out of
  // the source rather than retyped here: a retyped copy keeps passing while the
  // statement the app actually runs drifts away from it.
  const storageSrc = require('node:fs').readFileSync(
    require('node:path').join(__dirname, 'src', 'services', 'storage.js'), 'utf8');
  const refs = /const assetRefCounts = db\.prepare\(`([\s\S]*?)`\)/.exec(storageSrc)?.[1];
  assert.ok(refs, 'assetRefCounts moved — point this test at the statement the Storage page runs');
  assert.match(plan(refs), /SEARCH m USING COVERING INDEX idx_messages_asset/,
    'each library file must seek its sends, not scan every message ever sent');

  const { UNPROCESSED_COUNT_SQL } = require('./server');
  assert.match(plan(UNPROCESSED_COUNT_SQL), /idx_webhook_unprocessed/,
    'an unauthenticated probe must read an index that is empty in steady state, not the whole envelope table');
});
// SCHEMA is all IF NOT EXISTS, so deleting a CREATE from it removes nothing
// from a database that already has the index — and an index no query chooses
// still costs a write on every outbound message, forever.
test('idx_messages_out_at is dropped from a database that already has it', () => {
  const f = require('node:path').join(require('node:os').tmpdir(), `wa-dropidx-${process.pid}-${Date.now()}.db`);
  try {
    const old = openDb(f);
    old.exec("CREATE INDEX IF NOT EXISTS idx_messages_out_at ON messages(at) WHERE dir = 'out'");
    old.close();
    const d = openDb(f);
    const has = d.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_out_at'").get();
    d.close();
    assert.equal(has, undefined, 'chosen by no query since idx_messages_cap took sentSince, so it goes at the next boot');
  } finally {
    for (const suffix of ['', '-wal', '-shm']) { try { require('node:fs').unlinkSync(f + suffix); } catch {} }
  }
});
test('opening twice does not throw', () => {
  const d = openDb(':memory:');
  assert.doesNotThrow(() => d.exec(SCHEMA));   // every CREATE is IF NOT EXISTS
});
test('busy_timeout is applied', () => {
  const d = openDb(':memory:');
  assert.equal(d.prepare('PRAGMA busy_timeout').get().timeout, 5000);
});
test('dir is constrained to in or out', () => {
  const d = openDb(':memory:');
  assert.throws(() => d.prepare(
    "INSERT INTO messages (wamid, wa_id, dir, type, at) VALUES ('x','1','sideways','text',1)"
  ).run(), /CHECK constraint failed/);
});

console.log('\nschema — media + template tables');
{
  const os    = require('os');
  const fsx   = require('fs');
  const pathx = require('path');
  const cols  = (d, t) => d.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);

  test('run_recipients remembers which ladder a contact is on; assets remember their handle age', () => {
    const d = openDb(':memory:');
    assert.ok(cols(d, 'run_recipients').includes('ladder_code'),
      'per-code ladders need the code the attempts belong to — error_code is cleared on every accept');
    assert.ok(cols(d, 'run_recipients').includes('ladder_attempts'), 'and a per-ladder count no success clears');
    assert.ok(cols(d, 'media_assets').includes('meta_handle_at'), 'an upload handle expires, so its age must be known');
    d.close();
  });

  test('a retry row parked before ladder_code existed is backfilled from error_code/attempts, once', () => {
    const f = require('node:path').join(require('node:os').tmpdir(), `wa-ladderbackfill-${process.pid}-${Date.now()}.db`);
    try {
      const d1 = openDb(f);
      d1.prepare('INSERT INTO campaign_runs (id, started_at) VALUES (1, 1)').run();
      // No ladder_code / ladder_attempts given — exactly the row a deploy of
      // this column pair finds: mid-ladder, error_code already there (markRetry
      // has always written it), the new pair still at its column default.
      d1.prepare(`INSERT INTO run_recipients (run_id, phone, name, seq, skipped_reason, error_code, attempts)
                  VALUES (1, '9000000001', 'Asha', 1, 'retry', 131049, 2)`).run();
      d1.close();

      const readRow = d => d.prepare(
        'SELECT ladder_code, ladder_attempts FROM run_recipients WHERE run_id = 1 AND phone = ?'
      ).get('9000000001');

      const d2 = openDb(f);   // the boot that ships the backfill
      const after1 = readRow(d2);
      assert.equal(after1.ladder_code, 131049, 'the code already failing this contact seeds ladder_code');
      assert.equal(after1.ladder_attempts, 2,
        'total tries so far seed the rung — it can only shorten what is left on that ladder, never extend it');
      d2.close();

      const d3 = openDb(f);   // a later boot must leave an already-backfilled row alone
      const after2 = readRow(d3);
      assert.equal(after2.ladder_code, 131049, 'ladder_code is no longer NULL, so the WHERE guard makes a second boot a no-op');
      assert.equal(after2.ladder_attempts, 2, 'and must not re-copy attempts on top of it either');
      d3.close();
    } finally {
      for (const suffix of ['', '-wal', '-shm']) { try { require('node:fs').unlinkSync(f + suffix); } catch {} }
    }
  });

  test('campaign_runs carries the run-time template snapshot columns', () => {
    const d = openDb(':memory:');
    const c = cols(d, 'campaign_runs');
    assert.ok(c.includes('template_body'), 'template_body missing');
    assert.ok(c.includes('template_lang'), 'template_lang missing');
    assert.ok(c.includes('header_asset'),  'header_asset missing');
    d.close();
  });

  test('media_assets and templates exist with their key columns', () => {
    const d = openDb(':memory:');
    assert.ok(cols(d, 'media_assets').includes('sha256'));
    assert.ok(cols(d, 'media_assets').includes('meta_handle'));
    assert.ok(cols(d, 'media_assets').includes('media_id_at'));
    assert.ok(cols(d, 'messages').includes('asset_id'),
      'outbound media links to media_assets and never to the media table — that one lives in ' +
      'MEDIA_DIR and is swept at 90 days, which would delete the price list');
    assert.ok(cols(d, 'templates').includes('header_format'));
    assert.ok(cols(d, 'templates').includes('display_name'));
    d.close();
  });

  test('the same sha256 cannot be stored twice', () => {
    const d = openDb(':memory:');
    const ins = d.prepare(`INSERT INTO media_assets
      (sha256, path, filename, mime_type, file_size, kind, uploaded_at)
      VALUES (?,?,?,?,?,?,?)`);
    ins.run('abc', 'abc.pdf', 'a.pdf', 'application/pdf', 10, 'document', 1);
    assert.throws(() => ins.run('abc', 'abc.pdf', 'a.pdf', 'application/pdf', 10, 'document', 1),
      /UNIQUE/i, 'sha256 must be the dedupe key at the schema level, not only in JS');
    d.close();
  });

  // Re-opening an existing file re-runs every ALTER. SQLite has no
  // ADD COLUMN IF NOT EXISTS, so without the addColumn guard this throws
  // "duplicate column name" on the second boot of any real deployment.
  test('re-opening an existing database file does not throw', () => {
    const f = pathx.join(os.tmpdir(), `wa-schema-${process.pid}-${Date.now()}.db`);
    try {
      openDb(f).close();
      const d = openDb(f);
      assert.ok(cols(d, 'campaign_runs').includes('template_body'));
      d.close();
    } finally {
      for (const suffix of ['', '-wal', '-shm']) { try { fsx.unlinkSync(f + suffix); } catch {} }
    }
  });
}

console.log('\nmedia — saveUpload');
{
  const fsx = require('fs');
  const file = (buf, name, mime) => ({ buffer: buf, originalname: name, mimetype: mime });
  const pdf  = Buffer.from('%PDF-1.4 fake bytes for a test');

  test('accepts a PDF and writes exactly one row and one file', () => {
    const r = saveUpload(file(pdf, 'price-list.pdf', 'application/pdf'));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.asset.kind, 'document');
    assert.equal(r.asset.filename, 'price-list.pdf');
    assert.equal(r.asset.file_size, pdf.length);
    assert.ok(fsx.existsSync(assetPath(r.asset)), 'bytes were not written to disk');
  });

  test('the same bytes twice is one row and one file', () => {
    const before = listAssets().length;
    const r = saveUpload(file(pdf, 'renamed-but-identical.pdf', 'application/pdf'));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.deduped, true, 'a byte-identical re-upload must reuse the existing row');
    assert.equal(listAssets().length, before, 'dedupe must not add a row');
  });

  test('a re-upload restores bytes the row still claims but the disk lost', () => {
    // A wa.db restored without the uploads directory: the row survives, the
    // file does not. Re-uploading the identical file is the natural repair,
    // and a dedupe that writes nothing left every later send failing with an
    // ENOENT dressed up as a network error.
    const first = saveUpload(file(pdf, 'price-list.pdf', 'application/pdf'));
    fsx.unlinkSync(assetPath(first.asset));
    const again = saveUpload(file(pdf, 'price-list.pdf', 'application/pdf'));
    assert.equal(again.ok, true, again.error);
    assert.equal(again.deduped, true, 'still the same row');
    assert.ok(fsx.existsSync(assetPath(again.asset)), 'and the bytes are back on disk');
  });

  test('rejects an image over 5 MB, naming the limit', () => {
    const r = saveUpload(file(Buffer.alloc(6 * 1024 * 1024), 'big.png', 'image/png'));
    assert.equal(r.ok, false);
    assert.match(r.error, /5(\.0)? MB/, 'the operator must be told what the limit is');
  });

  test('rejects a video over 16 MB, naming the limit', () => {
    const r = saveUpload(file(Buffer.alloc(17 * 1024 * 1024), 'clip.mp4', 'video/mp4'));
    assert.equal(r.ok, false);
    assert.match(r.error, /16(\.0)? MB/);
  });

  test('rejects a type WhatsApp does not accept as a header', () => {
    const r = saveUpload(file(Buffer.from('MZ'), 'installer.exe', 'application/x-msdownload'));
    assert.equal(r.ok, false);
    assert.match(r.error, /does not accept/i);
  });

  test('a charset suffix on the mime type does not defeat the type check', () => {
    const r = saveUpload(file(Buffer.from('hello'), 'note.txt', 'text/plain; charset=utf-8'));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.asset.kind, 'document');
  });

  // The classifier gate. saveUpload used to trust the declared mime type, which
  // was the one path lib/filerisk did not cover — and this path is the one that
  // reaches every dealer on the list.
  test('an executable wearing a PDF name and a PDF mime type is refused', () => {
    const r = saveUpload(file(
      Buffer.concat([Buffer.from('MZ'), Buffer.alloc(512)]), 'price-list.pdf', 'application/pdf'));
    assert.equal(r.ok, false,
      'the operator is authenticated, but an authenticated operator can still be handed a file ' +
      'and asked to forward it — the bytes are the only signal that does not lie');
    assert.match(r.error, /refused/i, 'and the refusal has to say what to do next');
  });

  test('a real PDF still uploads — the gate refuses block, not everything', () => {
    const r = saveUpload(file(Buffer.from('%PDF-1.7 a genuine document'), 'real.pdf', 'application/pdf'));
    assert.equal(r.ok, true,
      'a PDF caps at the ok tier by design, and it is the single most common thing this business sends');
  });

  test('a macro-capable document is allowed through, not blocked', () => {
    // 'warn', not 'block'. Refusing every archive and macro-capable document
    // would stop an operator sending a legitimate spreadsheet, and the operator
    // is the one person in this system who is already trusted.
    const r = saveUpload(file(Buffer.from('PK xlsx-ish'), 'prices.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
    assert.equal(r.ok, true, r.error);
  });

  // Storage management. The library only ever grew, which was fine for a few
  // template headers a month and is not fine now that every inbox send writes
  // here. Deletion is the operator's call, never a timer's — and the server
  // refuses any delete that would leave history unable to say what it sent.
  test('an unused file can be deleted and the bytes actually leave the disk', () => {
    const r = saveUpload(file(Buffer.from(`%PDF-1.7 disposable ${Math.random()}`),
                              'old-list.pdf', 'application/pdf'));
    assert.equal(r.ok, true, r.error);
    const p = assetPath(r.asset);
    assert.ok(fsx.existsSync(p));

    const d = deleteAsset(r.asset.id);
    assert.equal(d.ok, true, d.error);
    assert.ok(!fsx.existsSync(p), 'freeing disk is the entire point — a row-only delete leaks it');
    assert.equal(getAsset(r.asset.id), undefined, 'and the library must not list a file that is gone');
  });

  test('a file a sent message points at is refused, naming what uses it', () => {
    const r = saveUpload(file(Buffer.from(`%PDF-1.7 in-use ${Math.random()}`),
                              'sent-list.pdf', 'application/pdf'));
    db.prepare('INSERT OR IGNORE INTO messages (wamid, wa_id, dir, type, body, at, status, asset_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(`del-guard-${r.asset.id}`, '919000000009', 'out', 'document', 'x', Date.now(), 'sent', r.asset.id);

    const d = deleteAsset(r.asset.id);
    assert.equal(d.ok, false,
      'deleting it would leave a thread showing a file nothing can identify');
    assert.match(d.error, /sent message/,
      'and the refusal has to name what is holding it, or the operator just tries again');
    assert.ok(fsx.existsSync(assetPath(r.asset)), 'a refused delete must not have removed the bytes');
  });

  test('a file a campaign used as its header is refused', () => {
    const r = saveUpload(file(Buffer.from(`%PDF-1.7 header ${Math.random()}`),
                              'header.pdf', 'application/pdf'));
    db.prepare('INSERT INTO campaign_runs (started_at, label, header_asset) VALUES (?,?,?)')
      .run(Date.now(), 'used-header', r.asset.id);
    const d = deleteAsset(r.asset.id);
    assert.equal(d.ok, false, 'a campaign report must always be able to say what it sent');
    assert.match(d.error, /campaign/);
  });

  test('deleting a file that is not there is a sentence, not a crash', () => {
    const d = deleteAsset(999999);
    assert.equal(d.ok, false);
    assert.match(d.error, /not in the library/);
  });

  test('a row whose path escapes UPLOAD_DIR is refused, not followed', () => {
    const r = saveUpload(file(Buffer.from(`%PDF-1.7 traversal ${Math.random()}`),
                              'ok.pdf', 'application/pdf'));
    // `path` is a column, and a column is data. A corrupted or crafted row must
    // not be able to unlink something outside the uploads directory.
    db.prepare('UPDATE media_assets SET path = ? WHERE id = ?')
      .run('../../../../etc/passwd', r.asset.id);
    const d = deleteAsset(r.asset.id);
    assert.equal(d.ok, false, 'the guard is the whole reason this delete is safe to expose');
    assert.match(d.error, /outside the uploads directory/);
  });

  test('saveUpload refuses to dedupe through a stored path that escapes UPLOAD_DIR', () => {
    const pathx = require('path');
    const { UPLOAD_DIR } = require('./src/config');
    const bytes = Buffer.from(`%PDF-1.7 escape-dedupe ${Math.random()}`);
    const first = saveUpload(file(bytes, 'legit.pdf', 'application/pdf'));
    assert.equal(first.ok, true, first.error);

    // A real file outside UPLOAD_DIR — if the dedupe/restore write went
    // through, this is exactly what a crafted `path` column would let it
    // overwrite.
    const name = `wa-escape-dedupe-${process.pid}-${Date.now()}.txt`;
    const outside = pathx.join(UPLOAD_DIR, '..', name);
    fsx.writeFileSync(outside, 'sentinel-untouched');
    db.prepare('UPDATE media_assets SET path = ? WHERE id = ?')
      .run(pathx.join('..', name), first.asset.id);

    try {
      // Same bytes → same sha256 → the dedupe branch, not a fresh insert.
      const again = saveUpload(file(bytes, 'legit-copy.pdf', 'application/pdf'));
      assert.equal(again.ok, false, 'a corrupted row must refuse, not write through it');
      assert.match(again.error, /outside the uploads directory/);
      assert.equal(fsx.readFileSync(outside, 'utf8'), 'sentinel-untouched',
        'nothing may be written to whatever the escaped path points at');
    } finally { fsx.unlinkSync(outside); }
  });

  test('saveUpload refuses to revive a tombstoned row through a stored path that escapes UPLOAD_DIR', () => {
    const pathx = require('path');
    const { UPLOAD_DIR } = require('./src/config');
    const bytes = Buffer.from(`%PDF-1.7 escape-revive ${Math.random()}`);
    const first = saveUpload(file(bytes, 'legit2.pdf', 'application/pdf'));
    assert.equal(first.ok, true, first.error);

    const name = `wa-escape-revive-${process.pid}-${Date.now()}.txt`;
    const outside = pathx.join(UPLOAD_DIR, '..', name);
    fsx.writeFileSync(outside, 'sentinel-untouched-2');
    // Tombstoned AND escaping in one update — the revive branch is reached
    // only once existing.deleted_at is set, and it writes unconditionally,
    // with no existsSync gate, making it the more dangerous of the two.
    db.prepare('UPDATE media_assets SET path = ?, deleted_at = ? WHERE id = ?')
      .run(pathx.join('..', name), Date.now(), first.asset.id);

    try {
      const again = saveUpload(file(bytes, 'legit2-copy.pdf', 'application/pdf'));
      assert.equal(again.ok, false, 'reviving through a corrupted row must refuse, not write through it');
      // Not escapedMsg's sentence: its remedy — "delete it from the Storage
      // page and upload the file again" — is impossible for a TOMBSTONED row.
      // deleteAsset refuses outright once deleted_at is set (line ~287) and
      // listAssets() does not even show a tombstone to click delete on, so
      // that sentence sends the operator looking for a button that does not
      // exist. A row this corrupted cannot be repaired by re-uploading either
      // — only a different file gets them unstuck.
      assert.doesNotMatch(again.error, /delete it from the Storage page/,
        'that remedy does not exist for a tombstoned row — the Storage page offers no delete for one');
      assert.match(again.error, /corrupted/i, 'still names the row as the problem, not the file');
      assert.match(again.error, /pick a different file|pick another/i, 'and points at the one thing the operator actually can do');
      assert.equal(fsx.readFileSync(outside, 'utf8'), 'sentinel-untouched-2',
        'the revive write must never reach a path the row does not legitimately own');
    } finally { fsx.unlinkSync(outside); }
  });

  test('an originalname with a NUL byte in its extension never throws', () => {
    // path.extname does not validate characters — a NUL byte survives into the
    // filename fs.writeFileSync is given, and Node refuses any path containing
    // one. extOf drops anything outside [a-z0-9] from the extension instead.
    const r = saveUpload(file(Buffer.from(`%PDF-1.7 nul-ext ${Math.random()}`), 'x.a\u0000b', 'application/pdf'));
    assert.equal(typeof r, 'object');
    assert.equal(r.ok, true, r.error);
  });

  test('kindFor maps each accepted type to its kind', () => {
    assert.equal(kindFor('image/png'), 'image');
    assert.equal(kindFor('video/mp4'), 'video');
    assert.equal(kindFor('application/pdf'), 'document');
    assert.equal(kindFor('image/gif'), null);
  });
}

console.log('\nwebhook durability');
test('an envelope is recorded unprocessed', () => {
  const id = recordEnvelope('{"object":"whatsapp_business_account"}');
  const row = testDb.prepare('SELECT * FROM webhook_events WHERE id = ?').get(id);
  assert.equal(row.body, '{"object":"whatsapp_business_account"}');
  assert.equal(row.processed_at, null);
  assert.ok(row.received_at > 0);
});
test('marking processed stamps the row', () => {
  const id = recordEnvelope('{"a":1}');
  markEnvelopeProcessed(id);
  assert.ok(testDb.prepare('SELECT processed_at FROM webhook_events WHERE id = ?').get(id).processed_at > 0);
});
test('recordEnvelope throws when it cannot write — this is what makes the route 500', () => {
  testDb.exec('ALTER TABLE webhook_events RENAME TO webhook_events_hidden');
  try {
    assert.throws(() => recordEnvelope('{"lost":true}'));
  } finally {
    testDb.exec('ALTER TABLE webhook_events_hidden RENAME TO webhook_events');
  }
});
test('a recorded envelope survives to be replayed', () => {
  const id = recordEnvelope('{"replayable":true}');
  const pending = testDb.prepare('SELECT count(*) AS n FROM webhook_events WHERE processed_at IS NULL').get().n;
  assert.ok(pending >= 1);
  assert.equal(JSON.parse(testDb.prepare('SELECT body FROM webhook_events WHERE id = ?').get(id).body).replayable, true);
});

console.log('\nwebhook route (integration)');
// These mount the real router and go over a real HTTP+HMAC round trip, because
// the durability guarantee is about what the ROUTE does with a throw — a unit
// test on recordEnvelope alone cannot prove the try/catch turns that throw into
// a 500 instead of an accidental 200.
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { CFG } = require('./src/config');

// Mounted bare, exactly as server.js does: the route reads its own raw bytes (C3).
function startWebhookServer() {
  const app = express();
  app.use('/', require('./src/routes/webhook'));
  const server = http.createServer(app);
  return new Promise(resolve => server.listen(0, () => resolve(server)));
}

function sign(body, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

testAsync('a validly signed POST is acknowledged with 200 and recorded', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const server = await startWebhookServer();
  let res;
  try {
    const port = server.address().port;
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(payload, 'test-secret') },
      body: payload,
    });
  } finally {
    server.close();
    CFG.appSecret = savedSecret;
  }
  assert.equal(res.status, 200);
  const row = testDb.prepare('SELECT * FROM webhook_events ORDER BY id DESC LIMIT 1').get();
  assert.equal(row.body, '{"object":"whatsapp_business_account","entry":[]}');
});
testAsync('when the write fails the route answers 500, never 200, and stores nothing', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const server = await startWebhookServer();
  const before = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  testDb.exec('ALTER TABLE webhook_events RENAME TO webhook_events_hidden');
  let res;
  try {
    const port = server.address().port;
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [], marker: 'should-not-be-stored' });
    res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(payload, 'test-secret') },
      body: payload,
    });
  } finally {
    testDb.exec('ALTER TABLE webhook_events_hidden RENAME TO webhook_events');
    server.close();
    CFG.appSecret = savedSecret;
  }
  assert.equal(res.status, 500);
  const after = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  assert.equal(after, before, 'the failed write must leave no phantom row');
});
testAsync('GET /webhook echoes the challenge as text/plain, and a wrong token is refused', async () => {
  const savedToken = CFG.webhookVerifyToken;
  CFG.webhookVerifyToken = 'tok';
  const server = await startWebhookServer();
  try {
    const port = server.address().port;
    const r = await fetch(`http://127.0.0.1:${port}/webhook?hub.mode=subscribe&hub.verify_token=tok&hub.challenge=%3Cb%3Ex`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/plain/,
      'an attacker-supplied string must never come back as HTML on the origin holding the session');
    assert.equal(await r.text(), '<b>x', 'the raw challenge is echoed, not re-encoded');

    const bad = await fetch(`http://127.0.0.1:${port}/webhook?hub.mode=subscribe&hub.verify_token=tox&hub.challenge=zz`);
    assert.equal(bad.status, 403, 'a wrong token is refused and nothing is echoed');
  } finally {
    server.close();
    CFG.webhookVerifyToken = savedToken;
  }
});

// ── Who a person is: stored keys are never re-guessed, and username users are people too ──
console.log('\nidentity — who a person is (B1, BSUIDs, B5, B10, B12, B13, B17)');
{
  const { canonicalPhone, personKey, isBsuid: isBsuidLib } = require('./src/lib/phone');
  const { processEnvelope } = require('./src/services/ingest');
  const SG = '6591234567', DK = '4512345678', US = '18605551234', IN = '919000000123', BS = 'US.13491208655302741918';
  const PHONES = [SG, DK, US, IN];
  const KEYS = [...PHONES, BS];
  // The stranger the old code filed each key under: normalizePhone re-applied to a stored key.
  const wrongKey = k => { const n = normalizePhone(k); return n && n !== k ? n : null; };
  const everyKey = ks => [...ks, ...ks.map(wrongKey)].filter(Boolean);
  const wipe = (...keys) => {
    for (const k of keys) {
      for (const [t, c] of [['contacts', 'phone'], ['suppressed', 'phone'], ['threads', 'wa_id'], ['messages', 'wa_id']]) {
        testDb.prepare(`DELETE FROM ${t} WHERE ${c} = ?`).run(k);
      }
    }
  };
  const suppressedUnder = k => testDb.prepare('SELECT reason FROM suppressed WHERE phone = ?').get(k);
  const threadOf = k => testDb.prepare('SELECT * FROM threads WHERE wa_id = ?').get(k);
  const openThread = (k, name, at = Date.now()) =>
    testDb.prepare('INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?,?,0,?,?)').run(k, name, at, at);
  const env = (messages, contactsArr = [], statuses = []) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: CFG.phoneNumberId },
      contacts: contactsArr, messages, statuses } }] }],
  });
  // A bare app with only the routers under test: auth has its own tests, and these are about identity.
  const withRoutes = async (fn, ...routers) => {
    const a = express(); a.use(express.json());
    for (const r of routers) a.use('/api', require(`./src/routes/${r}`));
    const srv = http.createServer(a);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${srv.address().port}/api`); } finally { srv.close(); }
  };
  const call = async (url, method = 'GET', body) => {
    const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const withCreds = async fn => {
    const saved = [CFG.accessToken, CFG.phoneNumberId];
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = 'test-phone';
    try { return await fn(); } finally { [CFG.accessToken, CFG.phoneNumberId] = saved; }
  };

  test('B1: canonicalPhone is idempotent, and every normalizePhone answer is already its own person key', () => {
    const inputs = ['9000000001', '09000000001', '+91 90000-00001', IN, '+65 9123 4567', SG, '+45 1234 5678',
      '0045 1234 5678', DK, '+1 860 555 1234', US, '1860 123 4567', '+91 1800 123 4567', '0044 20 7946 0958',
      '00971 50 123 4567', '+0 98765 43210', '+98765 43210', '5511988887777', '+1 (415) 555-0100',
      '+679 123 4567', '+372 5123 4567', '+354 612 3456', '+960 791 2345', '+64 21 123 4567', '+47 412 34 567',
      '9.19E+11', '9000000001.0', '12345', '', '   ', 'abc', null, undefined, BS, 'US.ENT.1180000000000000001'];
    for (const x of inputs) {
      const c = canonicalPhone(x);
      if (c !== null) assert.equal(canonicalPhone(c), c, `canonicalPhone(${JSON.stringify(x)}) must be a fixed point — it is how stored keys are re-read`);
      const k = personKey(x);
      if (k !== null) assert.equal(personKey(k), k, `personKey(${JSON.stringify(x)}) must be a fixed point`);
      const n = normalizePhone(x);
      if (n !== null) assert.equal(personKey(n), n, `normalizePhone(${JSON.stringify(x)}) = ${n} must survive being read back as a stored key unchanged`);
    }
    assert.notEqual(normalizePhone(SG), SG,
      'normalizePhone re-guesses India onto a stored Singapore key — which is why it must only ever see human input');
  });

  test('B1: disable / isDisabled / enable / remove / rename / markMessaged act on the stored key, never a re-guessed one', () => {
    try {
      for (const k of KEYS) {
        wipe(k, wrongKey(k));
        assert.equal(contacts.disable(k, 'opt_out', 'Asha'), true, `${k}: an opt-out must be recorded, not dropped as unreadable`);
        assert.equal(contacts.isDisabled(k), true, `${k}: and read back under the same key, or the person keeps getting campaigns`);
        assert.equal(suppressedUnder(k)?.reason, 'opt_out', `${k}: the suppression is filed under the key itself`);
        if (wrongKey(k)) assert.equal(suppressedUnder(wrongKey(k)), undefined, `${k}: never under ${wrongKey(k)}, a stranger`);
        assert.equal(contacts.getRow(k)?.phone, k, `${k}: getRow finds the row it just wrote`);
        contacts.markMessaged(k, 1234);
        assert.equal(contacts.getRow(k).last_messaged, 1234, `${k}: the last-messaged stamp lands on the right person`);
        assert.equal(contacts.rename(k, 'Rahul').ok, true, `${k}: a stored key is a valid key to rename`);
        assert.equal(contacts.enable(k), true, `${k}: a manual re-enable reaches the row it is about`);
        assert.equal(contacts.isDisabled(k), false, `${k}: and lifts the suppression it is about`);
        contacts.disable(k, 'opt_out');
        const r = contacts.remove(k);
        assert.equal(r.ok, true, `${k}: delete finds the row`);
        assert.equal(r.phone, k);
        assert.equal(r.stillSuppressed, true, `${k}: and reports the opt-out it keeps`);
      }
    } finally { wipe(...everyKey(KEYS)); }
  });

  test('B1: a CSV contact Meta reports undeliverable is switched off on THEIR row, whatever their country', () => {
    const { contacts: parsed } = parseCSV(Buffer.from(
      'Name,Phone\nAsha,+65 9123 4567\nRahul,+45 1234 5678\nMarco,+1 860 555 1234\nSarah,+91 90000 00123\n'));
    assert.deepEqual(parsed.map(c => c.dialStr), PHONES, 'the CSV half was already right — a + names the country');
    try {
      contacts.upsertFromCsv(parsed);
      for (const c of parsed) {
        suppressIfPermanent(c.dialStr, 131026, c.name);
        assert.equal(contacts.getRow(c.dialStr).enabled, 0, `${c.dialStr}: the contact row the CSV wrote is the one switched off`);
        assert.equal(contacts.isDisabled(c.dialStr), true, `${c.dialStr}: so the next campaign skips them`);
      }
    } finally { wipe(...everyKey(PHONES)); }
  });

  test('B1: an opt-out tap answering a template is recorded under the number that template was sent to', () => {
    try {
      for (const k of PHONES) {
        wipe(k, wrongKey(k), BS);
        recordOutbound({ wamid: `wamid.ID-OUT-${k}`, waId: k, name: 'Asha', body: 'Diwali offer' });
        processEnvelope(env([{ id: `wamid.ID-TAP-${k}`, from_user_id: BS, timestamp: '1765100000', type: 'button',
          button: { text: OPT_OUT_LABEL }, context: { id: `wamid.ID-OUT-${k}` } }], [{ user_id: BS, profile: { name: 'Asha' } }]));
        assert.equal(contacts.isDisabled(k), true, `${k}: waIdForWamid hands back a stored key, and it must be used as-is`);
        if (wrongKey(k)) assert.equal(suppressedUnder(wrongKey(k)), undefined, `${k}: not ${wrongKey(k)}, who never asked`);
        assert.equal(contacts.isDisabled(BS), true, 'and the username identity that tapped is suppressed too');
      }
    } finally {
      wipe(...everyKey(PHONES), BS);
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-%'").run();
    }
  });

  test('B1: a 131026 delivery failure switches off the number the message was actually sent to', () => {
    try {
      for (const k of PHONES) {
        wipe(k, wrongKey(k));
        recordOutbound({ wamid: `wamid.ID-FAIL-${k}`, waId: k, name: 'Rahul', body: 'Diwali offer' });
        processEnvelope(env([], [], [{ id: `wamid.ID-FAIL-${k}`, status: 'failed', timestamp: '1765100001',
          recipient_id: k, errors: [{ code: 131026, title: 'Message undeliverable' }] }]));
        assert.equal(contacts.isDisabled(k), true, `${k}: the suppression lands on the person Meta could not reach`);
        if (wrongKey(k)) assert.equal(suppressedUnder(wrongKey(k)), undefined, `${k}: not on ${wrongKey(k)}`);
      }
    } finally {
      wipe(...everyKey(PHONES));
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-%'").run();
    }
  });

  testAsync('B1: the inbox routes open, mark and search the conversation in the URL, never a re-guessed one', async () => {
    try {
      await withRoutes(async api => {
        for (const k of KEYS) {
          wipe(k, wrongKey(k));
          openThread(k, 'Marco');
          testDb.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at) VALUES (?, ?, 'in', 'text', 'hello there', ?)")
            .run(`wamid.ID-IN-${k}`, k, Date.now());
          const id = encodeURIComponent(k);
          const t = await call(`${api}/inbox/${id}`);
          assert.equal(t.status, 200, `${k}: GET /inbox/:waId must find the thread it was linked from`);
          assert.equal(t.body.waId, k);
          const u = await call(`${api}/inbox/${id}/unread`, 'POST');
          assert.equal(u.status, 200, `${k}: mark-unread must reach the same thread`);
          assert.equal(threadOf(k).unread, 1);
          const s = await call(`${api}/inbox/search?q=hello&waId=${id}`);
          assert.equal(s.body.scope, k, `${k}: a scoped search stays inside this conversation`);
          assert.ok(s.body.messages.length >= 1 && s.body.messages.every(m => m.waId === k));
          if (wrongKey(k)) assert.equal(threadOf(wrongKey(k)), undefined, `${k}: nothing is created under ${wrongKey(k)}`);
        }
      }, 'inbox');
    } finally {
      wipe(...everyKey(KEYS));
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-%'").run();
    }
  });

  testAsync('B1: an inbox reply and a file are sent to the number in the thread, not to a stranger in India', async () => {
    const before = global.fetch;
    const sent = [];
    // Only Graph is stubbed: the test's own calls to the local routes still go out for real.
    global.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://graph.facebook.com/')) return before(url, opts);
      sent.push(JSON.parse(opts.body));
      return { ok: true, headers: new Map(), json: async () => ({ messages: [{ id: `wamid.ID-R${sent.length}` }] }) };
    };
    const asset = saveUpload({ buffer: Buffer.from(`%PDF-1.7 identity ${Math.random()}`),
      originalname: 'price-list.pdf', mimetype: 'application/pdf' }).asset;
    testDb.prepare('UPDATE media_assets SET media_id = ?, media_id_at = ? WHERE id = ?').run(`mid-${asset.id}`, Date.now(), asset.id);
    try {
      await withCreds(() => withRoutes(async api => {
        for (const k of PHONES) {
          wipe(k, wrongKey(k));
          openThread(k, 'Sarah');
          const r = await call(`${api}/inbox/${encodeURIComponent(k)}/reply`, 'POST', { text: 'on my way' });
          assert.equal(r.status, 200, `${k}: ${r.body.error}`);
          assert.equal(sent.at(-1).to, k, `${k}: the reply is POSTed to the customer, not to ${wrongKey(k) || 'nobody'}`);
          const m = await call(`${api}/inbox/${encodeURIComponent(k)}/media`, 'POST', { assetId: asset.id });
          assert.equal(m.status, 200, `${k}: ${m.body.error}`);
          assert.equal(sent.at(-1).to, k, `${k}: and so is the file`);
        }
      }, 'inbox'));
    } finally {
      global.fetch = before;
      wipe(...everyKey(PHONES));
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-R%'").run();
    }
  });

  testAsync('B1: the forwarding number is stored canonical, a re-save of the stored value keeps it, and its window is found', async () => {
    const saved = { ...S.config };
    try {
      await withRoutes(async api => {
        for (const [typed, k] of [['+65 9123 4567', SG], ['+45 1234 5678', DK], ['+1 860 555 1234', US], ['+91 90000 00123', IN]]) {
          S.config.forwardTo = '';
          const a = await call(`${api}/config`, 'POST', { forwardTo: typed, password: CFG.appPassword });
          assert.equal(a.body.ok, true, `${typed}: ${a.body.error}`);
          assert.equal(S.config.forwardTo, k, `${typed}: typed with its country code, stored as Meta's wa_id`);
          const b = await call(`${api}/config`, 'POST', { forwardTo: k });
          assert.equal(b.body.ok, true, `${k}: re-saving the stored value must not be refused — ${b.body.error}`);
          assert.equal(S.config.forwardTo, k, `${k}: re-saving the stored value must not re-guess a country onto it`);
          wipe(k, wrongKey(k));
          openThread(k, 'Mirror');
          assert.equal(require('./src/services/forward').windowState().open, true,
            `${k}: the mirror's own thread is found, so its window opens`);
        }
        const r = await call(`${api}/config`, 'POST', { forwardTo: BS });
        assert.equal(r.body.ok, false, 'a username ID is not a phone the owner can forward to');
        assert.match(r.body.error, /country code/i, 'and the refusal names the fix');
      }, 'settings');
    } finally {
      Object.assign(S.config, saved);
      saveCampaignNow();
      wipe(...everyKey(PHONES));
    }
  });

  testAsync('B1: the directory buttons act on the row key; the typed box is the one place a guess is made', async () => {
    try {
      await withRoutes(async api => {
        for (const k of PHONES) {
          wipe(k, wrongKey(k));
          contacts.upsertFromCsv([{ dialStr: k, name: 'Asha' }]);
          const off = await call(`${api}/contacts/directory`, 'POST', { disable: [k] });
          assert.equal(off.body.disabled, 1, `${k}: the Disable button reaches its own row`);
          assert.equal(contacts.getRow(k).enabled, 0);
          if (wrongKey(k)) assert.equal(suppressedUnder(wrongKey(k)), undefined, `${k}: and nobody else`);
          const on = await call(`${api}/contacts/directory`, 'POST', { enable: [k] });
          assert.equal(on.body.enabled, 1, `${k}: so does Re-enable`);
          const ren = await call(`${api}/contacts/directory/${k}`, 'PATCH', { name: 'Asha R' });
          assert.equal(ren.status, 200, `${k}: rename finds the row`);
          const del = await call(`${api}/contacts/directory/${k}`, 'DELETE');
          assert.equal(del.status, 200, `${k}: delete finds the row`);
        }
        wipe(IN);
        const typed = await call(`${api}/contacts/directory`, 'POST', { add: ['90000 00123'] });
        assert.equal(typed.body.disabled, 1, 'a number typed by hand is read as human input');
        assert.equal(contacts.isDisabled(IN), true, 'with the India guess the CSV parser makes, for a bare 10 digits');
        const sg = await call(`${api}/contacts/directory`, 'POST', { add: ['+65 9123 4567'] });
        assert.equal(sg.body.disabled, 1);
        assert.equal(contacts.isDisabled(SG), true, 'and a typed + names the country');
        const bad = await call(`${api}/contacts/directory`, 'POST', { add: ['hello'] });
        assert.deepEqual(bad.body.invalid, ['hello'], 'and anything unreadable is handed back, not silently dropped');
      }, 'contacts');
    } finally { wipe(...everyKey(PHONES)); }
  });

  // ── B1 repair: rows the old code already filed under a stranger ─────────────
  // A private database per test, seeded the way the old code left it, so the repair can be run, asserted and re-run.
  const { repairMiskeyedIdentities, REPAIR_NAME } = require('./src/services/repair');
  const seedCorrupt = () => {
    const d = openDb(':memory:');
    const t1 = 1765000000000, t2 = t1 + 60000, t3 = t1 + 120000, t4 = t1 + 180000;
    const msg = d.prepare('INSERT INTO messages (wamid, wa_id, dir, type, body, raw, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const thread = d.prepare('INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, ?, ?, ?, ?)');
    const tap = from => JSON.stringify({ from, id: 'x', type: 'button', button: { text: OPT_OUT_LABEL } });
    const text = from => JSON.stringify({ from, id: 'x', type: 'text', text: { body: 'hi' } });
    // Singapore: a chat and an opt-out tap filed under 91+, one reply sent to that stranger, and a later chat filed right.
    msg.run('w-sg-1', '916591234567', 'in', 'text', 'hi', text(SG), t1);
    msg.run('w-sg-2', '916591234567', 'in', 'button', OPT_OUT_LABEL, tap(SG), t2);
    msg.run('w-sg-3', '916591234567', 'out', 'text', 'sure, sending it', null, t3);
    msg.run('w-sg-4', SG, 'in', 'text', 'hello again', text(SG), t4);
    thread.run('916591234567', 'Asha', 2, t2, t3);
    thread.run(SG, SG, 1, t4, t4);
    d.prepare("INSERT INTO contacts (phone, name, first_seen, enabled, disabled_reason, disabled_at) VALUES ('916591234567', 'Asha', ?, 0, 'opt_out', ?)").run(t2, t2);
    d.prepare("INSERT INTO suppressed (phone, reason, at) VALUES ('916591234567', 'opt_out', ?)").run(t2);
    // Denmark: an opt-out tap filed under 91+, at a number a real Indian customer also writes from.
    msg.run('w-dk-1', '914512345678', 'in', 'button', OPT_OUT_LABEL, tap(DK), t1);
    msg.run('w-dk-2', '914512345678', 'in', 'text', 'namaste', text('914512345678'), t2);
    thread.run('914512345678', 'Rahul', 2, t2, t2);
    d.prepare("INSERT INTO suppressed (phone, reason, at) VALUES ('914512345678', 'opt_out', ?)").run(t1);
    // A Singapore CSV contact the operator switched off by hand, which the old code wrote under 91+ (the alias).
    d.prepare("INSERT INTO contacts (phone, name, first_seen, enabled) VALUES ('6598765432', 'Marco', ?, 1)").run(t1);
    d.prepare("INSERT INTO suppressed (phone, reason, at) VALUES ('916598765432', 'manual', ?)").run(t3);
    // Rows that are already right and must not move: an Indian chat, a username user, a migrated row with no envelope.
    msg.run('w-in-1', IN, 'in', 'text', 'hi', text(IN), t1);
    msg.run('w-bs-1', BS, 'in', 'text', 'hi', JSON.stringify({ from_user_id: BS, id: 'x', type: 'text' }), t1);
    msg.run('w-old-1', '919000000777', 'in', 'text', 'from inbox.json', null, t1);
    // A forward queued for the mirror's own chat: an echo, once the chat is filed under the mirror's number.
    d.prepare('INSERT INTO forwards (wamid, queued_at) VALUES (?, ?)').run('w-sg-1', t1);
    return { d, t1, t2, t3, t4 };
  };
  const rowsOf = (d, k) => d.prepare('SELECT wamid FROM messages WHERE wa_id = ? ORDER BY wamid').all(k).map(r => r.wamid);

  test('B1 repair: mis-filed chats move to the right person, merging into the thread they already have', () => {
    const { d, t2, t4 } = seedCorrupt();
    const r = repairMiskeyedIdentities({ handle: d, forwardTo: SG });
    assert.equal(r.skipped, false);
    assert.deepEqual(rowsOf(d, SG), ['w-sg-1', 'w-sg-2', 'w-sg-4'], 'every chat Singapore sent is now in Singapore\'s thread');
    assert.deepEqual(rowsOf(d, '916591234567'), ['w-sg-3'],
      'the reply that was POSTed to the stranger stays with the number it went to — it never reached Singapore');
    const sg = d.prepare('SELECT * FROM threads WHERE wa_id = ?').get(SG);
    assert.equal(sg.unread, 3, 'unread is summed, so nothing the customer wrote loses its badge');
    assert.equal(sg.last_inbound_at, t4, 'the window is the newest inbound of the two');
    assert.equal(sg.name, 'Asha', 'the real name beats a bare number');
    const stranger = d.prepare('SELECT * FROM threads WHERE wa_id = ?').get('916591234567');
    assert.equal(stranger.last_inbound_at, 0, 'the stranger never wrote, so their thread has no reply window');
    assert.equal(stranger.unread, 0);
    assert.equal(stranger.name, null, 'and no longer wears Asha\'s name');
    assert.deepEqual(rowsOf(d, DK), ['w-dk-1'], 'Denmark\'s tap moves');
    assert.deepEqual(rowsOf(d, '914512345678'), ['w-dk-2'], 'the real Indian customer at that number keeps their chat');
    assert.equal(d.prepare('SELECT unread FROM threads WHERE wa_id = ?').get(DK).unread, 1, 'one unread moves with the one chat');
    assert.equal(d.prepare('SELECT unread FROM threads WHERE wa_id = ?').get('914512345678').unread, 1);
    for (const k of ['w-in-1', 'w-bs-1', 'w-old-1']) {
      assert.equal(d.prepare('SELECT wa_id FROM messages WHERE wamid = ?').get(k).wa_id,
        { 'w-in-1': IN, 'w-bs-1': BS, 'w-old-1': '919000000777' }[k], `${k}: a row with no evidence against its key is not touched`);
    }
    assert.equal(d.prepare("SELECT count(*) AS n FROM forwards WHERE wamid = 'w-sg-1'").get().n, 0,
      'the mirror\'s own chat queued as a forward is an echo once filed under the mirror, and is dropped');
    assert.equal(r.echoes, 1);
    assert.ok(t2);
  });

  test('B1 repair: an opt-out tap is re-recorded under the right number; the stranger\'s copy goes only when the tap was its only evidence', () => {
    const { d, t1, t2 } = seedCorrupt();
    const r = repairMiskeyedIdentities({ handle: d, forwardTo: '' });
    const sup = k => d.prepare('SELECT reason, at FROM suppressed WHERE phone = ?').get(k);
    const row = k => d.prepare('SELECT * FROM contacts WHERE phone = ?').get(k);
    assert.deepEqual({ ...sup(SG) }, { reason: 'opt_out', at: t2 }, 'Singapore asked to stop, dated by their own tap');
    assert.equal(row(SG).enabled, 0, 'and their contact row says so');
    assert.equal(sup('916591234567'), undefined, 'the stranger\'s copy had only the mis-filed tap behind it, so it goes');
    assert.equal(row('916591234567'), undefined, 'with the phantom contact the tap created');
    assert.deepEqual({ ...sup(DK) }, { reason: 'opt_out', at: t1 }, 'Denmark asked to stop');
    assert.equal(sup('914512345678')?.reason, 'opt_out',
      'a real person writes from the Indian number, so its opt-out is kept — failing closed');
    assert.equal(sup('6598765432')?.reason, 'manual',
      'a switch-off the old code wrote under the alias is carried to the contact it was about, or they get messaged again');
    assert.equal(row('6598765432').enabled, 0, 'and the directory shows them off');
    assert.equal(sup('916598765432')?.reason, 'manual', 'the alias keeps its row: nothing proves it is only an artifact');
    assert.deepEqual([r.optOuts, r.carried, r.removed], [2, 1, 1]);
  });

  test('B1 repair: one transaction, run once, and a second run would change nothing anyway', () => {
    const { d } = seedCorrupt();
    d.exec("CREATE TRIGGER boom BEFORE INSERT ON repairs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    assert.throws(() => repairMiskeyedIdentities({ handle: d }), /disk full/);
    assert.deepEqual(rowsOf(d, SG), ['w-sg-4'], 'a repair that cannot record itself undoes everything it did');
    assert.ok(d.prepare("SELECT 1 FROM suppressed WHERE phone = '916591234567'").get(), 'including the suppression moves');
    d.exec('DROP TRIGGER boom');

    const first = repairMiskeyedIdentities({ handle: d });
    assert.equal(first.skipped, false);
    assert.match(d.prepare('SELECT summary FROM repairs WHERE name = ?').get(REPAIR_NAME).summary, /re-filed/,
      'the marker says what the repair did, for Diagnostics');
    assert.equal(repairMiskeyedIdentities({ handle: d }).skipped, true, 'the marker in the database stops a second run');

    const snap = () => JSON.stringify([d.prepare('SELECT * FROM messages ORDER BY wamid').all(),
      d.prepare('SELECT * FROM threads ORDER BY wa_id').all(), d.prepare('SELECT * FROM suppressed ORDER BY phone').all(),
      d.prepare('SELECT * FROM contacts ORDER BY phone').all()]);
    const before = snap();
    d.prepare('DELETE FROM repairs WHERE name = ?').run(REPAIR_NAME);
    const again = repairMiskeyedIdentities({ handle: d });
    assert.deepEqual([again.messages, again.optOuts, again.carried, again.removed], [0, 0, 0, 0],
      'with the marker gone the evidence is gone too: every moved row now matches its own envelope');
    assert.equal(snap(), before, 'so a lost marker costs a scan, never a second edit');
  });

  test('B1 repair: it rebuilds the OLD India guess, whatever DEFAULT_COUNTRY_CODE says now', () => {
    const { LOCALE } = require('./src/config');
    const saved = LOCALE.countryCode;
    try {
      for (const cc of [null, '65']) {
        LOCALE.countryCode = cc;
        const { d } = seedCorrupt();
        const r = repairMiskeyedIdentities({ handle: d, forwardTo: '' });
        assert.deepEqual(rowsOf(d, SG), ['w-sg-1', 'w-sg-2', 'w-sg-4'],
          `country ${cc}: the old code filed under 91+ every time, so the repair must look for 91+ every time`);
        assert.equal(d.prepare('SELECT reason FROM suppressed WHERE phone = ?').get(SG)?.reason, 'opt_out',
          'or every opt-out a non-Indian business ever got stops being honoured');
        assert.ok(r.carried >= 1);
      }
    } finally { LOCALE.countryCode = saved; }
  });

  test('B1 repair: only replies that reached someone are reported as sent to the stranger — never a refused one, never the owner\'s own phone', () => {
    const { d } = seedCorrupt();
    d.prepare("UPDATE messages SET status = 'failed' WHERE wamid = 'w-sg-3'").run();
    assert.equal(repairMiskeyedIdentities({ handle: d, forwardTo: '' }).misdirected, 0, 'a refused reply reached nobody: no apology owed');
    const { d: d2 } = seedCorrupt();
    assert.equal(repairMiskeyedIdentities({ handle: d2, forwardTo: '916591234567' }).misdirected, 0,
      'what went to the forwarding number went to the owner');
    const { d: d3 } = seedCorrupt();
    assert.equal(repairMiskeyedIdentities({ handle: d3, forwardTo: '' }).misdirected, 1, 'a delivered one is still reported');
  });

  test('B1 repair: if it fails at boot, a campaign waiting to resume stays paused (opt-outs may not be honoured yet)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    assert.match(src, /Identity repair failed[\s\S]{0,400}flags\.pauseFlag = true/,
      'fail closed: the grace timer must not send while the repair that carries opt-outs has not run');
  });

  test('B1 repair: server.js runs it at boot, after the config load and only when started directly', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
    const boot = src.slice(src.indexOf('if (require.main === module)'));
    assert.match(boot, /resumeIfInterrupted\(\);[\s\S]*repairMiskeyedIdentities\(\{ forwardTo: S\.config\.forwardTo \}\)/,
      'it needs the mirror number campaign.json holds, and must never run at require time — npm test would repair its own fixtures');
  });

  test('B1 repair: what it did is on the Diagnostics page', () => {
    testDb.prepare('INSERT OR REPLACE INTO repairs (name, ran_at, summary) VALUES (?, ?, ?)')
      .run('identity-test', 1765000000000, '3 messages re-filed');
    try {
      const rep = require('./src/services/diagnostics').snapshot().repairs;
      assert.ok(rep.some(x => x.name === 'identity-test' && x.summary === '3 messages re-filed' && x.ranAt === 1765000000000),
        'an operator wondering why a thread moved can read that it was this repair');
    } finally { testDb.prepare("DELETE FROM repairs WHERE name = 'identity-test'").run(); }
  });

  // ── Username users: Meta names them by a business-scoped user ID (BSUID), not a number ──
  const logsSince = mark => logsAfter(mark).map(l => l.msg).join('\n');
  const prefsEnv = items => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'user_preferences',
    value: { messaging_product: 'whatsapp', metadata: { phone_number_id: CFG.phoneNumberId }, user_preferences: items } }] }] });
  const sysMsg = (id, extra) => ({ id, timestamp: '1765100200', type: 'system', ...extra });

  test('BSUID: a status naming only recipient_user_id moves the message on, and the log never prints "+US."', () => {
    wipe(BS);
    try {
      recordOutbound({ wamid: 'wamid.ID-BS-OUT-1', waId: BS, name: 'Marco', type: 'text', body: 'hello' });
      recordOutbound({ wamid: 'wamid.ID-BS-OUT-2', waId: BS, name: 'Marco', type: 'text', body: 'again' });
      const mark = logMark();
      processEnvelope(env([], [], [
        { id: 'wamid.ID-BS-OUT-1', status: 'delivered', timestamp: '1765100100', recipient_user_id: BS,
          recipient_parent_user_id: 'US.ENT.1180000000000000001' },
        { id: 'wamid.ID-BS-OUT-2', status: 'failed', timestamp: '1765100101', recipient_user_id: BS,
          errors: [{ code: 131062, title: 'BSUID recipients are not supported for this message' }] },
      ]));
      const st = id => testDb.prepare('SELECT status FROM messages WHERE wamid = ?').get(id).status;
      assert.equal(st('wamid.ID-BS-OUT-1'), 'delivered', 'the wamid is the key; a missing recipient_id must not matter');
      assert.equal(st('wamid.ID-BS-OUT-2'), 'failed', 'and a failure with no contacts block is still recorded');
      const said = logsSince(mark);
      assert.match(said, /delivery failed — US\.13491208655302741918/, 'the log names the user ID as it is');
      assert.doesNotMatch(said, /\+US\./, '"+US.…" is not a phone number, and the log masker looks for +digits');
    } finally { wipe(BS); testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-BS-%'").run(); }
  });

  test('BSUID: the thread keeps the username Meta sends, and a later message without one does not erase it', () => {
    wipe(BS, SG);
    try {
      processEnvelope(env([{ id: 'wamid.ID-BS-U1', from_user_id: BS, timestamp: '1765100000', type: 'text', text: { body: 'hi' } }],
        [{ user_id: BS, profile: { name: 'Marco', username: 'marco.k' } }]));
      assert.equal(threadOf(BS).username, 'marco.k', 'the only handle an operator has for someone with no number');
      processEnvelope(env([{ id: 'wamid.ID-BS-U2', from_user_id: BS, timestamp: '1765100010', type: 'text', text: { body: 'hello?' } }],
        [{ user_id: BS, profile: { name: 'Marco' } }]));
      assert.equal(threadOf(BS).username, 'marco.k', 'a payload that leaves it out is not a removal');
      processEnvelope(env([{ id: 'wamid.ID-BS-U3', from: SG, from_user_id: BS, timestamp: '1765100020', type: 'text', text: { body: 'hey' } }],
        [{ wa_id: SG, user_id: BS, profile: { name: 'Asha', username: 'asha.r' } }]));
      assert.equal(threadOf(SG).username, 'asha.r', 'a phone user with a username keeps it too');
      const t = inboxSummary({ all: true }).threads.find(x => x.waId === BS);
      assert.equal(t.username, 'marco.k', 'the inbox list carries it to the screen');
      assert.equal(inboxThread(BS).username, 'marco.k', 'and so does the open conversation');
    } finally { wipe(BS, SG); }
  });

  test('BSUID: a username user with no profile name is listed as their @username, never as the raw ID', () => {
    wipe(BS);
    try {
      processEnvelope(env([{ id: 'wamid.ID-BS-N1', from_user_id: BS, timestamp: '1765100000', type: 'text', text: { body: 'hi' } }],
        [{ user_id: BS, profile: { username: 'marco.k' } }]));
      assert.equal(inboxSummary({ all: true }).threads.find(x => x.waId === BS).name, '@marco.k');
      testDb.prepare('UPDATE threads SET username = NULL WHERE wa_id = ?').run(BS);
      assert.equal(inboxThread(BS).name, 'Username user', 'with neither, a plain description rather than US.1349…');
    } finally { wipe(BS); }
  });

  testAsync('BSUID: a reply or a file to a username thread goes to "recipient", never "to"; 131062 is a sentence', async () => {
    const before = global.fetch;
    const sent = [];
    let refuse = false;
    global.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://graph.facebook.com/')) return before(url, opts);
      sent.push(JSON.parse(opts.body));
      if (refuse) return { ok: false, headers: new Map(), json: async () => ({ error: { code: 131062, message: '(#131062) BSUID recipients are not supported for this message' } }) };
      return { ok: true, headers: new Map(), json: async () => ({ messages: [{ id: `wamid.ID-BS-R${sent.length}` }] }) };
    };
    const asset = saveUpload({ buffer: Buffer.from(`%PDF-1.7 bsuid ${Math.random()}`),
      originalname: 'price-list.pdf', mimetype: 'application/pdf' }).asset;
    testDb.prepare('UPDATE media_assets SET media_id = ?, media_id_at = ? WHERE id = ?').run(`mid-${asset.id}`, Date.now(), asset.id);
    try {
      await withCreds(async () => {
        wipe(BS, IN);
        openThread(BS, 'Marco');
        openThread(IN, 'Sarah');
        assert.equal((await sendReply(BS, 'on my way')).ok, true);
        assert.equal(sent.at(-1).recipient, BS, 'Meta addresses a username user by their BSUID');
        assert.equal('to' in sent.at(-1), false, 'and "to" must be absent — if both are given, "to" wins');
        assert.equal((await sendMedia(BS, asset.id, 'list')).ok, true);
        assert.equal(sent.at(-1).recipient, BS, 'a file goes the same way');
        assert.equal('to' in sent.at(-1), false);
        assert.equal((await sendReply(IN, 'hello')).ok, true);
        assert.equal(sent.at(-1).to, IN, 'a phone thread is still addressed by "to"');
        assert.equal('recipient' in sent.at(-1), false);
        refuse = true;
        const r = await sendReply(BS, 'one more');
        assert.equal(r.ok, false);
        assert.match(r.error, /131062/, 'the code, so the operator can search for it');
        assert.match(r.error, /phone number/i, 'and the fix: this message cannot reach a username-only contact');
        assert.match(r.hint, /it needs a phone number/, 'the hint beside it says the same');
        const m = await sendMedia(BS, asset.id, 'list');
        assert.match(m.error, /131062/, 'the file path says the same');
      });
    } finally {
      global.fetch = before;
      wipe(BS, IN);
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-BS-R%'").run();
    }
  });

  test('BSUID: user_changed_user_id moves the conversation (and any opt-out) to the new ID; a replay changes nothing', () => {
    const OLD = 'US.11111111111111111111', NEW = 'US.22222222222222222222';
    wipe(OLD, NEW);
    try {
      processEnvelope(env([{ id: 'wamid.ID-SYS-1', from_user_id: OLD, timestamp: '1765100000', type: 'text', text: { body: 'hi' } }],
        [{ user_id: OLD, profile: { name: 'Rahul', username: 'rahul.v' } }]));
      contacts.disable(OLD, 'opt_out');
      const change = env([sysMsg('wamid.ID-SYS-2', { from_user_id: NEW,
        system: { type: 'user_changed_user_id', user_id: NEW, previous_user_id: OLD, body: 'User ID changed' } })]);
      processEnvelope(change);
      assert.equal(threadOf(OLD), undefined, 'the old ID no longer has a conversation of its own');
      assert.equal(threadOf(NEW).name, 'Rahul', 'it is the same person, under the ID Meta will now use');
      assert.equal(threadOf(NEW).username, 'rahul.v');
      assert.equal(threadOf(NEW).unread, 1, 'the unread chat came with them');
      assert.deepEqual(rowsOf(testDb, NEW), ['wamid.ID-SYS-1', 'wamid.ID-SYS-2'], 'their history and the change itself');
      assert.equal(contacts.isDisabled(NEW), true, 'an opt-out follows the person to their new ID');
      assert.equal(contacts.isDisabled(OLD), true, 'and is never lifted from the old one');
      processEnvelope(change);
      assert.equal(threadOf(OLD), undefined, 'a redelivered or replayed change does not recreate the old thread');
      assert.equal(threadOf(NEW).unread, 1, 'nor count anything twice');
    } finally { wipe(OLD, NEW); }
  });

  test('BSUID: user_changed_number is a visible line in the conversation — the phone thread is not silently re-keyed', () => {
    const NEWNUM = '6598765432';
    wipe(SG, NEWNUM);
    try {
      processEnvelope(env([{ id: 'wamid.ID-NUM-1', from: SG, timestamp: '1765100000', type: 'text', text: { body: 'hi' } }],
        [{ wa_id: SG, profile: { name: 'Asha' } }]));
      const before = threadOf(SG);
      const mark = logMark();
      processEnvelope(env([sysMsg('wamid.ID-NUM-2', { from: SG,
        system: { type: 'user_changed_number', wa_id: NEWNUM, body: 'Asha changed from +65 9123 4567 to +65 9876 5432' } })]));
      assert.ok(threadOf(SG), 'the conversation stays where it was — campaigns and opt-outs still name the old number');
      assert.equal(threadOf(NEWNUM), undefined, 'and nothing is invented under the new one');
      const line = testDb.prepare("SELECT body FROM messages WHERE wamid = 'wamid.ID-NUM-2'").get();
      assert.equal(line.body, `Changed their number to +${NEWNUM}`, 'the operator reads what happened, in the thread');
      assert.equal(threadOf(SG).last_inbound_at, before.last_inbound_at,
        'a notice from WhatsApp is not the customer writing, so it does not reopen the reply window');
      // Written +digits so the masker finds them: the log shows both numbers masked, never in full.
      const { maskPhones } = require('./src/lib/mask');
      assert.ok(logsSince(mark).includes(maskPhones(`+${SG} changed their WhatsApp number to +${NEWNUM}`)),
        'and the log says it in words, both numbers masked like every other phone in the log');
      assert.ok(!logsSince(mark).includes(SG), 'the full number never reaches the log');
      processEnvelope(env([sysMsg('wamid.ID-NUM-3', { from: SG,
        system: { type: 'user_changed_number', new_wa_id: '6591112222', body: 'changed' } })]));
      assert.equal(testDb.prepare("SELECT body FROM messages WHERE wamid = 'wamid.ID-NUM-3'").get().body,
        'Changed their number to +6591112222', 'the older payload names the new number new_wa_id');
    } finally { wipe(SG, NEWNUM); }
  });

  test('BSUID: user_preferences "stop" suppresses both identities as an opt-out; "resume" never re-enables', () => {
    wipe(SG, BS, DK);
    try {
      const stop = prefsEnv([{ wa_id: SG, user_id: BS, detail: 'User requested to stop marketing messages',
        category: 'marketing_messages', value: 'stop', timestamp: 1765100000 }]);
      processEnvelope(stop);
      assert.equal(suppressedUnder(SG)?.reason, 'opt_out', 'the phone they asked from is switched off as an opt-out');
      assert.equal(suppressedUnder(BS)?.reason, 'opt_out', 'and so is their user ID');
      const mark = logMark();
      processEnvelope(stop);
      assert.equal(logsSince(mark), '', 'a replay is a no-op: nothing new to say');
      processEnvelope(prefsEnv([{ wa_id: SG, user_id: BS, category: 'marketing_messages', value: 'resume', timestamp: 1765100100 }]));
      assert.equal(contacts.isDisabled(SG), true, 'resuming is their wish, but turning someone back on is the operator\'s call');
      assert.match(logsSince(mark), /re-enable.*Contacts/i, 'so the log tells the operator where to do it');
      let threw = null;
      try {
        processEnvelope(prefsEnv([{ value: 'stop', category: 'marketing_messages' },
          { user_id: 'US.33333333333333333333', value: 'stop', category: 'marketing_messages' },
          { wa_id: DK, value: 'stop', category: 'marketing_messages' }]));
      } catch (e) { threw = e; }
      assert.equal(contacts.isDisabled(DK), true, 'one unreadable item does not stop the rest of the batch');
      assert.equal(contacts.isDisabled('US.33333333333333333333'), true, 'wa_id can be missing; the user ID is enough');
      assert.ok(threw && /1 item\(s\) failed/.test(threw.message), 'and the bad one is reported, so the envelope stays for replay');
    } finally { wipe(SG, BS, DK, 'US.33333333333333333333'); }
  });

  testAsync('BSUID: a forward from a username user names them by name and @username, never "+US."', async () => {
    const F = require('./src/services/forward');
    const MIRROR2 = '919000000098';
    const saved = { ...S.config }, gap = F.PACE.gapMs;
    const before = global.fetch;
    const sent = [];
    global.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://graph.facebook.com/')) return before(url, opts);
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.ID-FWD-${sent.length}` }] }) };
    };
    try {
      wipe(BS, MIRROR2);
      Object.assign(S.config, { forwardEnabled: true, forwardTo: MIRROR2, forwardRemindMins: 0, forwardEnabledAt: 0 });
      F.settingsChanged(); F.PACE.gapMs = 0;
      openThread(MIRROR2, 'Owner');
      processEnvelope(env([{ id: 'wamid.ID-FWD-IN', from_user_id: BS, timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text', text: { body: 'do you deliver?' } }], [{ user_id: BS, profile: { name: 'Marco', username: 'marco.k' } }]));
      await F.kick();
      const body = sent.map(s => s.text?.body || '').find(t => t.includes('do you deliver?'));
      assert.ok(body, 'the forward went out');
      assert.match(body, /^From Marco \(@marco\.k\)/, 'the mirror is told who wrote, the way WhatsApp shows them');
      assert.doesNotMatch(body, /\+US\./, 'a user ID with a + in front reads as a broken phone number');
    } finally {
      global.fetch = before;
      Object.assign(S.config, saved); F.settingsChanged(); F.PACE.gapMs = gap;
      testDb.prepare("DELETE FROM forwards WHERE wamid = 'wamid.ID-FWD-IN'").run();
      testDb.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.ID-FWD-%'").run();
      wipe(BS, MIRROR2);
    }
  });

  test('BSUID: the screens label an ID the way the server does — @username, or "username user", never "+US."', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, 'public', 'ui.jsx'), 'utf8');
    const block = /\/\/ <identity>\n([\s\S]*?)\/\/ <\/identity>/.exec(src);
    assert.ok(block, 'ui.jsx keeps its identity label inside the <identity> fence this test reads');
    const { idLabel } = new Function(`${block[1]}; return { idLabel };`)();
    assert.equal(idLabel(SG), `+${SG}`, 'a phone is +digits');
    assert.equal(idLabel(BS, 'marco.k'), '@marco.k');
    assert.equal(idLabel(BS), 'username user');
    for (const k of KEYS) assert.equal(idLabel(k).startsWith('+'), isBsuidLib(k) === false, `${k}: the same rule as lib/phone`);
    const inbox = require('fs').readFileSync(require('path').join(__dirname, 'public', 'views', 'inbox.jsx'), 'utf8');
    assert.doesNotMatch(inbox, /\+\{(data|p|t|m)\.waId\}/, 'the inbox renders every id through idLabel, not a bare + in front');
  });

  testAsync('BSUID: campaign lists stay phone-only — a user ID never reaches a CSV, the export or a staged run', async () => {
    const { contacts: parsed, skipped } = parseCSV(Buffer.from('Name,Phone\nMarco,US.1234567890\nAsha,+65 9123 4567\n'));
    assert.deepEqual(parsed.map(c => c.dialStr), [SG], 'a user ID typed into a phone column is not a phone number');
    assert.equal(skipped.length, 1, 'and is reported as a row that could not be read, not dialled as 911234567890');
    wipe(BS);
    contacts.disable(BS, 'opt_out', 'Marco');
    try {
      await withRoutes(async api => {
        const csv = await (await fetch(`${api}/contacts/directory/export.csv`)).text();
        assert.doesNotMatch(csv, /US\.1349/, 'the re-uploadable list holds phone numbers only');
      }, 'contacts');
      assert.equal(contacts.isDisabled(BS), true, 'while the opt-out itself is kept');
      assert.ok(!contacts.list({ phonesOnly: true }).some(r => r.phone === BS), 'and "run it again on the server list" stages phones only');
      assert.ok(contacts.list().some(r => r.phone === BS), 'the directory itself still shows them');
    } finally { wipe(BS); }
  });

  // ── B10: phone cells as Excel writes them ─────────────────────────────────
  test('B10: a phone cell Excel wrote as 9000000001.0 is the number, not 90000000010, and the fix-up is counted', () => {
    const r = parseCSV(Buffer.from('Name,Phone\nAsha,9000000001.0\nRahul,919000000002.00\nSarah,919000000003\n'));
    const dialled = r.contacts.map(c => c.dialStr);
    assert.deepEqual(dialled, ['919000000001', '919000000002', '919000000003'],
      'the ".0" is a number format, not a digit — read as one it dials 90000000010, a stranger');
    assert.ok(!dialled.includes('90000000010'));
    assert.equal(r.excelDecimal, 2, 'every cell that had its ".0" dropped is counted, so the report can say so');
    assert.equal(r.guessedCountry, 1, 'and the bare 10 digits underneath are still the India guess, counted as one');
    assert.equal(normalizePhone('9000000001.0'), '919000000001', 'a typed number with the same artefact reads the same');
    assert.equal(normalizePhone('06.12.34.56.00'), normalizePhone('0612345600'),
      'a dotted number is untouched: only a run of digits followed by .0 is Excel\'s decimal');
  });

  test('B10: scientific notation is refused with the fix, never dialled', () => {
    const r = parseCSV(Buffer.from('Name,Phone\nMarco,9.19E+11\nSarah,9.19000000001E+11\nRahul,"9,19E+11"\nAsha,9000000001\n'));
    assert.deepEqual(r.contacts.map(c => c.dialStr), ['919000000001'],
      '9.19000000001E+11 read as digits is 91900000000111 — a fourteen-digit number nobody owns');
    assert.equal(r.sciNotation, 3);
    assert.equal(r.skipped.length, 3);
    for (const s of r.skipped) {
      assert.match(s.reason, /E\+11/, 'the reason quotes what Excel wrote, so the operator can find the cell');
      assert.match(s.reason, /Text/, 'and names the fix: format the column as Text');
    }
    for (const x of ['9.19E+11', '9.19000000001E+11', '9,19E+11', '9.19e11']) {
      assert.equal(normalizePhone(x), null, `${x}: lost digits cannot be guessed back`);
    }
  });

  testAsync('B10: the upload report says how many ".0" cells were fixed and how many Excel numbers were refused', async () => {
    const savedPhase = S.phase;
    S.phase = 'idle';
    const post = async (api, body) => {
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from(body)], { type: 'text/csv' }), 'list.csv');
      return (await fetch(`${api}/upload-csv`, { method: 'POST', body: form })).json();
    };
    try {
      await withRoutes(async api => {
        const before = logMark();
        const res = await post(api, 'Name,Phone\nAsha,919000000101.0\nMarco,9.19000000102E+11\n');
        assert.equal(res.ok, true, res.error);
        assert.equal(res.excelDecimal, 1, 'on the response, where the upload screen reads it');
        assert.equal(res.sciNotation, 1);
        const said = logsAfter(before).filter(l => l.level === 'warn').map(l => l.msg).join('\n');
        assert.match(said, /1 number.*"\.0"/, 'the fix-up is said out loud');
        assert.match(said, /scientific notation.*Text/i, 'and the refusal names the fix');

        const all = await post(api, 'Name,Phone\nMarco,9.19E+11\n');
        assert.equal(all.ok, false);
        assert.match(all.error, /Text/, 'a file Excel ruined entirely is refused with the fix, not "check your headers"');
      }, 'contacts');
    } finally { S.phase = savedPhase; }
  });

  // ── B5: a quote inside an unquoted field ───────────────────────────────────
  test('B5: an inch mark in a note is a character, not the start of a quoted field that swallows the rest of the file', () => {
    const file = 'Name,Phone,Notes\n'
      + 'Asha,919000000201,regular\n'
      + 'Rahul,919000000202,wants 4" pipes\n'
      + 'Marco,919000000203,\n'
      + 'Sarah,919000000204,call after 5\n'
      + 'Asha K,919000000205,\n'
      + 'Rahul M,919000000206,bulk order\n';
    const r = parseCSV(Buffer.from(file));
    assert.equal(r.contacts.length, 6, 'six rows are six contacts — the old tokenizer read 4" as an opening quote and made them two');
    assert.equal(r.skipped.length, 0);
    assert.equal(r.contacts[1].fields.Notes, 'wants 4" pipes', 'the inch mark is kept as written');
    assert.deepEqual(r.contacts.map(c => c.name), ['Asha', 'Rahul', 'Marco', 'Sarah', 'Asha K', 'Rahul M']);
  });

  test('B5: a quote that starts a field still quotes it — commas, newlines and doubled quotes inside', () => {
    const r = parseCSV(Buffer.from('Name,Phone,Notes\n"Rao, Asha",919000000211,"line one\nline two, with ""quotes"""\n'
      + 'Sarah "Sal" Lee,919000000212, "padded, quoted"\n'));
    assert.deepEqual(r.contacts.map(c => [c.name, c.fields.Notes]), [
      ['Rao, Asha', 'line one\nline two, with "quotes"'],
      ['Sarah "Sal" Lee', 'padded, quoted'],
    ], 'RFC 4180 quoting is unchanged where the quote opens the field, after spaces too; a quote mid-name is literal');
  });

  // ── B17: searching for a person by the number as people write it ──────────
  testAsync('B17: inbox people search finds a number typed with +, spaces or dashes, and a username typed with @', async () => {
    wipe(SG, BS);
    openThread(SG, 'Asha');
    testDb.prepare("INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at, username) VALUES (?, ?, 0, ?, ?, 'marco.k')")
      .run(BS, BS, Date.now(), Date.now());
    try {
      const inbox = require('./src/services/inbox');
      for (const q of ['+65 9123 4567', '+6591234567', '+65-9123-4567', '9123 4567', '6591234567']) {
        assert.ok(inbox.search(q).people.some(p => p.waId === SG), `"${q}" finds +${SG} — the + was searched as a literal character before`);
      }
      assert.ok(inbox.search('@marco.k').people.some(p => p.waId === BS && p.username === 'marco.k'),
        'a username user is found by the handle the screen shows for them');
      assert.ok(!inbox.search('+44 20').people.some(p => p.waId === SG), 'digits still have to match');
      await withRoutes(async api => {
        const r = await call(`${api}/inbox/search?q=${encodeURIComponent('+65 9123 4567')}`);
        assert.ok(r.body.people.some(p => p.waId === SG), 'and through the route the inbox calls');
      }, 'inbox');
      contacts.disable(SG, 'manual', 'Asha');
      assert.ok(contacts.page({ q: '+65 9123-4567' }).rows.some(r => r.phone === SG),
        'the Contacts directory search reads a typed number the same way');
    } finally { wipe(SG, BS); }
  });

  // ── B13: an opt-out is never downgraded ────────────────────────────────────
  test('B13: a later manual or failed_hard switch-off never overwrites an opt-out, or its date', () => {
    wipe(SG);
    try {
      assert.equal(contacts.disable(SG, 'opt_out', 'Asha'), true);
      const at = testDb.prepare('SELECT at FROM suppressed WHERE phone = ?').get(SG).at;
      for (const why of ['manual', 'failed_hard']) {
        assert.equal(contacts.disable(SG, why), false, `${why}: they are already off, for the stronger reason`);
        assert.equal(contacts.getRow(SG).disabled_reason, 'opt_out', `${why} must not turn "they asked us to stop" into "we switched them off"`);
        assert.deepEqual({ ...testDb.prepare('SELECT reason, at FROM suppressed WHERE phone = ?').get(SG) }, { reason: 'opt_out', at },
          'the suppression record keeps the reason and the day they asked — it is the proof');
      }
      contacts.remove(SG);
      contacts.disable(SG, 'manual');
      assert.equal(contacts.getRow(SG).disabled_reason, 'opt_out', 'a deleted contact disabled again by hand is still an opt-out');
      assert.equal(contacts.getRow(SG).disabled_at, at, 'dated by the opt-out itself');
    } finally { wipe(SG); }
    wipe(DK);
    try {
      contacts.disable(DK, 'failed_hard');
      assert.equal(contacts.disable(DK, 'opt_out'), true, 'an opt-out still overrides a weaker reason');
      assert.equal(contacts.getRow(DK).disabled_reason, 'opt_out');
      assert.equal(suppressedUnder(DK).reason, 'opt_out');
    } finally { wipe(DK); }
  });

  // ── B12: the opt-out proof comes from the suppression record ───────────────
  testAsync('B12: the disabled-list download includes opted-out people whose contact row was deleted', async () => {
    wipe(SG, DK, IN);
    try {
      contacts.disable(SG, 'opt_out', 'Asha');
      contacts.remove(SG);                       // deleted; the suppression outlives it
      contacts.disable(DK, 'manual', 'Rahul');
      testDb.prepare("INSERT INTO contacts (phone, name, first_seen, enabled, disabled_reason, disabled_at) VALUES (?, 'Sarah', 1, 0, 'manual', 1)").run(IN);
      await withRoutes(async api => {
        const rows = await (await fetch(`${api}/contacts/directory/download`)).json();
        const sg = rows.find(r => r.phone === SG);
        assert.ok(sg, 'an opt-out is proof of consent withdrawn; deleting the contact must not delete it from the record');
        assert.equal(sg.reason, 'opt_out');
        assert.equal(sg.contactDeleted, true, 'and the file says the contact row is gone, so nobody hunts for it');
        assert.ok(sg.disabledAt, 'dated');
        assert.equal(rows.find(r => r.phone === DK)?.contactDeleted, false);
        assert.ok(rows.some(r => r.phone === IN), 'a contact switched off before the suppression table existed is still listed');
        assert.equal(rows.filter(r => r.phone === SG).length, 1, 'each person once');
      }, 'contacts');
    } finally { wipe(SG, DK, IN); }
  });
}

console.log('\nreply');
const stubGraph = (impl) => {
  const before = global.fetch;
  global.fetch = impl;
  return () => { global.fetch = before; };
};

testAsync('a reply outside the window is refused without calling the network', async () => {
  let called = false;
  const restore = stubGraph(async () => { called = true; throw new Error('must not send'); });
  try {
    testDb.prepare("INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES ('919700000001','Stale',0,1,1)").run();
    const r = await sendReply('919700000001', 'hello?');
    assert.equal(r.ok, false);
    assert.match(r.error, /24-hour reply window/);
    assert.equal(called, false);
  } finally { restore(); }
});
testAsync('a reply to an unknown thread is refused', async () => {
  const r = await sendReply('919700009999', 'hello?');
  assert.equal(r.ok, false);
  assert.match(r.error, /24-hour reply window/);
});
testAsync('an empty reply is refused before anything else', async () => {
  const r = await sendReply('919700000001', '   ');
  assert.equal(r.ok, false);
  assert.match(r.error, /empty/);
});
testAsync('a reply inside the window is stored with no run_id', async () => {
  const now = Date.now();
  testDb.prepare("INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES ('919700000002','Fresh',0,?,?)").run(now, now);
  const restore = stubGraph(async () => ({
    ok: true,
    headers: new Map(),
    json: async () => ({ messages: [{ id: 'reply-1' }] }),
  }));
  const savedToken = require('./src/config').CFG.accessToken;
  const savedPhone = require('./src/config').CFG.phoneNumberId;
  require('./src/config').CFG.accessToken   = 'test-token';
  require('./src/config').CFG.phoneNumberId = '1234567890';
  try {
    const r = await sendReply('919700000002', 'on my way');
    assert.equal(r.ok, true);
    assert.equal(r.message.id, 'reply-1');
    const row = testDb.prepare("SELECT * FROM messages WHERE wamid = 'reply-1'").get();
    assert.equal(row.dir, 'out');
    assert.equal(row.body, 'on my way');
    assert.equal(row.status, 'sent');
    assert.equal(row.run_id, null, 'an inbox reply must not be counted in a campaign run');
    assert.equal(testDb.prepare("SELECT last_at FROM threads WHERE wa_id = '919700000002'").get().last_at, row.at);
  } finally {
    restore();
    require('./src/config').CFG.accessToken   = savedToken;
    require('./src/config').CFG.phoneNumberId = savedPhone;
  }
});

// ── Sending a file into the service window ────────────────────────────────────
// The half of the 131049 answer the retry ladder cannot give: the per-user
// marketing cap does not apply inside the 24-hour window, so a free-form send
// here reaches people no amount of retrying a marketing template will.
console.log('\ninbox — sendMedia');
{
  const openThread = (waId, name) => {
    const now = Date.now();
    testDb.prepare('INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?,?,0,?,?)')
      .run(waId, name, now, now);
  };
  // media_id is stamped fresh so ensureMediaId answers from the row instead of
  // uploading. These tests are about sendMedia; the 29-day refresh has its own.
  const seedAsset = () => {
    const a = saveUpload({
      buffer: Buffer.from(`%PDF-1.7 price list ${Math.random()}`),
      originalname: 'price-list.pdf', mimetype: 'application/pdf' }).asset;
    testDb.prepare('UPDATE media_assets SET media_id = ?, media_id_at = ? WHERE id = ?')
      .run(`mid-${a.id}`, Date.now(), a.id);
    return a;
  };

  // stubGraph swaps global.fetch, so the arguments are (url, opts) — the JSON
  // body Meta receives is opts.body, already serialised.
  const bodyOf = opts => JSON.parse(opts.body);

  const withCreds = async fn => {
    const CFGx = require('./src/config').CFG;
    const savedToken = CFGx.accessToken, savedPhone = CFGx.phoneNumberId;
    CFGx.accessToken = 'test-token'; CFGx.phoneNumberId = '1234567890';
    try { return await fn(); }
    finally { CFGx.accessToken = savedToken; CFGx.phoneNumberId = savedPhone; }
  };

  testAsync('media outside the window is refused without calling the network', async () => {
    let called = false;
    const restore = stubGraph(async () => { called = true; throw new Error('must not send'); });
    try {
      testDb.prepare("INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES ('919700000010','Closed',0,1,1)").run();
      const r = await sendMedia('919700000010', seedAsset().id, 'Price list');
      assert.equal(r.ok, false,
        'Meta would reject this as 131047 — refusing locally gives the operator a sentence instead of a code');
      assert.match(r.error, /24-hour reply window/);
      assert.equal(called, false, 'and it must not spend a Graph call to find that out');
    } finally { restore(); }
  });

  testAsync('an asset that is no longer in the library fails with a sentence, not a throw', async () => {
    openThread('919700000011', 'Asha');
    const r = await sendMedia('919700000011', 999999, 'here you go');
    assert.equal(r.ok, false, 'a deleted asset must not throw past the route');
    assert.match(r.error, /library/i, 'and must say what to do about it');
  });

  testAsync('an over-long caption is refused before anything else happens', async () => {
    openThread('919700000012', 'Rahul');
    const r = await sendMedia('919700000012', seedAsset().id, 'x'.repeat(CAPTION_LIMIT + 1));
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(String(CAPTION_LIMIT)),
      'Meta rejects an over-long caption with a code that never mentions the caption');
  });

  testAsync('a document send carries the filename and stores asset_id, not a media row', async () => {
    openThread('919700000013', 'Marco');
    const asset = seedAsset();
    let sent = null;
    const restore = stubGraph(async (url, opts) => {
      sent = bodyOf(opts);
      return { ok: true, headers: new Map(), json: async () => ({ messages: [{ id: 'media-out-1' }] }) };
    });
    try {
      await withCreds(async () => {
        const r = await sendMedia('919700000013', asset.id, 'August price list');
        assert.equal(r.ok, true, r.error);
        assert.equal(sent.type, 'document', 'Meta nests the descriptor under a key named after the type');
        assert.equal(sent.document.caption, 'August price list');
        assert.equal(sent.document.filename, 'price-list.pdf',
          'filename is meaningful on a document — without it the dealer sees a random id');

        const row = testDb.prepare("SELECT * FROM messages WHERE wamid = 'media-out-1'").get();
        assert.equal(row.asset_id, asset.id,
          'outbound media points at media_assets; the media table is swept at 90 days and would delete it');
        assert.equal(row.run_id, null, 'an inbox send is not campaign traffic');
        assert.equal(row.type, 'document');
        assert.equal(testDb.prepare("SELECT count(*) AS n FROM media WHERE wamid = 'media-out-1'").get().n, 0,
          'nothing outbound may ever land in the inbound media table');
      });
    } finally { restore(); }
  });

  testAsync('with no caption the filename stands in as the body', async () => {
    openThread('919700000014', 'Sarah');
    const asset = seedAsset();
    const restore = stubGraph(async () => ({
      ok: true, headers: new Map(), json: async () => ({ messages: [{ id: 'media-out-2' }] }) }));
    try {
      await withCreds(async () => {
        await sendMedia('919700000014', asset.id, '');
        const row = testDb.prepare("SELECT body FROM messages WHERE wamid = 'media-out-2'").get();
        assert.match(row.body, /price-list\.pdf/,
          'a NULL body is a blank line in the transcript, the search index and the thread preview');
      });
    } finally { restore(); }
  });

  testAsync('the sent file appears in the transcript as outbound media', async () => {
    openThread('919700000015', 'Asha');
    const asset = seedAsset();
    const restore = stubGraph(async () => ({
      ok: true, headers: new Map(), json: async () => ({ messages: [{ id: 'media-out-3' }] }) }));
    try {
      await withCreds(async () => {
        await sendMedia('919700000015', asset.id, 'list');
        const m = inboxThread('919700000015').messages.find(x => x.id === 'media-out-3');
        assert.ok(m.outMedia, 'without this the operator cannot see what they sent');
        assert.equal(m.outMedia.filename, 'price-list.pdf');
        assert.equal(m.outMedia.kind, 'document');
        assert.equal(m.media, null,
          'outMedia is a separate key: inbound carries a risk verdict, an expiry and a ' +
          'Keep/Discard decision, and none of those mean anything for the operator own file');
      });
    } finally { restore(); }
  });

  test('the inbox never learns about the opt-out list', () => {
    const src = require('fs').readFileSync('./src/services/inbox.js', 'utf8');
    assert.ok(!/require\('\.\/contacts'\)/.test(src),
      'someone who opted out of promotions and then writes in still deserves an answer — ' +
      'and a reply with a file attached is still a reply, not a marketing message');
  });
}

console.log('\nruns');
test('startRun returns an id and records the label', () => {
  const id = startRun('diwali_offer');
  assert.equal(typeof id, 'number');
  assert.equal(testDb.prepare('SELECT label FROM campaign_runs WHERE id = ?').get(id).label, 'diwali_offer');
  assert.equal(S.currentRunId, id);
});
test('recordOutbound writes the message and the thread in one go', () => {
  const runId = startRun('run-a');
  recordOutbound({ wamid: 'out-1', waId: '919900000001', name: 'Asha', body: 'Hi Asha', at: 5000, runId });
  const m = testDb.prepare("SELECT * FROM messages WHERE wamid = 'out-1'").get();
  assert.equal(m.dir, 'out');
  assert.equal(m.type, 'template');
  assert.equal(m.status, 'accepted');
  assert.equal(m.run_id, runId);
  const t = testDb.prepare("SELECT * FROM threads WHERE wa_id = '919900000001'").get();
  assert.equal(t.name, 'Asha');
  assert.equal(t.last_at, 5000);
  assert.equal(t.last_inbound_at, 0);   // an outbound send does not open the window
});
test('a campaign send does not mark the thread unread', () => {
  assert.equal(testDb.prepare("SELECT unread FROM threads WHERE wa_id = '919900000001'").get().unread, 0);
});
test('a new run zeroes the displayed counters and deletes nothing', () => {
  const runA = startRun('run-b');
  recordOutbound({ wamid: 'out-2', waId: '919900000002', name: 'B', body: 'x', runId: runA });
  applyStatus({ id: 'out-2', status: 'delivered' });
  assert.deepEqual(countsForRun(runA), { accepted: 1, delivered: 1, read: 0, failed: 0 });

  const runB = startRun('run-c');
  assert.deepEqual(countsForRun(runB), { accepted: 0, delivered: 0, read: 0, failed: 0 });
  assert.ok(testDb.prepare("SELECT 1 AS ok FROM messages WHERE wamid = 'out-2'").get(), 'prior run message must survive');
});
test('a status for a previous run updates that message without touching the current run', () => {
  const runA = startRun('run-d');
  recordOutbound({ wamid: 'out-3', waId: '919900000003', name: 'C', body: 'x', runId: runA });
  const runB = startRun('run-e');
  recordOutbound({ wamid: 'out-4', waId: '919900000004', name: 'D', body: 'x', runId: runB });
  applyStatus({ id: 'out-3', status: 'read' });
  assert.equal(countsForRun(runA).read, 1);
  assert.equal(countsForRun(runB).read, 0);
});
test('a redelivered outbound wamid does not duplicate the row', () => {
  const runId = startRun('run-f');
  recordOutbound({ wamid: 'out-5', waId: '919900000005', name: 'E', body: 'x', runId });
  recordOutbound({ wamid: 'out-5', waId: '919900000005', name: 'E', body: 'x', runId });
  assert.equal(testDb.prepare("SELECT count(*) AS n FROM messages WHERE wamid = 'out-5'").get().n, 1);
});
test('an outbound send to a thread that replied leaves the window intact', () => {
  testDb.prepare("INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES ('919900000006','F',0,4000,4000)").run();
  recordOutbound({ wamid: 'out-6', waId: '919900000006', name: 'F', body: 'x', at: 9000, runId: startRun('run-g') });
  const t = testDb.prepare("SELECT * FROM threads WHERE wa_id = '919900000006'").get();
  assert.equal(t.last_inbound_at, 4000);
  assert.equal(t.last_at, 9000);
});

console.log('\nstate snapshot');
// buildState() costs more as a run grows — about a third of a second at 100k
// contacts — while the broadcast window was a fixed 250 ms. Once one rebuild
// outlasts the window, rebuilding state is all the event loop does, and webhook
// acknowledgements queue behind it. Driven through the real coalescer with a
// rebuild the test controls, rather than by seeding a run big enough to be slow.
testAsync('broadcast — a slow rebuild stretches the window to 4× its cost, and the last state still lands', async () => {
  const { coalesce, coalesceDelay } = require('./src/services/status');
  assert.equal(coalesceDelay(10), 250, 'a cheap rebuild keeps the 250 ms floor, so one event still feels instant');
  assert.equal(coalesceDelay(300), 1200, 'rebuilds may never take more than about a quarter of the event loop');

  const BUILD = 70;                            // 4 × 70 = 280 ms — past the floor
  const sent = [];
  let state = 0;
  const fire = coalesce(() => {
    const t = performance.now();
    while (performance.now() - t < BUILD) {}   // synchronous, as buildState is
    sent.push({ state, at: performance.now() });
  });
  state = 1; fire();                           // leading edge: sent at once
  state = 2; fire();                           // inside the window: deferred…
  state = 3; fire();                           // …and folded into the same trailing send
  assert.equal(sent.length, 1, 'the leading edge is not delayed — a single event still arrives at once');

  const until = Date.now() + 3000;
  while (sent.length < 2 && Date.now() < until) await new Promise(r => setTimeout(r, 20));
  assert.equal(sent.length, 2, 'three calls inside one window cost two rebuilds, not three');
  assert.ok(sent[1].at - sent[0].at >= 4 * BUILD,
    `sent ${Math.round(sent[1].at - sent[0].at)} ms apart — the window must stretch with the cost of a rebuild`);
  assert.equal(sent[1].state, 3, 'and the trailing edge carries the LAST state: deferred, never dropped');
});
test('displayed counters are derived from the current run', () => {
  const runId = startRun('snapshot-run');
  recordOutbound({ wamid: 'snap-1', waId: '919911000001', name: 'One', body: 'x', runId });
  recordOutbound({ wamid: 'snap-2', waId: '919911000002', name: 'Two', body: 'x', runId });
  applyStatus({ id: 'snap-1', status: 'read' });
  const st = buildState();
  assert.equal(st.accepted, 2);
  assert.equal(st.delivered, 1);
  assert.equal(st.read, 1);
});
// `failed` used to be an in-memory counter added to a count over the message
// rows, and the same contact could be inside both. It is one query over the
// queue now, and it separates "gave up on this person" from "this number cannot
// receive messages at all" — two different things to do about it.
test('failures and undeliverable numbers are counted separately, from the queue', () => {
  const { buildRun: br, recordRecipientSent: sent } = require('./server');
  const runId = startRun('snapshot-run-failed');
  const p = [{ name: 'Cap', dialStr: '919911000010' }, { name: 'Ghost', dialStr: '919911000011' }];
  br(runId, p);
  p.forEach((c, i) => {
    recordOutbound({ wamid: `snapf-${i}`, waId: c.dialStr, name: c.name, body: 'x', runId });
    sent(runId, c.dialStr, `snapf-${i}`);
  });
  applyStatus({ id: 'snapf-0', status: 'failed', errors: [{ code: 131049, title: 'Not delivered' }] });
  applyStatus({ id: 'snapf-1', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable' }] });

  const st = buildState();
  assert.equal(st.failed, 1, 'the per-user cap is a failure of this attempt');
  assert.equal(st.unreachable, 1, 'the undeliverable number is not — no attempt will ever work');
  assert.equal(st.funnel.failed + st.funnel.unreachable, 2, 'and the card agrees with the tiles');
});
test('starting a new run resets the displayed counters to zero', () => {
  startRun('snapshot-run-2');
  const st = buildState();
  assert.equal(st.accepted, 0);
  assert.equal(st.delivered, 0);
  assert.equal(st.read, 0);
});
test('spent is priced on delivered messages in the current run', () => {
  const runId = startRun('snapshot-run-3');
  // Staged as a recipient, because that is what a campaign contact IS. Spend is
  // priced off the queue now, not off the message rows — see the test below.
  buildRun(runId, [{ dialStr: '919911000004', name: 'Four' }]);
  recordRecipientSent(runId, '919911000004', 'snap-4');
  recordOutbound({ wamid: 'snap-4', waId: '919911000004', name: 'Four', body: 'x', runId });
  applyStatus({ id: 'snap-4', status: 'delivered' });
  const st = buildState();
  assert.equal(st.pricing.spent, spentCost(1, rateFor(S.config.templateCategory)));
});
// /api/test-send stamps its message row with the CURRENT run — deliberately, so
// the operator watches accepted → delivered → read in front of them — but it
// stages no recipient. Pricing spend off the message rows therefore billed test
// sends against a campaign whose estimate came from the queue, so the two halves
// of one pricing object described different sets of people. The same split is
// why the Dashboard's Delivered tile could read one higher than the Delivered
// row in the card directly beneath it.
test('a test send does not spend the campaign, and does not move its funnel', () => {
  const runId = startRun('snapshot-run-4');
  buildRun(runId, [{ dialStr: '919911000005', name: 'Five' }]);
  const before = buildState();

  recordOutbound({ wamid: 'snap-test', waId: '919911000099', name: 'tester', body: 'x', runId });
  applyStatus({ id: 'snap-test', status: 'delivered' });
  const after = buildState();

  assert.equal(after.pricing.spent, before.pricing.spent,
    'a number that was never on the list cannot have cost this campaign anything');
  assert.deepEqual(after.funnel, before.funnel,
    'and it is not one of the contacts the funnel is accounting for');
  assert.equal(after.delivered, before.delivered + 1,
    'the message-table view still sees it — that surface is "what has this number sent"');
});
test('the snapshot still carries every key the frontend reads', () => {
  const st = buildState();
  for (const k of ['phase','currentIdx','total','accepted','delivered','read','failed','skipped',
                   'dailyCount','dailyCap','quality','warmup','pricing','inboxUnread','pauseReason','funnel',
                   'config','configured','currentContact','limits','disabledCount','contacts','optOutLabel']) {
    assert.ok(k in st, `buildState lost the "${k}" key`);
  }
});
// Contract C1. The cap tile needs the count the cap IN FORCE is compared
// against, and which window it counts over — while the warm-up rung governs that
// is the last 24 hours, not today, and `dailyCount` (the IST day, "today" on
// screen) is a different number. The tile must not reconstruct either.
test('the snapshot publishes the count the cap in force is compared against, and its window', () => {
  const { capCount } = require('./server');
  const saved = { days: [...W.days], enabled: W.enabled, cap: S.config.dailyCap, quality: S.quality };
  try {
    Object.assign(W, { enabled: true, days: ['2026-01-01'] }); S.config.dailyCap = 0; S.quality = 'GREEN';
    let st = buildState();
    assert.equal(st.capWindow, '24h', 'the rung is the cap, so the tile has to say "in the last 24 hours"');
    assert.equal(st.capCount, capCount(), 'the number the loop compares against, not a second derivation');
    S.config.dailyCap = 10;
    st = buildState();
    assert.equal(st.capWindow, 'day');
    assert.equal(st.capCount, st.dailyCount, 'under your own cap the count IS today\'s');
  } finally {
    Object.assign(W, { days: saved.days, enabled: saved.enabled });
    S.config.dailyCap = saved.cap; S.quality = saved.quality;
  }
});

const fsx   = require('node:fs');
const pathx = require('node:path');
const osx   = require('node:os');

// ── P2a: one list, one switch ─────────────────────────────────────────────────
console.log('\ncontacts — enable / disable');
{
  const C = require('./server').contacts;
  let seq = 0;
  const phone = () => `9199000${String(++seq).padStart(4, '0')}`;
  const csv = rows => Buffer.from('Name,Mobile Phone\n' + rows.map(r => r.join(',')).join('\n') + '\n');

  test('an unknown number is not disabled — the test-send box accepts typed numbers', () => {
    assert.equal(C.isDisabled('919888800001'), false);
    assert.equal(C.isEnabled('919888800001'), true);
  });

  test('disable creates the row when the contact has never been in a CSV', () => {
    const p = phone();
    assert.equal(C.disable(p, 'opt_out'), true);
    assert.equal(C.isDisabled(p), true);
    assert.equal(C.getRow(p).disabled_reason, 'opt_out');
  });

  test('disabling twice for the same reason is not a second event', () => {
    const p = phone();
    assert.equal(C.disable(p, 'opt_out'), true);
    assert.equal(C.disable(p, 'opt_out'), false,
      'a webhook redelivery of one opt-out tap is not two opt-outs');
  });

  test('a later reason overwrites an earlier one', () => {
    const p = phone();
    C.disable(p, 'manual');
    assert.equal(C.disable(p, 'failed_hard'), true);
    assert.equal(C.getRow(p).disabled_reason, 'failed_hard');
  });

  test('an unknown reason is stored as manual rather than written verbatim', () => {
    const p = phone();
    C.disable(p, 'whatever');
    assert.equal(C.getRow(p).disabled_reason, 'manual');
  });

  test('enable clears the reason, and enabling an unknown number is a no-op', () => {
    const p = phone();
    C.disable(p, 'manual');
    assert.equal(C.enable(p), true);
    assert.equal(C.isDisabled(p), false);
    assert.equal(C.getRow(p).disabled_reason, null);
    assert.equal(C.enable('919888800002'), false, 'nothing to enable is not a change');
  });

  // THE test for this phase. `enabled` is absent from the upsert's SET list on
  // purpose, and an absence is exactly what a future contributor "fixes" by
  // helpfully adding `enabled = excluded.enabled`.
  test('re-uploading the same CSV never resurrects someone who opted out', () => {
    const p = phone();
    const file = csv([['Asha', p]]);
    C.upsertFromCsv(parseCSV(file).contacts, { filename: 'list.csv' });
    C.disable(p, 'opt_out');

    C.upsertFromCsv(parseCSV(file).contacts, { filename: 'list.csv' });
    assert.equal(C.isDisabled(p), true, 'a re-upload must not undo an opt-out');
    assert.equal(C.getRow(p).disabled_reason, 'opt_out');
  });

  test('the upsert refreshes the name but never first_seen', () => {
    const p = phone();
    C.upsertFromCsv(parseCSV(csv([['Asha', p]])).contacts, {});
    const first = C.getRow(p).first_seen;
    assert.equal(C.getRow(p).name, 'Asha');

    C.upsertFromCsv(parseCSV(csv([['Asha Rao', p]])).contacts, {});
    assert.equal(C.getRow(p).name, 'Asha Rao', 'a corrected name should stick');
    assert.equal(C.getRow(p).first_seen, first, 'but the contact is not newly seen');
  });

  test('a manual rename survives a numbers-only re-upload; a brand-new row still gets "Contact"', () => {
    const p1 = phone(), p2 = phone();
    C.upsertFromCsv(parseCSV(Buffer.from(`${p1}\n`)).contacts, {});
    assert.equal(C.rename(p1, 'Asha Rao').ok, true);

    // Re-upload the same headerless, numbers-only file — which parses p1's
    // name back to the 'Contact' placeholder — alongside a number never seen
    // before.
    C.upsertFromCsv(parseCSV(Buffer.from(`${p1}\n${p2}\n`)).contacts, {});
    assert.equal(C.getRow(p1).name, 'Asha Rao',
      'the placeholder from a numbers-only re-upload must not overwrite a real name');
    assert.equal(C.getRow(p2).name, 'Contact', 'a genuinely new row with no name is still the placeholder');
  });

  test('extra CSV columns are stored verbatim for a later phase to read', () => {
    const p = phone();
    const file = Buffer.from(`Name,Mobile Phone,City\nAsha,${p},Pune\n`);
    C.upsertFromCsv(parseCSV(file).contacts, {});
    assert.deepEqual(JSON.parse(C.getRow(p).fields_json), { City: 'Pune' });
    // The directory export produces a two-column file and advertises re-upload
    // as the recovery for a lost original — that round trip must not be the
    // thing that wipes the fields this column exists to preserve.
    C.upsertFromCsv(parseCSV(csv([['Asha', p]])).contacts, {});
    assert.deepEqual(JSON.parse(C.getRow(p).fields_json), { City: 'Pune' },
      'a re-upload with no extra columns keeps what an earlier upload stored');
    // A file that DOES carry extra columns still overwrites.
    C.upsertFromCsv(parseCSV(Buffer.from(`Name,Mobile Phone,City\nAsha,${p},Mumbai\n`)).contacts, {});
    assert.deepEqual(JSON.parse(C.getRow(p).fields_json), { City: 'Mumbai' });
  });

  test('the upload is recorded with what happened to the file', () => {
    const p = phone();
    const file = Buffer.from(`Name,Mobile Phone\nAsha,${p}\nGhost,not-a-number\n`);
    const { contacts: parsed, skipped } = parseCSV(file);
    const r = C.upsertFromCsv(parsed, { filename: 'mixed.csv', skippedCount: skipped.length });
    assert.equal(r.rowCount, 1);
    assert.equal(r.newCount, 1);
    assert.equal(r.skippedCount, 1, 'the row the parser could not read is on the record');

    const again = C.upsertFromCsv(parsed, { filename: 'mixed.csv', skippedCount: 0 });
    assert.equal(again.newCount, 0, 'the second upload introduces nobody new');
  });

  test('counts separate enabled from disabled', () => {
    const before = C.counts();
    const p = phone();
    C.upsertFromCsv(parseCSV(csv([['Asha', p]])).contacts, {});
    assert.equal(C.counts().enabled, before.enabled + 1);
    C.disable(p, 'manual');
    assert.equal(C.counts().disabled, before.disabled + 1);
    assert.equal(C.counts().total, before.total + 1);
  });

  test('the disabled list carries the reason, for the operator and for Meta', () => {
    const p = phone();
    C.disable(p, 'opt_out');
    const row = C.disabledRows().find(r => r.phone === p);
    assert.ok(row, 'a disabled contact must appear on the list you can hand over');
    assert.equal(row.disabled_reason, 'opt_out');
    assert.ok(row.disabled_at > 0);
  });

  // The decision that makes this a switch and not a blocklist: disabled stops
  // CAMPAIGNS and nothing else. services/inbox.js does not import this module
  // at all, and that is the enforcement.
  test('nothing in the inbox path consults the enabled column', () => {
    const src = fsx.readFileSync('./src/services/inbox.js', 'utf8');
    assert.ok(!/services\/contacts|isDisabled|isEnabled/.test(src),
      'a disabled contact who writes in still deserves an answer');
  });
}

console.log('\ncontacts routes — /upload-csv reports the country guess (contract C3)');
{
  // Mirrors startMediaServer: the router mounted bare, so the JSON shape and
  // the log line are exercised without the auth gate or the rest of the app.
  function startContactsServer() {
    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/contacts'));
    const s = http.createServer(a);
    return new Promise(r => s.listen(0, () => r(s)));
  }

  let seq = 0;
  // Bare 10 digits, no country code — same shape as this suite's other
  // fixtures (9000000001+), but counter-based like the other contacts test
  // sections' phone()/nextPhone() generators, so a hard-coded literal here
  // can never collide with a number some other test already seeded into the
  // shared in-memory database.
  const bareNum = () => `900000${String(++seq).padStart(4, '0')}`;

  testAsync('the response and the log both name how many numbers were assumed Indian', async () => {
    const savedPhase = S.phase;
    S.phase = 'idle';                     // campaignBlocker must see no run in the way
    const server = await startContactsServer();
    try {
      const port = server.address().port;
      const body = `name,phone\nAsha,${bareNum()}\nRahul,+91 ${bareNum()}\n`;
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from(body)], { type: 'text/csv' }), 'list.csv');
      const before = logMark();

      const res = await (await fetch(`http://127.0.0.1:${port}/api/upload-csv`,
        { method: 'POST', body: form })).json();
      assert.equal(res.ok, true, res.error);
      assert.equal(res.guessedCountry, 1, 'contract C3 — B7 reads this straight off the response, not out of a log line');

      const warned = logsAfter(before).some(l => l.level === 'warn' && /assumed to be \+91/.test(l.msg));
      assert.ok(warned, 'a guess this large must be said out loud, the same way the guessed-column warning already is');
    } finally { server.close(); S.phase = savedPhase; }
  });

  testAsync('a fully +-written upload guesses nothing, and the response says so', async () => {
    const savedPhase = S.phase;
    S.phase = 'idle';
    const server = await startContactsServer();
    try {
      const port = server.address().port;
      const body = `Name,Mobile Phone\nAsha,+91 ${bareNum()}\n`;
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from(body)], { type: 'text/csv' }), 'list.csv');

      const res = await (await fetch(`http://127.0.0.1:${port}/api/upload-csv`,
        { method: 'POST', body: form })).json();
      assert.equal(res.ok, true, res.error);
      assert.equal(res.guessedCountry, 0);
      assert.equal(res.guessedPhone, null, 'a named header column is not a guess — contract C3 keeps both fields on every response');
    } finally { server.close(); S.phase = savedPhase; }
  });

  // Item 6b: a bare "+" with only 10 digits is dialled exactly as written, not
  // turned into a guess — so it must be reported beside guessedCountry, never
  // folded into it, the same way guessedPhone and guessedCountry are already
  // kept apart.
  testAsync('a "+" with only 10 digits is reported as shortPlus, not folded into guessedCountry', async () => {
    const savedPhase = S.phase;
    S.phase = 'idle';
    const server = await startContactsServer();
    try {
      const port = server.address().port;
      const body = `name,phone\nAsha,+${bareNum()}\n`;
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from(body)], { type: 'text/csv' }), 'list.csv');
      const before = logMark();

      const res = await (await fetch(`http://127.0.0.1:${port}/api/upload-csv`,
        { method: 'POST', body: form })).json();
      assert.equal(res.ok, true, res.error);
      assert.equal(res.shortPlus, 1, 'a bare "+" with 10 digits is dialled as written, not re-guessed as Indian');
      assert.equal(res.guessedCountry, 0, 'nothing here was changed before sending, so it is not a guess');

      const warned = logsAfter(before).some(l => l.level === 'warn' && /only 10 digits/.test(l.msg));
      assert.ok(warned, 'said out loud beside the guessedCountry warning, the same way that guess already is');
    } finally { server.close(); S.phase = savedPhase; }
  });
}

console.log('\ncontacts — opt-outs.json import');
{
  const C = require('./server').contacts;
  const tmp = () => pathx.join(osx.tmpdir(), `wa-optouts-${process.pid}-${Date.now()}-${Math.random()}.json`);

  test('the old flat file folds into contacts as opt_out, then gets renamed away', () => {
    const f = tmp();
    fsx.writeFileSync(f, JSON.stringify(['919777700001', '919777700002']));
    const r = C.migrateOptOuts({ optOuts: f });
    assert.equal(r.imported, 2);
    assert.equal(C.getRow('919777700001').disabled_reason, 'opt_out');
    assert.ok(!fsx.existsSync(f), 'the source is renamed so a later boot has nothing to find');
    assert.ok(fsx.existsSync(`${f}.migrated`));
    fsx.rmSync(`${f}.migrated`, { force: true });
  });

  test('an entry the parser could not read is named in the warn log, not just missing from the count', () => {
    const f = tmp();
    fsx.writeFileSync(f, JSON.stringify(['919777700003', 'not-a-number']));
    const before = logMark();
    const r = C.migrateOptOuts({ optOuts: f });
    assert.equal(r.imported, 1, 'the one parseable entry still imports');
    const warned = logsAfter(before).some(l => l.level === 'warn' && /not-a-number/.test(l.msg));
    assert.ok(warned, 'the count alone cannot say WHICH opt-out did not carry over — the entry has to be named');
    fsx.rmSync(`${f}.migrated`, { force: true });
  });

  test('a long list of unreadable entries is capped in the log, not printed in full', () => {
    const f = tmp();
    const bad = Array.from({ length: 12 }, (_, i) => `bad-entry-${i}`);
    fsx.writeFileSync(f, JSON.stringify(['919777700005', ...bad]));
    const before = logMark();
    const r = C.migrateOptOuts({ optOuts: f });
    assert.equal(r.imported, 1);
    const warned = logsAfter(before).find(l => l.level === 'warn' && /could not be read/.test(l.msg));
    assert.ok(warned, 'still warns even when the list is long');
    assert.match(warned.msg, /^12 entries/, 'the count in the sentence is the true total, matching routes/contacts.js\'s skipped/duplicates reporting');
    assert.ok(warned.msg.includes('…'), 'the list itself is capped at 10, same as skipped/duplicates rows');
    assert.ok(!warned.msg.includes('bad-entry-11'), 'only the first 10 are named — a hundred-entry file must not become a hundred-name log line');
    fsx.rmSync(`${f}.migrated`, { force: true });
  });

  test('a missing file is a no-op, not an error', () => {
    assert.deepEqual(C.migrateOptOuts({ optOuts: tmp() }), { imported: 0, skipped: true });
  });

  test('an unreadable file is left in place rather than renamed away', () => {
    const f = tmp();
    fsx.writeFileSync(f, '{ this is not json');
    const r = C.migrateOptOuts({ optOuts: f });
    assert.equal(r.imported, 0);
    assert.ok(fsx.existsSync(f), 'renaming it would declare success on a silent loss of the list');
    fsx.rmSync(f, { force: true });
  });
}

// ── P2b: the queue on disk ────────────────────────────────────────────────────
console.log('\nrun_recipients — the send queue');
{
  const M = require('./server');
  const C = M.contacts;
  const { buildRun, nextPending, recordRecipientSent, recordRecipientSkipped,
          progressForRun, skippedForRun, recipientsForRun } = M;

  let runSeq = 0;
  const newRun = () => Number(db.prepare('INSERT INTO campaign_runs (started_at, label) VALUES (?, ?)')
    .run(Date.now(), `t${++runSeq}`).lastInsertRowid);
  let pseq = 0;
  const people = n => Array.from({ length: n }, (_, i) => ({
    name: `P${i}`, dialStr: `9198800${String(++pseq).padStart(5, '0')}` }));

  test('a run stages every contact in order, and pending starts at the first', () => {
    const run = newRun();
    const p = people(3);
    const prog = buildRun(run, p);
    assert.equal(prog.total, 3);
    assert.equal(prog.pending, 3);
    assert.equal(nextPending(run).phone, p[0].dialStr, 'seq order, not insertion luck');
  });

  test('pending advances only when a row is actually resolved', () => {
    const run = newRun();
    const p = people(3);
    buildRun(run, p);

    recordRecipientSent(run, p[0].dialStr, 'wamid.a');
    assert.equal(nextPending(run).phone, p[1].dialStr);

    recordRecipientSkipped(run, p[1].dialStr, 'failed', 131000);
    assert.equal(nextPending(run).phone, p[2].dialStr);

    recordRecipientSent(run, p[2].dialStr, 'wamid.c');
    assert.equal(nextPending(run), null, 'an exhausted queue is null, not an index past the end');
    assert.deepEqual(progressForRun(run),
      { total: 3, sent: 2, skipped: 1, disabled: 0, retrying: 0, stopped: 0, pending: 0, attempted: 3 });
  });

  // The whole reason this table exists. The old design saved an integer, and an
  // integer a crash leaves ahead of reality silently skips people.
  test('resume after a crash re-reads the queue and repeats nobody', () => {
    const run = newRun();
    const p = people(5);
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'wamid.0');
    recordRecipientSent(run, p[1].dialStr, 'wamid.1');

    // "Crash": nothing in memory survives. The queue is asked again from zero.
    assert.equal(nextPending(run).phone, p[2].dialStr,
      'resume lands on the first unsent row, derived from what was actually sent');
    const sent = recipientsForRun(run).filter(r => r.wamid).map(r => r.phone);
    assert.deepEqual(sent, [p[0].dialStr, p[1].dialStr], 'and nobody already messaged is queued again');
  });

  test('a disabled contact is staged as a skipped row, not left out', () => {
    const run = newRun();
    const p = people(3);
    C.upsertFromCsv(p, {});
    C.disable(p[1].dialStr, 'opt_out');
    const prog = buildRun(run, p, phone => (C.isDisabled(phone) ? 'disabled' : null));

    assert.equal(prog.total, 3, 'they are still on the list');
    assert.equal(prog.disabled, 1);
    assert.equal(prog.pending, 2, 'but the loop never reaches them');
    assert.equal(nextPending(run).phone, p[0].dialStr);

    const report = skippedForRun(run);
    assert.equal(report.length, 1);
    assert.equal(report[0].phone, p[1].dialStr,
      'a row that was never inserted could not tell the operator anything');
    assert.equal(report[0].skipped_reason, 'disabled');
  });

  test('the skip report carries the Meta code that caused each one', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    recordRecipientSkipped(run, p[0].dialStr, 'skipped', 131049);
    recordRecipientSkipped(run, p[1].dialStr, 'failed', 132001);
    const byPhone = Object.fromEntries(skippedForRun(run).map(r => [r.phone, r]));
    assert.equal(byPhone[p[0].dialStr].error_code, 131049);
    assert.equal(byPhone[p[1].dialStr].skipped_reason, 'failed');
    assert.ok(byPhone[p[0].dialStr].attempted_at > 0);
  });

  test('rebuilding a run replaces its queue rather than doubling it', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    const again = buildRun(run, p);
    assert.equal(again.total, 2, 'a primary key on (run_id, phone) is not enough on its own');
  });

  test('billable follows a disable made after the queue was staged', () => {
    const run = newRun();
    const p = people(3);
    C.upsertFromCsv(p, {});
    buildRun(run, p, phone => (C.isDisabled(phone) ? 'disabled' : null));
    assert.equal(M.billableForRun(run), 3);

    // The loop re-checks and will skip them, so no money is spent either way —
    // but an operator who has just disabled someone expects the number to move.
    C.disable(p[1].dialStr, 'manual');
    assert.equal(M.billableForRun(run), 2, 'the estimate must not go on counting them');
  });

  test('a message already sent stays billable even if the contact is disabled after', () => {
    const run = newRun();
    const p = people(2);
    C.upsertFromCsv(p, {});
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'w-billed');
    C.disable(p[0].dialStr, 'opt_out');
    assert.equal(M.billableForRun(run), 2,
      'that message went out and Meta will bill for it regardless of what happened next');
  });

  test('a skipped row costs nothing and is not billable', () => {
    const run = newRun();
    const p = people(3);
    buildRun(run, p);
    recordRecipientSkipped(run, p[0].dialStr, 'failed', 132001);
    assert.equal(M.billableForRun(run), 2);
  });

  test('billable for no run is zero, never a throw', () => {
    assert.equal(M.billableForRun(null), 0);
  });

  test('progress for no run at all is zeroes, never a throw', () => {
    assert.deepEqual(progressForRun(null),
      { total: 0, sent: 0, skipped: 0, disabled: 0, retrying: 0, stopped: 0, pending: 0, attempted: 0 });
    assert.equal(nextPending(null), null);
    assert.deepEqual(skippedForRun(null), []);
  });

  test('the same person twice in one CSV is staged once', () => {
    const run = newRun();
    const p = people(1);
    const prog = buildRun(run, [p[0], { ...p[0], name: 'Duplicate' }]);
    assert.equal(prog.total, 1, 'the primary key is (run_id, phone)');
  });
}

console.log('\nskipDisposition — the classifier the report groups by');
{
  const { skipDisposition, SKIP_DISPOSITIONS } = require('./server');
  test('every code it returns is one the report knows how to render', () => {
    for (const code of [131026, 131049, 131047, 130429, 132001, 131042, 0, null, undefined]) {
      assert.ok(SKIP_DISPOSITIONS.includes(skipDisposition(code)),
        `skipDisposition(${code}) returned something the report cannot group`);
    }
  });
  test('it never throws, whatever it is handed', () => {
    for (const junk of ['', 'abc', {}, [], NaN, Infinity, -1]) {
      assert.doesNotThrow(() => skipDisposition(junk));
    }
  });

  // The policy itself, asserted per code. These four are the ones the loop
  // branches on, so a change here changes who gets messaged again.
  test('it sorts by whether another attempt could possibly work', () => {
    assert.equal(skipDisposition(131049), 'retry',
      'the per-person marketing cap is about the moment — nothing on our side caused it');
    assert.equal(skipDisposition(-1), 'retry',
      'a network throw is the blip that used to drop contact #340 from a run forever');
    assert.equal(skipDisposition(131026), 'permanent',
      'undeliverable is a property of the number; retrying it is never right');
    assert.equal(skipDisposition(132015), 'fix',
      'a paused template fails identically on every retry until a human fixes it');
    assert.equal(skipDisposition(131047), 'fix',
      'outside the 24h window is our bug — we sent the wrong kind of message');
  });

  test('a code the table has never seen is unclassified, not guessed', () => {
    assert.equal(skipDisposition(999999), 'unclassified',
      'a new Meta code must not silently cost re-sends, nor silently write someone off');
  });

  // 131050 is the person choosing, inside WhatsApp, to stop marketing from this
  // business. Permanent — no retry changes their mind — but it is an opt-out,
  // not a number that cannot receive messages, and the two are switched off
  // with different reasons so the report files them apart.
  test('131050 is permanent and switches the contact off as an opt-out', () => {
    const { disableReasonFor, explainError: explain } = require('./server');
    assert.equal(skipDisposition(131050), 'permanent', 'retrying someone who turned marketing off is messaging them against their wish');
    assert.equal(disableReasonFor(131050), 'opt_out', 'they asked to stop, nothing is wrong with their number');
    assert.equal(disableReasonFor(131026), 'failed_hard', 'every other permanent code is about the number');
    assert.match(explain(131050) || '', /turned off marketing messages/, 'the report says what the person did');
    assert.match(explain(131050), /opt back in/, 'and when re-enabling them is right');
  });

  // 130497 is a country-level block on this business — typically marketing to
  // US numbers. A policy that can lift, so the number must not be written off,
  // and every retry inside it fails the same way: reported, never retried.
  test('130497 is explained, and neither retried nor written off', () => {
    const { explainError: explain } = require('./server');
    assert.equal(skipDisposition(130497), 'unclassified', 'not retried, and not a reason to switch a real customer off');
    assert.match(explain(130497) || '', /country/, 'a sentence the operator can act on, not a bare number to look up');
    const phone = '919400000021';
    assert.equal(suppressIfPermanent(phone, 130497, 'Sarah'), false);
    assert.equal(require('./server').contacts.isDisabled(phone), false, 'the country block can lift; the contact stays on the list');
  });
}

// ── Quiet hours ───────────────────────────────────────────────────────────────
// The retry ladder now runs for up to a day, so a rung can land at 3am. Delivery
// would work; what breaks is the quality rating, because a night notification is
// what a dealer blocks and reports — and the quality rating gates the messaging
// tier. Every assertion below is on a fixed timestamp, so none of them wait.
console.log('\nlib/schedule — retries do not fire in the middle of the night');
{
  const { deferPastQuietHours, IST_OFFSET_MS } = require('./server');

  // IST instants built out of UTC, so these mean the same thing on a laptop in
  // IST and on a server in UTC. 18:30 UTC is 00:00 IST the following day.
  const ist = (y, m, d, h, min = 0) => Date.UTC(y, m - 1, d, h - 5, min - 30);

  // The sending window is 05:00–23:00 IST (owner decision, 2026-10): quiet
  // hours are [23:00, 05:00) and anything inside them moves to 05:00 — no
  // 08:00, no grace hour.
  test('deferPastQuietHours — the window is [23:00, 05:00) and anything in it moves to 05:00', () => {
    const at = ist(2026, 8, 14, 14, 0);
    assert.equal(deferPastQuietHours(at), at,
      'deferring a 2pm retry would delay every rung in the working day for no reason');
    const preWindow = ist(2026, 8, 14, 22, 59);
    assert.equal(deferPastQuietHours(preWindow), preWindow, '22:59 is still the sending day and goes on time');
    assert.equal(deferPastQuietHours(ist(2026, 8, 14, 23, 30)), ist(2026, 8, 15, 5, 0),
      '23:30 moves to 05:00 the NEXT morning — landing back on the 14th would be in the past');
    assert.equal(deferPastQuietHours(ist(2026, 8, 14, 23, 0)), ist(2026, 8, 15, 5, 0),
      '23:00:00 exactly is inside the quiet window');
    assert.equal(deferPastQuietHours(ist(2026, 8, 15, 2, 0)), ist(2026, 8, 15, 5, 0),
      '02:00 IST is already the 15th, and pushing it to the 16th would cost the contact a whole day');
    assert.equal(deferPastQuietHours(ist(2026, 8, 15, 4, 59)), ist(2026, 8, 15, 5, 0), '04:59 waits one minute');
    const five = ist(2026, 8, 15, 5, 0);
    assert.equal(deferPastQuietHours(five), five, '05:00:00 exactly sends — the window is [23:00, 05:00)');
    const halfFive = ist(2026, 8, 15, 5, 30);
    assert.equal(deferPastQuietHours(halfFive), halfFive, 'and there is no grace hour after it any more');
  });

  test('quiet hours are IST whatever timezone the server runs in', () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      assert.equal(deferPastQuietHours(ist(2026, 8, 14, 23, 30)), ist(2026, 8, 15, 5, 0),
        'the deployment host may not run in IST, and the dealers always do');
    } finally { process.env.TZ = saved; }
  });

  test('a non-wrapping window would still be handled correctly', () => {
    // Nothing configures this today. It is asserted because the wrap-aware
    // branch is the kind of code a later reader "simplifies" to a plain range
    // check, and this is the case that would then break silently.
    const noon = ist(2026, 8, 14, 12, 0);
    assert.equal(deferPastQuietHours(noon, { start: 11, end: 14, resumeAt: 14 }),
      ist(2026, 8, 14, 14, 0), 'a window inside one day defers forward within that day');
  });

  test('IST_OFFSET_MS is the whole zone, with no daylight saving to track', () => {
    assert.equal(IST_OFFSET_MS, 5.5 * 3600000,
      'India has one offset year-round, which is why this is a constant and not a lookup');
  });
}

// ── The retry ladder ──────────────────────────────────────────────────────────
// A failure that was about the MOMENT goes back on the queue with a deadline
// instead of being dropped. Everything below asserts that the deadline lives in
// SQL and that a row waiting on one is counted as pending, never as finished.
console.log('\nrun_recipients — retrying a moment-based failure');
{
  const M = require('./server');
  const { buildRun, nextPending, recordRecipientSent, recordRecipientSkipped,
          recordRecipientRetry, nextRetryForRun, progressForRun, billableForRun,
          skippedForRun, lastRunSummary, campaignActive, campaignBlocker,
          scheduleRetry, RETRY_BACKOFF_MS, IST_OFFSET_MS } = M;

  let runSeq = 0;
  const newRun = () => Number(db.prepare('INSERT INTO campaign_runs (started_at, label) VALUES (?, ?)')
    .run(Date.now(), `r${++runSeq}`).lastInsertRowid);
  let pseq = 0;
  const people = n => Array.from({ length: n }, (_, i) => ({
    name: `R${i}`, dialStr: `9198900${String(++pseq).padStart(5, '0')}` }));
  const rowFor = (run, phone) => db
    .prepare('SELECT attempts, retry_after, skipped_reason FROM run_recipients WHERE run_id = ? AND phone = ?')
    .get(run, phone);

  const HOUR_MS = 3600000;

  test('a contact on the ladder is invisible until its deadline, then pending again', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    const due = Date.now() + HOUR_MS;
    recordRecipientRetry(run, p[0].dialStr, 131049, due);

    assert.equal(nextPending(run).phone, p[1].dialStr,
      'the run carries on with everyone else rather than stalling on one contact');
    recordRecipientSent(run, p[1].dialStr, 'wamid.r1');
    assert.equal(nextPending(run), null, 'nothing is sendable while the backoff is running');
    assert.equal(nextPending(run, due).phone, p[0].dialStr,
      'and the same query hands them back the moment the deadline passes');
  });

  test('a waiting contact counts as pending, never as skipped or finished', () => {
    const run = newRun();
    const p = people(3);
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'wamid.r2');
    recordRecipientRetry(run, p[1].dialStr, -1, Date.now() + HOUR_MS);

    const prog = progressForRun(run);
    assert.equal(prog.retrying, 1);
    assert.equal(prog.skipped, 0, 'nobody has been given up on');
    assert.equal(prog.pending, 2,
      'folding a waiting contact into skipped would report the run finished with people still queued');
  });

  test('a waiting contact is still billable — that message is still going out', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    recordRecipientRetry(run, p[0].dialStr, 131049, Date.now() + HOUR_MS);
    assert.equal(billableForRun(run), 2,
      'the estimate must not drop just because one send was deferred');
  });

  test('the earliest deadline is what the loop sleeps to', () => {
    const run = newRun();
    const p = people(3);
    buildRun(run, p);
    const soon = Date.now() + HOUR_MS;
    recordRecipientRetry(run, p[0].dialStr, 131049, soon + 2 * HOUR_MS);
    recordRecipientRetry(run, p[1].dialStr, 131049, soon);

    const next = nextRetryForRun(run);
    assert.equal(next.at, soon, 'min(), so the loop wakes for whoever is due first');
    assert.equal(next.count, 2);
    recordRecipientSent(run, p[2].dialStr, 'wamid.r3');
    assert.equal(progressForRun(run).pending, 2, 'and the run stays open for both of them');
  });

  test('a send that succeeds after waiting is a sent row, not a retrying one', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    recordRecipientRetry(run, p[0].dialStr, -1, Date.now() - 1);
    recordRecipientSent(run, p[0].dialStr, 'wamid.r4');

    const prog = progressForRun(run);
    assert.deepEqual([prog.sent, prog.retrying, prog.pending], [1, 0, 0],
      'leaving skipped_reason set would count one person in two buckets at once');
    assert.deepEqual(skippedForRun(run), [], 'and they do not appear in the skip report');
  });

  test('the ladder is five waits, then the failure is reported rather than retried', () => {
    const run = newRun();
    const p = people(1);
    const saved = S.currentRunId;
    S.currentRunId = run;
    try {
      buildRun(run, p);
      const contact = { name: p[0].name, dialStr: p[0].dialStr };
      const fail    = { errorCode: 131000, error: 'meta fault', hint: null };

      for (let i = 0; i < RETRY_BACKOFF_MS.length; i++) {
        const row = nextPending(run, Date.now() + 99 * HOUR_MS);
        assert.equal(row.attempts, i, 'attempts is read off the row, never off a counter in the loop');
        assert.equal(scheduleRetry(contact, row, fail, '[t]'), true);
        const after = rowFor(run, p[0].dialStr);
        assert.equal(after.attempts, i + 1);
        assert.ok(after.retry_after - Date.now() > RETRY_BACKOFF_MS[i] - 5000,
          `wait ${i + 1} is about ${RETRY_BACKOFF_MS[i] / HOUR_MS}h`);
      }

      const exhausted = nextPending(run, Date.now() + 99 * HOUR_MS);
      assert.equal(scheduleRetry(contact, exhausted, fail, '[t]'), false,
        'six attempts is the whole ladder — a seventh would discover nothing new, and a run ' +
        'that never stops retrying is a run that never closes');
    } finally { S.currentRunId = saved; }
  });

  test('the default ladder is five even rungs of three hours', () => {
    assert.equal(RETRY_BACKOFF_MS.length, 5,
      'transient faults get six attempts — enough to outlast a bad afternoon, short enough to close the run');
    assert.ok(RETRY_BACKOFF_MS.every(ms => ms === 3 * HOUR_MS),
      'even spacing is what makes the ladder explainable to an operator — 131049 walks its own day-scale ladder');
  });

  test('131049 walks a day-scale ladder; unlisted codes keep the default one', () => {
    const M2 = require('./server');
    const day = M2.backoffFor(131049);
    assert.ok(day.length >= 3, 'the per-user cap deserves several attempts — it does lift');
    assert.ok(day.every(ms => ms >= 24 * HOUR_MS),
      'Meta says wait AT LEAST 24h, and that resends inside 24h can extend the block by another 24h — ' +
      'the old 3-hour rungs were hammering the very cap they retried');
    assert.deepEqual(M2.backoffFor(131000), M2.RETRY_BACKOFF_MS, 'unlisted codes use the default ladder');
    const spam = M2.backoffFor(131048);
    assert.ok(spam.every((ms, i, a) => i === 0 || ms >= a[i - 1]),
      'the spam throttle backs off harder each time, never faster — hammering it feeds the signal that raised it');
  });

  // Both entrances ask this one helper, so they cannot disagree about which rung
  // a contact is on. The rung is counted per CODE; the ceiling over all of them
  // is the total, and the total is what the report shows.
  test('ladderPosition — the rung is per code, the ceiling is the total', () => {
    const { ladderPosition, MAX_RETRIES_TOTAL } = M;
    const fresh = ladderPosition({ attempts: 0, ladder_code: null, ladder_attempts: 0 }, 131049);
    assert.deepEqual([fresh.made, fresh.exhausted], [0, false], 'a contact never retried is on the first rung');
    assert.deepEqual(fresh.ladder, M.backoffFor(131049), 'and the rungs are that code\'s own');

    const afterBlips = ladderPosition({ attempts: 3, ladder_code: -1, ladder_attempts: 3 }, 131049);
    assert.deepEqual([afterBlips.made, afterBlips.exhausted], [0, false],
      'three network blips are rungs of the -1 ladder, not of 131049\'s');
    const midway = ladderPosition({ attempts: 5, ladder_code: 131049, ladder_attempts: 2 }, 131049);
    assert.deepEqual([midway.made, midway.exhausted], [2, false], 'the same code climbs its own ladder');
    const spent = ladderPosition({ attempts: 6, ladder_code: 131049, ladder_attempts: 3 }, 131049);
    assert.equal(spent.exhausted, true, 'three day-rungs is the whole 131049 ladder');
    const ceiling = ladderPosition({ attempts: MAX_RETRIES_TOTAL, ladder_code: 131049, ladder_attempts: 1 }, -1);
    assert.equal(ceiling.exhausted, true,
      'past the total ceiling nothing retries, whatever ladder the next code starts — or two codes taking turns never end');
    assert.equal(ladderPosition({ attempts: 1, ladder_code: '131049', ladder_attempts: 1 }, 131049).made, 1,
      'a code read back as text is the same code');
  });

  test('haltsCampaign — campaign-wide faults only, never one row\'s problem', () => {
    const M2 = require('./server');
    for (const code of [190, 131042, 132001, 132015, 133010, 131063]) {
      assert.equal(M2.haltsCampaign(code), true, `${code} fails every contact identically — pause, do not burn the list`);
      assert.equal(M2.skipDisposition(code), 'fix', `${code} still reads as "fix something first" in the report`);
    }
    for (const code of [131049, 131026, -1, 131009, 132005, 999999]) {
      assert.equal(M2.haltsCampaign(code), false, `${code} is one row's problem and must not stop the other nine hundred`);
    }
  });

  // 131048 is a throttle on the NUMBER — every send fails while it is in force —
  // which is a different kind of fact from 131049's per-person cap. One set names
  // such codes, beside haltsCampaign, and the query that parks the loop is built
  // from it, so the two cannot disagree about which codes they are.
  test('isSenderLevel — the spam throttle is about the number, the marketing cap is about one person', () => {
    assert.equal(M.isSenderLevel(131048), true, 'every send fails while it is in force — walking on only feeds it');
    for (const code of [131049, 131026, -1, 130429, 131042, 999999]) {
      assert.equal(M.isSenderLevel(code), false, `${code} does not fail every send, so it must not park the whole list`);
    }
    assert.equal(M.skipDisposition(131048), 'retry', 'the contact who met it is still retried, never written off');
    assert.match(M.explainError(131048), /pauses itself/,
      'the hint says what the app now does — "let the campaign retry on its own" described the walk this replaces');
  });

  test('the throttle deadline is read off the queue: only a live 131048 rung parks the loop', () => {
    const run = newRun();
    const p = people(4);
    buildRun(run, p);
    assert.equal(M.senderThrottleUntil(run), null, 'a queue nobody has been refused on parks nothing');
    recordRecipientRetry(run, p[0].dialStr, 131048, Date.now() - 1);
    assert.equal(M.senderThrottleUntil(run), null,
      'an expired rung is not a throttle — the next contact is the probe that finds out whether it lifted');
    recordRecipientRetry(run, p[1].dialStr, 131049, Date.now() + 24 * HOUR_MS);
    assert.equal(M.senderThrottleUntil(run), null,
      '131049 is one person\'s cap; the rest of the list is sendable and must not wait on it');
    const early = Date.now() + 4 * HOUR_MS, late = Date.now() + 12 * HOUR_MS;
    recordRecipientRetry(run, p[2].dialStr, 131048, early);
    recordRecipientRetry(run, p[3].dialStr, 131048, late);
    assert.equal(M.senderThrottleUntil(run), late,
      'the LATEST live rung — probing before it would be the walk this exists to stop');
    recordRecipientSent(run, p[3].dialStr, 'wamid.throttle.sent');
    assert.equal(M.senderThrottleUntil(run), early,
      'a rung whose retry already went out is no longer evidence of a throttle');
    assert.equal(M.senderThrottleUntil(null), null, 'no run, no park — and never a throw');
  });

  test('the throttle check is a seek on the ladder index — it is asked before every send', () => {
    const d = openDb(':memory:');
    const plan = d.prepare('EXPLAIN QUERY PLAN ' + M.SENDER_THROTTLE_SQL).all(1, 0).map(r => r.detail).join(' | ');
    assert.match(plan, /idx_run_recipients_retry/,
      'once per message sent, so it must seek the run\'s live rungs rather than read the run');
    assert.doesNotMatch(plan, /SCAN run_recipients/, 'a scan here grows with the list, once per send');
  });

  test('with WA_QUIET_HOURS=0 the stored deadline is exactly the backoff — the opt-out reaches the ladder too', () => {
    // The suite runs with quiet hours off, and that flag used to apply only to
    // the loop's clock gate: scheduleRetry still deferred every night-time
    // deadline to morning, so a deployment that explicitly opted out of quiet
    // hours parked all night anyway. The deferral arithmetic itself is tested
    // against deferPastQuietHours directly, above.
    const run = newRun();
    const p = people(1);
    const saved = S.currentRunId;
    S.currentRunId = run;
    try {
      buildRun(run, p);
      const before = Date.now();
      scheduleRetry({ name: p[0].name, dialStr: p[0].dialStr }, { attempts: 0 },
        { errorCode: 131000, error: 'meta fault' }, '[t]');
      const at = rowFor(run, p[0].dialStr).retry_after;
      assert.ok(Math.abs(at - (before + 3 * 3600000)) < 60000,
        'under WA_QUIET_HOURS=0 the deadline must be the bare three-hour rung, whatever the wall clock says');
    } finally { S.currentRunId = saved; }
  });

  test('a code that is not retryable never goes on the ladder at all', () => {
    const run = newRun();
    const p = people(1);
    const saved = S.currentRunId;
    S.currentRunId = run;
    try {
      buildRun(run, p);
      const row = nextPending(run);
      assert.equal(scheduleRetry({ name: p[0].name, dialStr: p[0].dialStr }, row,
        { errorCode: 131026, error: 'undeliverable' }, '[t]'), false,
        'retrying a number Meta calls undeliverable burns a send slot on every run, forever');
      assert.equal(rowFor(run, p[0].dialStr).attempts, 0);
    } finally { S.currentRunId = saved; }
  });

  // The second half of the ask: one campaign at a time. stageRun REPLACES the
  // queue, so an upload over a live run orphans everyone it had not reached.
  test('an unfinished campaign blocks starting or staging another', () => {
    const savedPhase = S.phase, savedRun = S.currentRunId;
    try {
      const run = newRun();
      buildRun(run, people(4));
      S.currentRunId = run;

      for (const phase of ['running', 'waiting', 'paused']) {
        S.phase = phase;
        assert.equal(campaignActive(), true, `${phase} is an active campaign`);
        assert.match(campaignBlocker(), /before starting another/,
          'and the operator is told what is in the way, not just refused');
      }
      S.phase = 'waiting';
      assert.match(campaignBlocker(), /in progress — retrying/,
        'the ladder now runs for up to a day, and an operator who reads "waiting" assumes the ' +
        'campaign is stuck and presses Stop — abandoning exactly the contacts it exists to recover');

      S.phase = 'idle';
      assert.equal(campaignActive(), false);
      assert.equal(campaignBlocker(), null, 'a stopped run is replaceable — that is the escape hatch');
    } finally { S.phase = savedPhase; S.currentRunId = savedRun; }
  });

  // The duplicate-send hazard the retry ladder made worse. /stop sets the phase
  // to idle at once, but the loop is still inside an await for up to a second
  // after that. If the guard trusted the phase alone, a Start in that window
  // would put a SECOND loop on the same queue.
  test('a campaign that is still stopping blocks a new one, even though the phase says idle', () => {
    const { flags } = M;
    const savedPhase = S.phase, savedRun = S.currentRunId, savedRunning = flags.running;
    try {
      S.currentRunId = null;            // exactly what /api/reset leaves behind
      S.phase = 'idle';                 // what /stop and /reset set immediately
      flags.running = true;             // the loop has not returned yet

      assert.equal(campaignActive(), true,
        'a live loop is an active campaign whatever the phase claims');
      assert.match(campaignBlocker(), /still stopping/,
        'and the refusal says so rather than reporting the zeroes a cleared run would give');

      flags.running = false;            // the loop returned and cleared it itself
      assert.equal(campaignBlocker(), null, 'once the loop is gone, the queue is replaceable');
    } finally { S.phase = savedPhase; S.currentRunId = savedRun; flags.running = savedRunning; }
  });

  // The daily-cap wait is up to a full day, and `flags.running` stays true for
  // every second of it. A bare `await sleep(wait)` here meant a Stop set a flag
  // nothing read until tomorrow — so campaignBlocker() refused every Start and
  // every CSV upload overnight with "still stopping, try again in a second".
  // This drives the real loop into that branch and asserts Stop is answered.
  testAsync('a Stop is answered while the loop is parked on the daily cap', async () => {
    const { flags, startLoop, stageRun } = M;
    const saved = { phase: S.phase, run: S.currentRunId, cap: S.config.dailyCap,
                    count: S.dailyCount, date: S.dailyDate, warmup: W.enabled };
    // The loop calls saveCampaignNow() on its way out, and FILES.campaign is the
    // repo's own campaign.json. Snapshot it so `npm test` leaves it as it found it.
    const fsc = require('node:fs');
    const cfile = require('./src/config').FILES.campaign;
    const hadFile = fsc.existsSync(cfile);
    const fileWas = hadFile ? fsc.readFileSync(cfile, 'utf8') : null;
    try {
      W.enabled = false;                  // effectiveCap() is then S.config.dailyCap
      S.config.dailyCap = 1;
      S.dailyDate  = todayKey();          // so checkDaily() does not reset the count
      S.dailyCount = 5;                   // already over the cap
      stageRun(people(1), 'cap-stop-test');
      S.phase = 'running';
      flags.stopFlag = false; flags.pauseFlag = false;
      startLoop();

      // Long enough for the loop to reach the cap branch and park.
      await new Promise(r => setTimeout(r, 100));
      assert.equal(S.phase, 'paused', 'the loop should be parked on the daily cap');
      assert.equal(flags.running, true, 'and still holding the run');

      flags.stopFlag = true;
      const deadline = Date.now() + 3000;
      while (flags.running && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));

      assert.equal(flags.running, false,
        'the loop must notice a Stop within seconds, not at the next IST midnight — '
        + 'while it is true, campaignBlocker() refuses every Start and CSV upload');
    } finally {
      flags.stopFlag = false;
      Object.assign(S, { phase: saved.phase, currentRunId: saved.run,
                         dailyCount: saved.count, dailyDate: saved.date });
      S.config.dailyCap = saved.cap;
      W.enabled = saved.warmup;
      if (hadFile) fsc.writeFileSync(cfile, fileWas);
      else if (fsc.existsSync(cfile)) fsc.unlinkSync(cfile);
    }
  });

  // ── The warm-up ceiling, as the loop meets it ───────────────────────────────
  // capCount and slotFreesAt are pinned in "today's send count"; these drive the
  // real loop into the cap branch, because the sentence it parks with and the
  // moment it wakes are the loop's own — a loop still comparing today's count
  // would pass every one of those unit tests.
  //
  // atTheRung puts the ladder on a fresh day at the smallest rung above what this
  // shared database has already sent inside the last 24 hours, then fills the
  // window to exactly that rung: every seat `fillerAge` old except the last,
  // which is sent at `lastAt` — so the test decides when the next slot frees.
  // fillerAge defaults to an hour, which is what every call site used before it
  // became a parameter. The rows are removed afterwards; later tests count this
  // window too.
  const ROLL_DAY = 86400000;
  const atTheRung = (lastAt, fillerAge = 3600000) => {
    const already = M.sentSince(Date.now() - ROLL_DAY);
    const k = M.WARMUP_PLAN.findIndex(r => r > already);
    W.enabled = true; S.quality = 'GREEN'; S.config.dailyCap = 0;
    W.days = Array.from({ length: k }, (_, i) => `2001-01-${String(i + 1).padStart(2, '0')}`);
    const ins = db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status) VALUES (?, ?, 'out', 'template', 'x', ?, 'accepted')");
    const wamids = [];
    for (let i = 0; i < M.WARMUP_PLAN[k] - already; i++) {
      const wamid = `rung-seat.${Date.now()}.${i}`;
      ins.run(wamid, `9190001${String(i).padStart(5, '0')}`, i === 0 ? lastAt : Date.now() - fillerAge);
      wamids.push(wamid);
    }
    return { rung: M.WARMUP_PLAN[k], day: k + 1,
             remove: () => wamids.forEach(w => db.prepare('DELETE FROM messages WHERE wamid = ?').run(w)) };
  };
  // The server's own formatter: every time it names carries a date now (D4), so
  // a test that rebuilt the old bare clock would pin the bug, not the sentence.
  const istClock = ms => M.istDateTime(ms);

  testAsync('at the warm-up ceiling the loop parks, and says when a seat leaves the last 24 hours', async () => {
    let sends = 0;
    await withLoop(async () => graphOk(`wamid.rung.${++sends}`), async h => {
      const seats = atTheRung(Date.now() - 3600000);
      try {
        assert.equal(M.capWindow(), '24h', 'precondition: the rung is the cap in force');
        h.stage([{ dialStr: '919000034101', name: 'Asha' }], 'rung-park');
        h.start();
        await h.until(() => S.phase === 'paused');
        const slot = M.slotFreesAt();
        // When IST midnight comes first the new day's rung may have room sooner,
        // and the sentence says so rather than promising the later time.
        const sooner = M.nextIstMidnight() < slot ? ' — sooner if the new day\'s rung is higher' : '';
        assert.equal(S.pauseReason,
          `Warm-up ceiling: ${seats.rung} people in the last 24 hours (day ${seats.day}). Next send at ${istClock(slot)}${sooner}.`,
          'the sentence names the ceiling, the window it counts, and when the earliest counted contact leaves it — '
          + 'not IST midnight, which is when a calendar day would have freed the slots');
        assert.equal(sends, 0, 'nobody is messaged while Meta\'s window is full');
      } finally { seats.remove(); }
    });
  });

  // A rolling window frees yesterday's contacts as far apart as they were sent —
  // seconds, at campaign pace. The loop parks once per freed slot, and announcing
  // each of those is the slowdown CLAUDE.md records for the retry ladder: 340
  // announcements for 549 sends, each a log line, a phase flap and a broadcast.
  testAsync('a slot that frees within the minute is waited for silently, then used', async () => {
    let sends = 0, sentAt = null;
    await withLoop(async () => { sentAt = Date.now(); return graphOk(`wamid.rungq.${++sends}`); }, async h => {
      // The seat's OWN free time (capCount()'s raw 24h boundary, sentSince's
      // `at >= now - DAY_MS`) is 24h after its `at`, with no grace — the extra
      // second only lives in slotFreesAt()'s answer, as the wake deadline. A
      // margin of 50ms between "seat placed" and that raw boundary used to be
      // the whole safety net against the real delay before the loop's first
      // capCount() check — plain JS and in-memory SQLite normally, but under
      // real CPU/disk contention (seen right after `npm ci`) that gap can run
      // into the hundreds of ms. Once it beat 50ms the seat had already left
      // the window by the loop's first look, the cap never appeared full, the
      // send went out immediately, and `sentAt >= frees` failed — about 1 run
      // in 17 under load. 700ms is generous against that delay while the total
      // wait (about 1.7s) is still comfortably "within the minute".
      const seats = atTheRung(Date.now() - ROLL_DAY + 700);
      const savedLogs = S.logs;
      S.logs = [];
      try {
        const frees = M.slotFreesAt();
        assert.ok(frees - Date.now() < 2000, 'precondition: the next slot frees within the minute');
        h.stage([{ dialStr: '919000034111', name: 'Rahul' }], 'rung-quiet');
        const phases = new Set();
        h.start();
        // Sampled only while the wait lasts: once the send goes out the run is
        // over and the phase moves on to 'done', as it should. The outer
        // budget is generous relative to the ~1.7s nominal wait for the same
        // reason the margin above is — headroom against real timer jitter
        // under load, not a wait anything here expects to spend in full.
        await h.until(() => { if (sends === 0) phases.add(S.phase); return sends > 0; }, 8000);
        assert.equal(sends, 1, 'once a contact has left the window, the slot is used');
        assert.ok(sentAt >= frees, 'and not before — the ceiling held until then');
        assert.deepEqual([...phases], ['running'], 'a wait this short is slept silently — no pause flashed on screen');
        assert.equal(S.logs.filter(l => /Warm-up ceiling/.test(l.msg)).length, 0, 'and nothing announced in the log');
      } finally { seats.remove(); S.logs = savedLogs; }
    });
  });

  // The rung itself moves at IST midnight — a new sending day climbs one, and
  // graduation lifts it after the top rung — but a rolling park slept until a
  // seat freed, up to 24 hours: a window filled at 20:00 slept to 20:00 the next
  // day while the new rung had room from midnight. The park wakes at whichever
  // comes first, and the wake re-derives the cap. The new day is emulated
  // through W.days, which is what rawStep reads (todayKey() reads new Date(),
  // which a Date.now stub does not move); the clock is moved by an offset so it
  // keeps running, and the row the send writes, dated on that clock, is removed.
  testAsync('a rolling park wakes at IST midnight when that comes first, and the new rung sends', async () => {
    const realNow = Date.now;
    let sends = 0;
    await withLoop(async url => {
      if (String(url).includes('quality_rating')) return qualityIs('GREEN')(url);
      return graphOk(`wamid.rungday.${++sends}`);
    }, async h => {
      // Every seat sent at real `now`, not an hour ago: the earliest a fresh
      // seat can free is a full 24h + 1s away, which nextIstMidnight() (at
      // most a day plus its own two-minute slack away) is all but guaranteed
      // to beat. Seats an hour old used to make the seat free in 23 hours —
      // between roughly 00:00 and 01:02 IST that is EARLIER than midnight, so
      // the test silently exercised the seat wake below instead of the
      // midnight wake it exists to prove. The precondition assertion right
      // after is the net for the sliver of time (the ~two minutes right after
      // midnight) this still cannot rule out by construction alone.
      const seats = atTheRung(realNow(), 0);
      try {
        assert.ok(M.nextIstMidnight() < M.slotFreesAt(),
          'precondition: midnight must be the earlier of the two, or this test is not exercising the midnight wake it is named for');
        h.stage([{ dialStr: '919000038001', name: 'Rahul' }], 'rung-midnight');
        h.start();
        await h.until(() => S.phase === 'paused');
        const slot = M.slotFreesAt(), midnight = M.nextIstMidnight();
        assert.ok(S.pauseReason.includes(`Next send at ${istClock(slot)}`), 'the sentence still names when a seat frees');
        assert.equal(sends, 0);

        W.days.push('2001-02-01');                         // the day turned: one more sending day behind the number
        const cap = M.effectiveCap();
        assert.ok(cap === null || cap > seats.rung, 'precondition: the new day\'s rung has room');
        const jump = Math.min(slot, midnight) + 1000 - realNow();
        Date.now = () => realNow() + jump;                 // just past min(slot, midnight)
        await h.until(() => sends === 1, 4000);
        assert.equal(sends, 1, 'woken at the earlier of the two, the loop re-derives the cap and sends on the new rung');
      } finally {
        Date.now = realNow;
        seats.remove();
        db.prepare("DELETE FROM messages WHERE wamid LIKE 'wamid.rungday.%'").run();
      }
    });
  });

  // ── Quality is re-read when a cap park ends ──────────────────────────────────
  // The rung climbs only while quality holds, and the rating the loop had was
  // read at /start — or whenever someone last opened Settings. A campaign parked
  // overnight on the cap woke into a new day and climbed on a rating that could
  // have turned RED hours earlier. The status webhook is the primary source; this
  // is the loop asking for itself before it re-derives the cap.
  const qualityIs = rating => async url => (String(url).includes('quality_rating')
    ? { ok: true, json: async () => ({ quality_rating: rating, messaging_limit_tier: 'TIER_1K' }) }
    : graphOk('wamid.quality.unused'));

  testAsync('refreshQuality takes the rating Meta reports now', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'GREEN';
    global.fetch = qualityIs('RED');
    try {
      await M.refreshQuality();
      assert.equal(S.quality, 'RED', 'a RED rating holds the rung back, so it has to reach the ladder before the next send');
    } finally { global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  testAsync('a re-read that fails keeps the last rating, and says so', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'YELLOW';
    try {
      const failures = [
        async () => { throw new Error('ECONNRESET'); },
        async () => ({ ok: false, json: async () => ({ error: { message: 'Invalid OAuth access token' } }) }),
      ];
      for (const failing of failures) {
        global.fetch = failing;
        const before = S.logs[S.logs.length - 1];
        await M.refreshQuality();                     // must not throw: the loop awaits it
        assert.equal(S.quality, 'YELLOW', 'no answer is not a GREEN answer — the rating the ladder last saw stands');
        const said = S.logs[S.logs.length - 1];
        assert.notEqual(said, before, 'the failure is logged');
        assert.match(said.msg, /quality rating/, 'and the line says what could not be checked');
      }
    } finally { global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  // graph.js reports a missing rating as 'UNKNOWN' for the screen, and every
  // writer took whatever came back — so an answer without a rating LIFTED a
  // YELLOW or RED hold on the rung, climbing it on no evidence at all. Only
  // GREEN, YELLOW and RED are adopted, through one helper every door uses.
  test('adoptQuality takes only a real rating', () => {
    const saved = S.quality;
    try {
      S.quality = 'RED';
      for (const junk of ['UNKNOWN', null, undefined, '', 'green', 'NA']) {
        assert.equal(M.adoptQuality(junk), false);
        assert.equal(S.quality, 'RED', `${junk} is not a rating — the hold on the rung stands`);
      }
      assert.equal(M.adoptQuality('YELLOW'), true, 'a real rating is adopted, and says it changed');
      assert.equal(M.adoptQuality('YELLOW'), false, 'the same rating again is no change');
      assert.equal(S.quality, 'YELLOW');
    } finally { S.quality = saved; }
  });

  const unrated = async () => ({ ok: true, json: async () => ({ messaging_limit_tier: 'TIER_1K' }) });

  testAsync('a re-read with no rating in it keeps a RED hold', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'RED';
    global.fetch = unrated;
    try {
      await M.refreshQuality();
      assert.equal(S.quality, 'RED', 'an answer without a rating must not lift the hold on the rung');
      assert.match(S.logs[S.logs.length - 1].msg, /quality rating/, 'and the log says the rating could not be read');
    } finally { global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  testAsync('the account screen keeps a RED hold when Meta\'s answer has no rating', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'RED';
    global.fetch = unrated;
    try {
      const info = await callRoute('get', '/account-info', {}, './src/routes/settings');
      assert.equal(info.qualityRating, 'UNKNOWN', 'the screen is still told what Meta said');
      assert.equal(S.quality, 'RED', 'but the ladder keeps the last real rating');
    } finally { global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  // The loop awaits the re-read while flags.running is true, and campaignBlocker()
  // refuses every Start and upload until the loop exits — so a Stop pressed while
  // Meta is slow to answer must still be answered within a second, not after the
  // 30-second Graph timeout. The answer that arrives afterwards is not used.
  testAsync('a Stop during a slow quality re-read is answered within a second', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'GREEN';
    global.fetch = () => new Promise(r => setTimeout(() => r({ ok: true,
      json: async () => ({ quality_rating: 'RED' }) }), 2000));      // not unref'd: the suite must wait for it
    try {
      const t0 = Date.now();
      const refreshing = M.refreshQuality();
      setTimeout(() => { M.flags.stopFlag = true; }, 50);
      await refreshing;
      assert.ok(Date.now() - t0 < 1000, `answered in ${Date.now() - t0} ms — a Stop must not wait out Meta`);
      assert.equal(S.quality, 'GREEN', 'an answer nobody waited for is not adopted');
    } finally { M.flags.stopFlag = false; global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  // A Pause is not a Stop: it is resumable, and the whole point of asking Meta
  // again at a cap-park wake is to have the freshest rating ready for when
  // Resume derives the next day's rung. Giving up on a Pause exactly like a
  // Stop dropped a late RED on the floor — S.quality stayed at whatever it was
  // before the Pause, and Resume could then climb a rung on a stale GREEN.
  testAsync('a Pause during a slow quality re-read still adopts the late answer', async () => {
    const saved = { fetch: global.fetch, quality: S.quality };
    S.quality = 'GREEN';
    global.fetch = () => new Promise(r => setTimeout(() => r({ ok: true,
      json: async () => ({ quality_rating: 'RED' }) }), 200));
    try {
      const refreshing = M.refreshQuality();
      setTimeout(() => { M.flags.pauseFlag = true; }, 50);
      await refreshing;
      assert.equal(S.quality, 'RED',
        'only Stop may abandon the re-read — a Pause must still let the answer land so Resume sees it');
    } finally { M.flags.pauseFlag = false; global.fetch = saved.fetch; S.quality = saved.quality; }
  });

  // The wake itself, through the real loop: parked on your own cap until IST
  // midnight, the clock is moved past the deadline, and the loop asks Meta for
  // the rating as it wakes. One seat is dated two days ahead so the count stays
  // at the cap on the moved clock too — the loop parks again rather than
  // sending anything dated tomorrow into this shared database.
  testAsync('the loop re-reads quality when a cap park ends', async () => {
    const realNow = Date.now;
    let sends = 0;
    await withLoop(async url => {
      if (String(url).endsWith('/messages')) sends++;
      return qualityIs('RED')(url);
    }, async h => {
      const seat = `quality-seat.${realNow()}`;
      db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status) VALUES (?, '919000036001', 'out', 'template', 'x', ?, 'accepted')")
        .run(seat, realNow() + 2 * ROLL_DAY);
      try {
        S.quality = 'GREEN';
        S.config.dailyCap = 1;                        // your own cap: the IST-day window, parked until midnight
        h.stage([{ dialStr: '919000036002', name: 'Marco' }], 'quality-wake');
        h.start();
        await h.until(() => S.phase === 'paused');
        assert.match(S.pauseReason || '', /^Daily cap reached \(1\/day\)\. Resumes at .+\.$/, 'parked on the day cap');
        assert.equal(S.quality, 'GREEN', 'nothing asked yet — the park has not ended');

        const jump = M.nextIstMidnight(realNow()) - realNow() + 1000;
        Date.now = () => realNow() + jump;            // past the deadline the loop is sleeping to
        await h.until(() => S.quality === 'RED', 4000);
        assert.equal(S.quality, 'RED', 'the rating Meta reports at the wake is the one the next rung is decided on');
        assert.equal(sends, 0, 'and nothing was sent on the moved clock');
      } finally {
        Date.now = realNow;
        db.prepare('DELETE FROM messages WHERE wamid = ?').run(seat);
      }
    });
  });

  test('the last campaign is still readable after a reset drops the current run', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'wamid.r5');
    recordRecipientSkipped(run, p[1].dialStr, 'failed', 131047);

    const saved = S.currentRunId;
    S.currentRunId = null;                       // exactly what /api/reset does
    try {
      const last = lastRunSummary();
      assert.equal(last.id, run, 'read from campaign_runs, not from the state a reset just cleared');
      assert.equal(last.progress.sent, 1);
      assert.equal(last.progress.skipped, 1);
      assert.equal(last.unfinished, false, 'every row is resolved, so it really did finish');
    } finally { S.currentRunId = saved; }
  });

  test('a run with contacts still on the ladder reports itself unfinished', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    recordRecipientSent(run, p[0].dialStr, 'wamid.r6');
    recordRecipientRetry(run, p[1].dialStr, 131049, Date.now() + HOUR_MS);

    const last = lastRunSummary();
    assert.equal(last.id, run);
    assert.equal(last.unfinished, true,
      'unfinished is derived from the queue, so it survives the process forgetting the run');
    assert.equal(last.nextRetry.count, 1);
  });
}

// ── The failure that arrives after the accept ─────────────────────────────────
// Meta answers the send with HTTP 200 and a wamid, then refuses to deliver it
// minutes or hours later over the status webhook. The send-time ladder never
// sees these, so the run closed "5 of 5 sent, 1 failed" with the failure never
// retried — and 131049, the cap the ladder was lengthened to five rungs FOR,
// almost always arrives this way.
console.log('\ndelivery failures that arrive over the webhook');
{
  const M = require('./server');
  const { buildRun, recordRecipientSent, progressForRun, handleDeliveryFailure,
          applyStatus, countsForRun, recipientsForRun, RETRY_BACKOFF_MS, backoffFor } = M;
  const C = M.contacts;

  let runSeq = 0;
  // Made CURRENT, exactly as services/messages.js:startRun does. The ladder only
  // reopens the run the app is actually pointed at — a webhook must not requeue
  // a contact onto a run a later CSV upload has already superseded, because
  // nothing will ever walk that queue again. Leaving currentRunId unset here
  // made every run in this block look superseded.
  const newRun = () => {
    const id = Number(db.prepare('INSERT INTO campaign_runs (started_at, label) VALUES (?, ?)')
      .run(Date.now(), `w${++runSeq}`).lastInsertRowid);
    S.currentRunId = id;
    return id;
  };
  let pseq = 0;
  const people = n => Array.from({ length: n }, (_, i) => ({
    name: `W${i}`, dialStr: `9198700${String(++pseq).padStart(5, '0')}` }));
  const rowFor = (run, phone) => db
    .prepare('SELECT wamid, attempts, retry_after, skipped_reason, error_code FROM run_recipients WHERE run_id = ? AND phone = ?')
    .get(run, phone);

  // One accepted send: the queue row stamped with a wamid, and the outbound row
  // that stamp points at. Exactly the state a finished run is in.
  const accepted = (run, contact, wamid) => {
    recordRecipientSent(run, contact.dialStr, wamid);
    db.prepare("INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES (?,?, 'out','template','hi',1000,'accepted',?)")
      .run(wamid, contact.dialStr, run);
  };
  // What ingest does with one status envelope.
  const webhook = (wamid, code) => {
    const failure = applyStatus({ id: wamid, status: 'failed', errors: [{ code, title: 't' }] });
    return failure ? handleDeliveryFailure(failure) : 'ignored';
  };

  test('a retryable failure after the accept puts the contact back on the queue', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    accepted(run, p[0], 'w.ok');
    accepted(run, p[1], 'w.capped');
    assert.equal(progressForRun(run).pending, 0, 'the run had closed — this is the bug');

    assert.equal(webhook('w.capped', 131049), 'retrying');

    const prog = progressForRun(run);
    assert.deepEqual([prog.sent, prog.retrying, prog.pending], [1, 1, 1],
      'a run is not finished while somebody Meta refused is still owed a message');
    const row = rowFor(run, p[1].dialStr);
    assert.equal(row.wamid, null, 'the accept stamp is what made the queue call them done');
    assert.equal(row.attempts, 1);
    assert.ok(row.retry_after > Date.now() + backoffFor(131049)[0] - 5000,
      'due about a day out — Meta asks for 24 hours before a 131049 resend');
  });

  test('the progress counter does not walk backwards when the ladder requeues', () => {
    const run = newRun();
    const p = people(3);
    buildRun(run, p);
    accepted(run, p[0], 'w.mono1');
    accepted(run, p[1], 'w.mono2');
    const before = progressForRun(run);
    assert.equal(before.attempted, 2, 'two people have been messaged');

    assert.equal(webhook('w.mono2', 131049), 'retrying');

    const after = progressForRun(run);
    // The whole point. `sent + skipped` is what the screens used to count, and it
    // really does drop here — the queue has un-resolved that attempt on purpose,
    // so nextPending can see the row again. What the operator is watching is how
    // far through their list the run has got, and that has not gone anywhere: we
    // messaged that person, Meta refused after the fact, and another go is owed.
    assert.equal(after.sent + after.skipped, 1, 'the queue really did un-resolve that send');
    assert.equal(after.attempted, before.attempted,
      'but the number on screen must never count down while the run goes forwards');
    assert.equal(after.retrying, 1, 'and what is still owed to them is said beside it');
    assert.ok(after.attempted <= after.total, 'a contact on their second go is not a second contact');
  });

  test('the same failure delivered twice does not cost a second rung', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    accepted(run, p[0], 'w.twice');

    assert.equal(webhook('w.twice', 131049), 'retrying');
    const after = rowFor(run, p[0].dialStr);
    // Meta redelivers, and the Diagnostics replay button re-runs stored
    // envelopes. Either one handing the contact another rung would walk the
    // ladder to exhaustion without a single extra attempt being made.
    assert.equal(webhook('w.twice', 131049), 'ignored', 'the status was already failed');
    assert.deepEqual(rowFor(run, p[0].dialStr), after);
  });

  test('a failure for an attempt the contact has already moved past changes nothing', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    accepted(run, p[0], 'w.old');
    accepted(run, p[0], 'w.new');          // the retry went out; the row carries w.new now

    assert.equal(webhook('w.old', 131049), 'stale',
      'un-sending the newer attempt would queue a third send to someone already messaged twice');
    assert.equal(rowFor(run, p[0].dialStr).wamid, 'w.new');
  });

  test('a number Meta could not deliver to is switched off, never retried', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    C.upsertFromCsv(p, {});
    accepted(run, p[0], 'w.gone');

    assert.equal(webhook('w.gone', 131026), 'permanent');
    assert.equal(C.isDisabled(p[0].dialStr), true,
      'no ladder changes the answer for a wrong number, and each rung costs a send slot');
    assert.equal(rowFor(run, p[0].dialStr).wamid, 'w.gone', 'and the queue row is left resolved');
    assert.equal(progressForRun(run).pending, 0);
  });

  // Meta mostly reports 131050 this way — accepted, then refused — and it is the
  // same fact as at send time: the person turned marketing off. Switched off as
  // an opt-out by the same one decision, never requeued.
  test('a 131050 by webhook switches the contact off as an opt-out, never retried', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    C.upsertFromCsv(p, {});
    accepted(run, p[0], 'w.optout');

    assert.equal(webhook('w.optout', 131050), 'permanent');
    assert.equal(C.getRow(p[0].dialStr).disabled_reason, 'opt_out',
      'filed with the people who asked us to stop, not with the numbers that cannot receive messages');
    assert.equal(rowFor(run, p[0].dialStr).wamid, 'w.optout', 'no ladder changes their mind — the row stays resolved');
    const f = M.funnelForRun(run);
    assert.equal(f.optedOut, 1, 'counted as an opt-out');
    assert.equal(f.unreachable, 0, 'and not as "could not be reached"');
  });

  test('a code nobody has ruled on is reported, not retried', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    accepted(run, p[0], 'w.odd');
    assert.equal(webhook('w.odd', 999999), 'unclassified');
    assert.equal(progressForRun(run).pending, 0, 'guessing on the operator\'s behalf is the thing skipDisposition refuses to do');
  });

  test('the ladder ends when its code\'s rungs are spent, and the run is allowed to close', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    const rungs = backoffFor(131049).length;
    for (let i = 0; i < rungs; i++) {
      accepted(run, p[0], `w.rung${i}`);
      assert.equal(webhook(`w.rung${i}`, 131049), 'retrying');
      assert.equal(rowFor(run, p[0].dialStr).attempts, i + 1);
    }
    accepted(run, p[0], `w.rung${rungs}`);
    assert.equal(webhook(`w.rung${rungs}`, 131049), 'exhausted',
      'the cap belongs to the recipient, not to the attempt, so no ladder length zeroes it — '
      + 'the run must be allowed to close');
    assert.equal(progressForRun(run).pending, 0, 'and the campaign is finally allowed to be finished');
    assert.equal(countsForRun(run).failed, 1, 'reported as a failure, which is what it is');
  });

  // ── One ladder per code, and a ceiling over all of them ─────────────────────
  // The ladder a contact is on is the ladder of the code that failed them, and
  // its position used to be read off `attempts` — the TOTAL. A contact who had
  // burned three network blips (-1) was already "three rungs up" when their
  // first 131049 arrived, so 131049's three day-spaced rungs were spent before
  // one of them happened. The review's fix — count per code with a CASE on
  // error_code — is wrong on this app: markSent nulls error_code on every
  // accept, and the webhook failure arrives AFTER the accept, so that CASE
  // restarts at 1 on every rung and the ladder never ends. Unbounded paid sends.
  test('a contact with transient retries still gets every 131049 day-rung, and attempts stays the total', () => {
    const run = newRun();
    const p = people(1);
    const phone = p[0].dialStr;
    buildRun(run, p);
    const savedPhase = S.phase;
    S.phase = 'idle';                 // a 'done' phase left behind would make each requeue restart the loop
    try {
      for (let i = 0; i < 3; i++) M.recordRecipientRetry(run, phone, -1, Date.now() - 1);
      for (let rung = 1; rung <= backoffFor(131049).length; rung++) {
        accepted(run, p[0], `w.day${rung}`);
        assert.equal(webhook(`w.day${rung}`, 131049), 'retrying',
          `131049 rung ${rung} must happen — errors.js promises the operator up to three day-spaced retries, and three network blips earlier do not change that`);
      }
      accepted(run, p[0], 'w.day.last');
      assert.equal(webhook('w.day.last', 131049), 'exhausted', 'and then the 131049 ladder ends, after its own three');
      assert.equal(M.recipientFor(run, phone).attempts, 6,
        'attempts stays the TOTAL — "tried N×" and the report CSV render it, and resetting it would understate how often someone was messaged');
    } finally { S.phase = savedPhase; }
  });

  test('repeated webhook 131049s exhaust after three rungs — a count keyed on error_code never would', () => {
    const run = newRun();
    const p = people(1);
    const phone = p[0].dialStr;
    buildRun(run, p);
    // The review's proposal, evaluated against the row each webhook actually meets.
    const naive = db.prepare('SELECT CASE WHEN error_code IS ? THEN attempts + 1 ELSE 1 END AS n '
      + 'FROM run_recipients WHERE run_id = ? AND phone = ?');
    const rungs = backoffFor(131049).length;
    for (let i = 0; i < rungs; i++) {
      accepted(run, p[0], `w.naive${i}`);
      assert.equal(rowFor(run, phone).error_code, null,
        'every accept clears error_code — the webhook failure always arrives after it');
      assert.equal(naive.get(131049, run, phone).n, 1,
        `so a per-code count keyed on error_code restarts at 1 on rung ${i + 1}, and would on every rung after — a ladder that never ends is unbounded paid sends`);
      assert.equal(webhook(`w.naive${i}`, 131049), 'retrying');
      const row = M.recipientFor(run, phone);
      assert.deepEqual([row.ladder_code, row.ladder_attempts], [131049, i + 1],
        'the per-code count lives in ladder_code/ladder_attempts, which no success clears');
    }
    accepted(run, p[0], `w.naive${rungs}`);
    assert.equal(webhook(`w.naive${rungs}`, 131049), 'exhausted',
      'the regression the naive fix would have caused: the fourth refusal must end the ladder');
  });

  test('two codes taking turns stop at the total ceiling, not never', () => {
    const run = newRun();
    const p = people(1);
    const phone = p[0].dialStr;
    const contact = { name: p[0].name, dialStr: phone };
    buildRun(run, p);
    const savedPhase = S.phase;
    S.phase = 'idle';
    try {
      // A network blip at send time, then an accepted retry Meta refuses over the
      // webhook, then a blip again… Each code's own ladder restarts whenever the
      // other one interrupts it, so only the total can end this.
      let ended = null;
      for (let step = 1; step <= 50 && !ended; step++) {
        const row = M.nextPending(run, Date.now() + 99 * 3600000);   // the loop, once the rung is due
        if (!M.scheduleRetry(contact, row, { errorCode: -1, error: 'blip' }, '[t]', run)) { ended = 'send'; break; }
        accepted(run, p[0], `w.alt${step}`);
        const r = webhook(`w.alt${step}`, 131049);
        if (r !== 'retrying') ended = r;
      }
      assert.ok(ended, 'alternating two retryable codes must end — nothing else stops it');
      assert.equal(M.MAX_RETRIES_TOTAL, 11, 'every ladder back to back: the default five, 131049\'s three and 131048\'s three');
      assert.equal(M.recipientFor(run, phone).attempts, M.MAX_RETRIES_TOTAL,
        'every retry either ladder grants counts against one ceiling, and the run then closes');
    } finally { S.phase = savedPhase; }
  });

  // A campaign finishes, the operator uploads a new CSV — which opens a new run
  // and makes it current — and then a late failure webhook arrives for the OLD
  // run. Requeuing there un-stamps a wamid nothing will ever re-send: the loop
  // only ever walks S.currentRunId. The old run's report flipped from
  // "completed" to "incomplete", the contact moved out of delivered/sent into
  // "retrying", and the breakdown card then promised an attempt that had no loop
  // to make it.
  test('a failure for a run a later upload superseded is not requeued', () => {
    const old = newRun();
    const p = people(1);
    buildRun(old, p);
    accepted(old, p[0], 'w.superseded');
    const before = { ...progressForRun(old) };

    newRun();                                   // the CSV upload: a new current run

    assert.equal(webhook('w.superseded', 131049), 'stale',
      'nothing walks a run that is no longer current, so putting somebody back on it strands them');
    assert.deepEqual(progressForRun(old), before,
      'the finished run must be left exactly as it was');
    assert.equal(rowFor(old, p[0].dialStr).wamid, 'w.superseded',
      'the accept stamp stays — un-stamping it is what made the run look unfinished forever');
    assert.equal(countsForRun(old).failed, 1,
      'the failure is still recorded on the message row, because the send really did fail');
  });

  test('the per-contact list stops calling a refused send "sent"', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    accepted(run, p[0], 'w.shown');
    applyStatus({ id: 'w.shown', status: 'failed', errors: [{ code: 132001, title: 'bad template' }] });
    assert.equal(recipientsForRun(run)[0].status, 'failed',
      'a wamid means Meta ACCEPTED it — the list said "sent" about people Meta then refused');
  });

  // The complaint this whole path exists to answer: the campaign said
  // "Finished" while a contact Meta had refused was owed five more attempts.
  // This drives the real loop and asserts it reopens and parks on the ladder.
  testAsync('a failure that lands after the run finished reopens it', async () => {
    const { flags, startLoop } = M;
    const saved = { phase: S.phase, run: S.currentRunId, reason: S.pauseReason };
    const fsc = require('node:fs');
    const cfile = require('./src/config').FILES.campaign;
    const hadFile = fsc.existsSync(cfile);
    const fileWas = hadFile ? fsc.readFileSync(cfile, 'utf8') : null;
    const run = newRun();
    const p = people(1);
    try {
      buildRun(run, p);
      accepted(run, p[0], 'w.reopen');
      S.currentRunId = run;
      S.phase = 'done';                  // the loop ran out of work and said so
      flags.stopFlag = false; flags.pauseFlag = false;

      assert.equal(webhook('w.reopen', 131049), 'retrying');
      await new Promise(r => setTimeout(r, 100));

      assert.equal(flags.running, true, 'the loop is walking the queue again');
      assert.equal(S.phase, 'waiting',
        'parked on the ladder — and every label the operator sees for that phase says '
        + '"In progress", because a campaign that says Finished with people still owed a '
        + 'message is the bug');

      flags.stopFlag = true;
      const deadline = Date.now() + 3000;
      while (flags.running && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      assert.equal(flags.running, false);
    } finally {
      flags.stopFlag = false;
      Object.assign(S, { phase: saved.phase, currentRunId: saved.run, pauseReason: saved.reason });
      if (hadFile) fsc.writeFileSync(cfile, fileWas);
      else if (fsc.existsSync(cfile)) fsc.unlinkSync(cfile);
    }
  });

  // Stop is final (the 2026-10 design): the late failure is recorded on the
  // message row, and the queue is not touched — "the row still waits, for
  // whenever it is started" is how 72 people sat as "retrying" for a month.
  testAsync('a webhook cannot restart a campaign the operator stopped', async () => {
    const savedPhase = S.phase, savedRun = S.currentRunId, savedRunning = M.flags.running;
    const savedFlags = { stop: M.flags.stopFlag, pause: M.flags.pauseFlag };
    const run = newRun();
    const p = people(1);
    try {
      buildRun(run, p);
      accepted(run, p[0], 'w.stopped');
      S.currentRunId = run;
      S.phase = 'waiting';                 // live — the last send is out, a failure may still come back
      await callRoute('post', '/stop');
      M.flags.stopFlag = false;            // no loop here to consume it
      assert.equal(webhook('w.stopped', 131049), 'stopped');
      assert.equal(M.flags.running, false,
        'only a run that ran out of work by itself ends in "done" — restarting a stopped one '
        + 'would send to people the operator deliberately stopped sending to');
      assert.equal(progressForRun(run).retrying, 0, 'and nobody is put back on a ladder nothing will walk');
      assert.ok(M.runStopped(run), 'a Stop of a live campaign is recorded even when nobody was left to close out');
    } finally {
      S.phase = savedPhase; S.currentRunId = savedRun; M.flags.running = savedRunning;
      M.flags.stopFlag = savedFlags.stop; M.flags.pauseFlag = savedFlags.pause;
    }
  });

  // ── A fault that fails every send, arriving after the accept ────────────────
  // Billing holds, paused templates and account restrictions mostly do not come
  // back in the send response: Meta accepts, then refuses over the status
  // webhook. The loop's halt only ever saw the send-time half, so a campaign
  // walked on into a billing hold and every accepted send was refused minutes
  // later — the whole list spent on one fact. The webhook entrance parks the
  // campaign the same way. The park writes campaign.json and the loop's flags,
  // both shared with every other test, so both are put back.
  const withLiveCampaign = (phase, fn) => {
    const fsc = require('node:fs');
    const cfile = require('./src/config').FILES.campaign;
    const fileWas = fsc.existsSync(cfile) ? fsc.readFileSync(cfile) : null;
    const saved = { phase: S.phase, run: S.currentRunId, reason: S.pauseReason, pause: M.flags.pauseFlag };
    S.phase = phase; S.pauseReason = null; M.flags.pauseFlag = false;
    try { fn(); } finally {
      Object.assign(S, { phase: saved.phase, currentRunId: saved.run, pauseReason: saved.reason });
      M.flags.pauseFlag = saved.pause;
      if (fileWas) fsc.writeFileSync(cfile, fileWas); else fsc.rmSync(cfile, { force: true });
    }
  };

  test('an account-level failure that arrives by webhook pauses the live campaign', () => withLiveCampaign('running', () => {
    const run = newRun();
    const p = people(2);
    buildRun(run, p);
    accepted(run, p[0], 'w.halt');

    assert.equal(webhook('w.halt', 131042), 'halted');
    assert.equal(M.flags.pauseFlag, true,
      'the flag is what stops the loop at its next iteration, and what makes Resume the operator\'s to press once it is fixed');
    assert.equal(S.phase, 'paused');
    assert.match(S.pauseReason, /^Campaign paused — Billing not set up for this business — .+ \[131042\]$/,
      'the same sentence the send-time halt gives: the fault, the fix, and the code');
    assert.equal(rowFor(run, p[0].dialStr).wamid, 'w.halt',
      'nothing is skipped or requeued — the refused send is already recorded as failed on its own row');
    assert.equal(progressForRun(run).pending, 1, 'and the contact nobody has reached yet is still owed their message');
  }));

  test('the webhook park is for the live campaign only', () => {
    withLiveCampaign('running', () => {
      const old = newRun();
      const p = people(1);
      buildRun(old, p);
      accepted(old, p[0], 'w.halt.old');
      newRun();                                   // a later upload made another run current
      assert.notEqual(webhook('w.halt.old', 131042), 'halted');
      assert.equal(M.flags.pauseFlag, false,
        'a failure from a run nothing walks any more must not stop the one that is being walked');
      assert.equal(S.phase, 'running');
    });
    for (const phase of ['idle', 'done']) {
      withLiveCampaign(phase, () => {
        const run = newRun();
        const p = people(1);
        buildRun(run, p);
        accepted(run, p[0], `w.halt.${phase}`);
        assert.equal(webhook(`w.halt.${phase}`, 131042), 'fix', 'reported like any fault a human has to correct');
        assert.equal(M.flags.pauseFlag, false,
          `a campaign that is ${phase} has no loop to stop, and a flag left set would greet the next Start as a pause`);
        assert.equal(S.phase, phase);
      });
    }
  });

  test('a second halt on a parked campaign is logged, never re-parked', () => withLiveCampaign('waiting', () => {
    const run = newRun();
    const p = people(1);
    buildRun(run, p);
    accepted(run, p[0], 'w.halt.twice');
    const failure = applyStatus({ id: 'w.halt.twice', status: 'failed', errors: [{ code: 132015, title: 'Template paused' }] });
    assert.equal(handleDeliveryFailure(failure), 'halted', 'a paused template fails every send, whichever phase the loop is in');
    const reason = S.pauseReason, lastLog = S.logs[S.logs.length - 1];
    assert.equal(handleDeliveryFailure(failure), 'halted');
    assert.equal(S.pauseReason, reason, 'the park is not re-announced or repainted');
    const said = S.logs.slice(S.logs.indexOf(lastLog) + 1);
    assert.equal(said.length, 1, 'one line — a refusal absorbed in silence is one the operator never hears about');
    assert.match(said[0].msg, /\[132015\].*already paused/, 'naming the code, and that nothing was re-parked');
    assert.equal(webhook('w.halt.twice', 132015), 'ignored',
      'and Meta\'s own redelivery never reaches it: the status was already failed');
  }));
}

// ── Progress cannot exceed the list ───────────────────────────────────────────
// The dashboard read "74 of 57 processed, 130%". It was adding numbers that
// come from two different tables: `accepted` counts message ROWS, `skipped`
// counts queue CONTACTS, and a failure appears in both. currentIdx is the only
// honest answer because it asks one table one question.
console.log('\nstate — processed never exceeds the list');
{
  const { buildRun, recordRecipientSent, recordRecipientSkipped, applyStatus } = require('./server');

  test('a webhook failure is not counted twice against the total', () => {
    const run = startRun('progress-webhook-fail');
    const people = Array.from({ length: 3 }, (_, i) => ({ name: `P${i}`, dialStr: `9198700${i}0001` }));
    buildRun(run, people);

    // All three accepted by the API, so all three have a wamid and a row.
    people.forEach((p, i) => {
      recordOutbound({ wamid: `pw-${i}`, waId: p.dialStr, name: p.name, body: 'x', runId: run });
      recordRecipientSent(run, p.dialStr, `pw-${i}`);
    });
    // Meta then refuses two of them. 131049, the per-user marketing cap, is the
    // code this actually happens with — and unlike 131026 it lands in `failed`
    // rather than in `unreachable`, which is what makes the old double count
    // below reproducible.
    applyStatus({ id: 'pw-0', status: 'failed', errors: [{ code: 131049, title: 'Not delivered' }] });
    applyStatus({ id: 'pw-1', status: 'failed', errors: [{ code: 131049, title: 'Not delivered' }] });

    const s = buildState();
    assert.equal(s.total, 3);
    assert.ok(s.currentIdx <= s.total,
      `processed (${s.currentIdx}) exceeded the list (${s.total}) — a contact was counted more than once`);
    assert.equal(s.currentIdx, 3, 'three contacts were resolved, however their statuses later moved');
    // The old formula, kept here as the thing that must never come back:
    // `accepted` counts message ROWS, `failed` and `skipped` count queue
    // CONTACTS, and a refused send is inside both.
    const oldWay = s.accepted + s.failed + s.skipped;
    assert.ok(oldWay > s.total,
      'accepted + failed + skipped is the double count this test exists to prevent regressing to');
    // The buckets, by contrast, are one table asked one question and they add up.
    const f = s.funnel;
    assert.equal(f.delivered + f.sent + f.pending + f.retrying + f.failed + f.unreachable + f.optedOut,
      f.total, 'the breakdown must account for every contact exactly once');
  });

  test('an API refusal is not counted twice either', () => {
    const run = startRun('progress-api-fail');
    const people = Array.from({ length: 4 }, (_, i) => ({ name: `Q${i}`, dialStr: `9198700${i}0002` }));
    buildRun(run, people);

    recordOutbound({ wamid: 'qa-0', waId: people[0].dialStr, name: 'Q0', body: 'x', runId: run });
    recordRecipientSent(run, people[0].dialStr, 'qa-0');
    // The Graph API refused these outright: no wamid, no message row, but the
    // queue records them so the skip report can say who was missed.
    recordRecipientSkipped(run, people[1].dialStr, 'failed', 131049);
    recordRecipientSkipped(run, people[2].dialStr, 'skipped', 131026);

    const s = buildState();
    assert.equal(s.total, 4);
    assert.equal(s.currentIdx, 3, 'one sent plus two resolved failures — the fourth is still pending');
    assert.ok(s.currentIdx <= s.total, 'and it can never run past the list');
  });

  test('processed equals the total exactly when a run finishes', () => {
    const run = startRun('progress-complete');
    const people = Array.from({ length: 2 }, (_, i) => ({ name: `R${i}`, dialStr: `9198700${i}0003` }));
    buildRun(run, people);
    recordOutbound({ wamid: 'rc-0', waId: people[0].dialStr, name: 'R0', body: 'x', runId: run });
    recordRecipientSent(run, people[0].dialStr, 'rc-0');
    recordRecipientSkipped(run, people[1].dialStr, 'skipped', 131026);

    const s = buildState();
    assert.equal(s.currentIdx, s.total, 'a finished run must read 100%, not 99% and not 130%');
  });
}

// ── Storage management ────────────────────────────────────────────────────────
// Two stores with two different owners, and the asymmetry between them is the
// whole feature: our uploads can be deleted and renamed, a customer's KEPT file
// cannot be deleted here at all. The UI promised a retention window, and a
// promise an operator can cancel early on a whim is not a retention window.
console.log('\nstorage — overview, listing, rename, bulk removal');
{
  const fsx = require('fs');
  const up = (name = 'lib.pdf') => saveUpload({
    buffer: Buffer.from(`%PDF-1.7 storage ${Math.random()}`),
    originalname: name, mimetype: 'application/pdf' });

  // A local seeder rather than the one in the retention block: that one is
  // defined further down the file and these tests run before it. Only the row
  // matters here — listStored reads the table, and no bytes are ever fetched.
  let sn = 0;
  const seedKept = (bytesLen = 1234) => {
    const id = `mid.storage.${++sn}.${Date.now()}`;
    recordInbound({
      id, from: '910000000007', timestamp: String(Math.floor(Date.now() / 1000)), type: 'image',
      image: { id, mime_type: 'image/jpeg', file_size: bytesLen },
    }, 'Storage Tester');
    db.prepare('UPDATE media SET path = ?, downloaded_at = ?, provisional = 0, file_size = ? WHERE media_id = ?')
      .run(`kept-${id}.jpg`, Date.now(), bytesLen, id);
    return id;
  };

  test('the overview reports the whole volume, not just what this app wrote', () => {
    // The suite runs on WA_DB_PATH=':memory:', so the real FILES.db weighs
    // nothing here. Point it at a scratch file with bytes in it for this one
    // assertion — in production the database is always on this disk, and that
    // is exactly what the assertion exists to say.
    const { FILES } = require('./src/config');
    const realDb = FILES.db;
    const fakeDb = require('path').join(process.env.WA_UPLOAD_DIR, 'overview-test.db');
    fsx.mkdirSync(process.env.WA_UPLOAD_DIR, { recursive: true });
    fsx.writeFileSync(fakeDb, 'not empty');
    FILES.db = fakeDb;
    try {
      const o = overview();
      assert.ok(o.volume.total === null || o.volume.total > 0,
        'an operator reading "uploads: 44 MB" cannot tell if that is a problem without the disk size');
      assert.ok(o.volume.free === null || o.volume.free >= 0);
      assert.equal(typeof o.ours, 'number', 'the app total is what the breakdown has to add up to');
      assert.ok(o.breakdown.database.bytes > 0, 'the database is always on this disk');
    } finally {
      FILES.db = realDb;
      fsx.rmSync(fakeDb, { force: true });
    }
  });

  test('the breakdown marks which categories can actually be freed', () => {
    const b = overview().breakdown;
    assert.equal(b.uploads.deletable, true,  'our own uploads are ours to remove');
    assert.equal(b.previews.deletable, true, 'a previewed file was never committed to');
    assert.equal(b.kept.deletable, false,
      'a saved customer file goes at the end of its retention window, not when someone wants space');
    assert.equal(b.database.deletable, false, 'and the message history is never a storage lever');
  });

  test('an unreferenced upload is listed as deletable, a referenced one is not', () => {
    const free = up('free-to-go.pdf');
    const used = up('in-use.pdf');
    db.prepare('INSERT INTO campaign_runs (started_at, label, header_asset) VALUES (?,?,?)')
      .run(Date.now(), 'storage-ref', used.asset.id);

    const rows = listStored().uploads;
    const f = rows.find(r => r.id === String(free.asset.id));
    const u = rows.find(r => r.id === String(used.asset.id));
    assert.equal(f.deletable, true);
    assert.equal(u.deletable, false, 'deleting it would leave a campaign unable to say what it sent');
    assert.match(u.why, /campaign/,
      'a disabled checkbox has to say why, or the operator just clicks it again');
  });

  test('a kept customer file is listed but never deletable, and says when it goes', () => {
    const id = seedKept();
    const row = listStored().inbound.find(r => r.id === id);
    assert.ok(row, 'a file taking up disk has to appear on the page that manages disk');
    assert.equal(row.kept, true);
    assert.equal(row.deletable, false,
      'this is the invariant the whole store rests on — retention is not cancellable per file');
    assert.equal(row.renameable, false, "the name is part of what the customer sent");
    assert.ok(row.expiresAt > Date.now(), 'and the operator can plan around the date it frees up');
  });

  test('bulk removal refuses a kept customer file while removing what it can', () => {
    const ok = up('bulk-ok.pdf');
    const keptId = seedKept();

    const r = removeMany([
      { store: 'upload',  id: ok.asset.id },
      { store: 'inbound', id: keptId },
    ]);
    assert.equal(r.ok, true, 'a batch reports per-item outcomes rather than failing whole');
    assert.equal(r.removed, 1, 'the upload goes');
    assert.equal(r.failed, 1, 'the kept customer file does not');
    assert.equal(getAsset(ok.asset.id), undefined);
    assert.ok(db.prepare('SELECT path FROM media WHERE media_id = ?').get(keptId).path,
      'selecting a file in bulk must never be a way past a refusal a single delete would give');
  });

  test('bulk removal rejects an unknown store rather than guessing', () => {
    const r = removeMany([{ store: 'nonsense', id: '1' }]);
    assert.equal(r.results[0].ok, false);
    assert.match(r.results[0].error, /Unknown store/);
  });

  test('an empty or oversized selection is refused', () => {
    assert.equal(removeMany([]).ok, false, 'a no-op delete should say so, not report success');
    assert.equal(removeMany(null).ok, false);
    const huge = Array.from({ length: 501 }, () => ({ store: 'upload', id: '1' }));
    assert.equal(removeMany(huge).ok, false, 'an unbounded batch is a mistake waiting to happen');
  });

  test('renaming changes the display name and nothing about the bytes', () => {
    const a = up('ugly-name-2026.pdf');
    const before = db.prepare('SELECT sha256, path, file_size FROM media_assets WHERE id = ?').get(a.asset.id);

    const r = renameAsset(a.asset.id, 'Karnataka price list Aug 2026.pdf');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.asset.filename, 'Karnataka price list Aug 2026.pdf');

    const after = db.prepare('SELECT sha256, path, file_size FROM media_assets WHERE id = ?').get(a.asset.id);
    assert.deepEqual(after, before,
      'sha256 and path must not move — dedupe depends on them, and so does every campaign ' +
      'that already reported sending this asset');
    assert.ok(fsx.existsSync(assetPath(r.asset)), 'and the bytes are still where they were');
  });

  test('a rename with a path separator or control character is refused', () => {
    const a = up('rename-guard.pdf');
    for (const bad of ['../../etc/passwd', 'a/b.pdf', 'back\\slash.pdf', 'null byte.pdf']) {
      const r = renameAsset(a.asset.id, bad);
      assert.equal(r.ok, false, `"${bad}" must be refused — this string is sent to Meta as a filename`);
    }
    const empty = renameAsset(a.asset.id, '   ');
    assert.equal(empty.ok, false, 'and a blank name leaves the recipient looking at nothing');
  });

  // The library name is sent to Meta as the document's filename, so it is what
  // every recipient's phone saves.
  test('a rename that leaves out the extension keeps the old one', () => {
    const a = up('rate-card.pdf');
    const r = renameAsset(a.asset.id, 'Rate card 24.10.2026');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.asset.filename, 'Rate card 24.10.2026.pdf',
      'dropped in a rename, the extension is missing on every customer\'s copy, and nothing opens it');
    const dotted = renameAsset(a.asset.id, 'Rate card.');
    assert.equal(dotted.asset.filename, 'Rate card.pdf', 'and a trailing dot is not an extension');
  });

  // An upload of a blocked type is refused (saveUpload), and this name goes to
  // every recipient as the document's filename — so a rename must not be the
  // way round that: a text file renamed "offer.bat" runs on a dealer's PC.
  test('a rename to a type that can run code is refused, trailing dot or not', () => {
    const a = up('offer.pdf');
    for (const bad of ['offer.bat', 'offer.exe.', 'offer.js ']) {
      const r = renameAsset(a.asset.id, bad);
      assert.equal(r.ok, false, `"${bad}" would reach every recipient as a file that runs code`);
    }
    assert.equal(getAsset(a.asset.id).filename, 'offer.pdf', 'and the name is left as it was');
  });

  test('an ordinary name with spaces and dashes still renames', () => {
    const a = up('plain.pdf');
    const r = renameAsset(a.asset.id, 'Price list - August 2026 (final).pdf');
    assert.equal(r.ok, true,
      'the guard is about separators and control characters, not about punctuation people use');
  });

  test('renaming something that is not there is a sentence, not a crash', () => {
    const r = renameAsset(999999, 'whatever.pdf');
    assert.equal(r.ok, false);
    assert.match(r.error, /not in the library/);
  });

  // The storage endpoints list every customer who ever sent a file and what it
  // was called. That is exactly the kind of thing that must not be readable
  // without a session, and "/media/storage" must not be parsed as an asset id.
  testAsync('the storage endpoints sit below the password gate and outrank /media/:id', async () => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const cookie = { cookie: `wa_session=${createSession()}` };

      assert.equal((await fetch(`${base}/api/media/storage`)).status, 401,
        'this lists customer names and filenames — it is not public');

      const ok = await fetch(`${base}/api/media/storage`, { headers: cookie });
      assert.equal(ok.status, 200,
        'a 404 here would mean /media/:id swallowed "storage" as an asset id');
      const body = await ok.json();
      assert.ok(Array.isArray(body.uploads) && Array.isArray(body.inbound));
      assert.ok(body.volume && 'total' in body.volume, 'the overview travels with the listing');

      const bulk = await fetch(`${base}/api/media/storage/remove`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...cookie },
        body: JSON.stringify({ items: [] }),
      });
      assert.equal(bulk.status, 400, 'an empty selection is a refusal, not a silent success');
    } finally { s.close(); CFG.appPassword = savedPw; }
  });

  // parseInt is not a validator, and both of these coerced their way towards
  // MORE sending: an unparseable delay became NaN, and sleep(NaN) fires
  // immediately — so a typo removed the pause between sends entirely — while an
  // unparseable cap became 0, which is the operator's own "no cap". A number
  // that does not parse is a mistake, and guessing a value that spends money is
  // the wrong way to answer one.
  testAsync('the config route refuses a setting it cannot parse rather than guessing', async () => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const before = { delaySec: S.config.delaySec, dailyCap: S.config.dailyCap };
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const cookie = { cookie: `wa_session=${createSession()}` };
      const post = body => fetch(`${base}/api/config`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...cookie },
        body: JSON.stringify(body),
      }).then(r => r.json());

      const badCap = await post({ dailyCap: 'abc' });
      assert.equal(badCap.ok, false, 'NaN || 0 is 0, and 0 means "no cap of mine" — a typo must not uncap the account');
      assert.equal(S.config.dailyCap, before.dailyCap, 'and nothing is changed by a refusal');

      const badDelay = await post({ delaySec: 'abc' });
      assert.equal(badDelay.ok, false, 'Math.max(1, NaN) is NaN, and sleep(NaN) sends with no pause at all');
      assert.equal(S.config.delaySec, before.delaySec);

      assert.equal((await post({ delaySec: 0 })).ok, false, 'no delay is not a delay');
      assert.equal((await post({ dailyCap: -5 })).ok, false, 'a negative cap is not a cap');

      assert.equal((await post({ dailyCap: 0 })).ok, true, '0 is still the deliberate "no cap of mine"');
      assert.equal(S.config.dailyCap, 0);
      assert.equal((await post({ dailyCap: 500, delaySec: 3 })).ok, true);
      assert.deepEqual([S.config.dailyCap, S.config.delaySec], [500, 3]);
    } finally {
      s.close(); CFG.appPassword = savedPw;
      Object.assign(S.config, before);
    }
  });
}

// ── Campaign history ──────────────────────────────────────────────────────────
// Read-only, and every field derived. The point of these assertions is that
// campaign_runs gains no ended_at and no status column: both are properties of
// the queue, and a stored copy is a number that can disagree with the rows.
console.log('\nhistory — listRuns and runDetail');
{
  const M = require('./server');
  const { listRuns, runDetail, buildRun, recordRecipientSent, recordRecipientSkipped,
          recordRecipientRetry } = M;

  let hseq = 0;
  const person = name => ({ name, dialStr: `9198800${String(++hseq).padStart(5, '0')}` });
  const newRun = (label, body) => Number(db.prepare(
    'INSERT INTO campaign_runs (started_at, label, template_body, template_lang) VALUES (?,?,?,?)')
    .run(Date.now(), label, body ?? null, 'en').lastInsertRowid);

  // Every test here reads a run that is NOT the current one, which is what the
  // History page always does. Pinning currentRunId to null keeps 'in-progress'
  // out of the answer unless a test asks for it.
  const detached = fn => {
    const savedRun = S.currentRunId, savedPhase = S.phase;
    S.currentRunId = null; S.phase = 'idle';
    try { return fn(); } finally { S.currentRunId = savedRun; S.phase = savedPhase; }
  };

  test('a run staged and never started is hidden from history', () => {
    const empty = newRun('staged_never_started');
    const real  = newRun('karnataka_price_list');
    buildRun(real, [person('Asha')]);
    detached(() => {
      const runs = listRuns();
      assert.equal(runs[0].id, real, 'newest first — the campaign just run is the one being looked for');
      assert.ok(!runs.some(r => r.id === empty),
        'a run with no recipients is noise; showing it makes the list untrustworthy');
    });
  });

  test('ended-at is the last attempt on the queue, not a stored column', () => {
    const run = newRun('ended_at');
    const p = person('Rahul');
    buildRun(run, [p]);
    recordRecipientSent(run, p.dialStr, 'w-hist-1');
    const row = db.prepare('SELECT attempted_at FROM run_recipients WHERE run_id = ?').get(run);
    detached(() => {
      assert.equal(runDetail(run).endedAt, row.attempted_at,
        'a stored ended_at needs writing on finish, on Stop, on ladder exhaustion and after a ' +
        'crash — four places to forget, and a forgotten one shows a campaign that never ended');
    });
    const cols = db.prepare('PRAGMA table_info(campaign_runs)').all().map(c => c.name);
    assert.ok(!cols.includes('ended_at') && !cols.includes('status'),
      'neither may ever become a column — that is the whole decision');
  });

  test('a run with everyone resolved reads completed', () => {
    const run = newRun('all_done');
    const a = person('Asha'), b = person('Marco');
    buildRun(run, [a, b]);
    recordRecipientSent(run, a.dialStr, 'w-hist-2');
    recordRecipientSkipped(run, b.dialStr, 'skipped', 131026);
    detached(() => assert.equal(runDetail(run).status, 'completed',
      'sent and skipped are both resolved — nothing is owed'));
  });

  test('a run with pending rows that is not current reads incomplete', () => {
    const run = newRun('stopped_halfway');
    const a = person('Sarah'), b = person('Priya');
    buildRun(run, [a, b]);
    recordRecipientSent(run, a.dialStr, 'w-hist-3');
    detached(() => {
      const d = runDetail(run);
      assert.equal(d.status, 'incomplete',
        'reporting a stopped campaign as complete hides the people it never reached');
      assert.equal(d.progress.pending, 1, 'and the count says how many');
    });
  });

  test('the current run being walked reads in-progress, retry ladder included', () => {
    const run = newRun('live_one');
    const p = person('Asha');
    buildRun(run, [p]);
    recordRecipientRetry(run, p.dialStr, 131049, Date.now() + 3 * 3600000);
    const savedRun = S.currentRunId, savedPhase = S.phase;
    S.currentRunId = run; S.phase = 'waiting';
    try {
      assert.equal(runDetail(run).status, 'in-progress',
        'a campaign still working its retry ladder is not finished, and history must not say it is');
    } finally { S.currentRunId = savedRun; S.phase = savedPhase; }
  });

  test('the body shown is the one that run sent, not the template as it reads now', () => {
    const run = newRun('body_snapshot', 'Old price list for {{1}}');
    buildRun(run, [person('Rahul')]);
    const savedBody = S.config.templateBody;
    S.config.templateBody = 'A completely different message';
    try {
      detached(() => assert.equal(runDetail(run).body, 'Old price list for {{1}}',
        'editing a template must never rewrite what last month\'s campaign said'));
    } finally { S.config.templateBody = savedBody; }
  });

  test('an unknown id is null rather than the current run', () => {
    detached(() => {
      assert.equal(runDetail(999999), null,
        'a stale bookmark that renders a different campaign reads as an answer, which is ' +
        'worse than a 404 because the operator acts on it');
      assert.equal(runDetail('nonsense'), null);
      assert.equal(runDetail(0), null);
      assert.equal(runDetail(null), null);
    });
  });

  test('an inbox reply is never counted against a campaign', () => {
    const run = newRun('no_leak');
    const p = person('Asha');
    buildRun(run, [p]);
    // run_id left NULL, exactly as services/inbox.js writes it.
    db.prepare('INSERT OR IGNORE INTO messages (wamid, wa_id, dir, type, body, at, status) VALUES (?,?,?,?,?,?,?)')
      .run('reply-hist-1', p.dialStr, 'out', 'text', 'a free-form reply', Date.now(), 'delivered');
    detached(() => assert.equal(runDetail(run).counts.delivered, 0,
      'run_id IS NULL is the bucket inbox replies land in — counting it inflates every report ' +
      'and prices free-form replies at the template rate'));
  });

  // Both halves matter, as with every other route test here. The 401 alone
  // would pass even if the routes were never mounted, because requireAuth
  // rejects every /api path before routing; the signed-in answer is what proves
  // they exist AND sit below the gate.
  testAsync('the history routes are mounted below the password gate and are read-only', async () => {
    const run = newRun('routed', 'Body as sent');
    buildRun(run, [person('Asha')]);
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const cookie = { cookie: `wa_session=${createSession()}` };

      assert.equal((await fetch(`${base}/api/runs`)).status, 401,
        'campaign history names customers and what was sent to them — it is not public');

      const list = await fetch(`${base}/api/runs`, { headers: cookie });
      assert.equal(list.status, 200);
      assert.ok((await list.json()).runs.some(r => r.id === run),
        'a signed-in caller must reach the router, not just the auth gate');

      const detail = await fetch(`${base}/api/runs/${run}`, { headers: cookie });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).body, 'Body as sent');

      const missing = await fetch(`${base}/api/runs/999999`, { headers: cookie });
      assert.equal(missing.status, 404,
        'an unknown id must 404 rather than render whatever campaign is current');

      // Read-only is the whole contract of this feature: nothing here writes.
      const posted = await fetch(`${base}/api/runs/${run}`, { method: 'POST', headers: cookie });
      assert.ok(posted.status === 404 || posted.status === 405,
        'there is no POST on a history route, and there must never be one');
    } finally { s.close(); CFG.appPassword = savedPw; }
  });

  test('the skip report travels with the run, codes and attempts included', () => {
    const run = newRun('with_skips');
    const a = person('Marco'), b = person('Priya');
    buildRun(run, [a, b]);
    recordRecipientSent(run, a.dialStr, 'w-hist-4');
    recordRecipientSkipped(run, b.dialStr, 'skipped', 131049);
    detached(() => {
      const d = runDetail(run);
      assert.equal(d.skips.length, 1, 'the operator has to be able to see who was not reached');
      assert.equal(d.skips[0].error_code, 131049, 'and why, in Meta\'s own terms');
      assert.equal(d.recipients.length, 2, 'while the full list still shows everyone');
    });
  });
}

// ── Can this box run the scanner it was configured with? ──────────────────────
// The warning exists because the failure it predicts does not look like itself:
// clamd gets OOM-killed during a signature reload, and the app then refuses every
// media save because "configured but unreachable" is fail-closed by design.
console.log('\nclamd memory headroom');
{
  const { memoryWarning } = require('./server');
  const { CLAMAV } = require('./src/config');
  const GB = 1024 ** 3;

  const withScanner = (addr, fn) => {
    const saved = CLAMAV.address;
    CLAMAV.address = addr;
    try { return fn(); } finally { CLAMAV.address = saved; }
  };

  test('a 2 GB box running clamd is warned, and told both ways out', () => {
    const w = withScanner('127.0.0.1:3310', () => memoryWarning(2 * GB));
    assert.ok(w, 'clamd plus this app does not fit in 2 GB once freshclam reloads');
    assert.match(w, /2\.0 GB/, 'the warning states what the machine actually has');
    assert.match(w, /CLAMAV_ADDRESS/,
      'and names the setting to unset, because "buy more RAM" is not always an option');
  });

  test('enough RAM is silence, not a softer warning', () => {
    assert.equal(withScanner('127.0.0.1:3310', () => memoryWarning(8 * GB)), null);
  });

  test('no scanner configured is never warned about', () => {
    assert.equal(withScanner('', () => memoryWarning(512 * 1024 * 1024)), null,
      'running without a scanner is a supported deployment — the RAM is then nobody\'s problem');
  });
}

// ── P5: diagnostics and replay ────────────────────────────────────────────────
console.log('\nwebhook replay');
{
  const { replayUnprocessed } = require('./src/services/ingest');
  const store = (body, processed = null) => Number(testDb
    .prepare('INSERT INTO webhook_events (received_at, body, processed_at) VALUES (?, ?, ?)')
    .run(Date.now(), typeof body === 'string' ? body : JSON.stringify(body), processed).lastInsertRowid);
  const isProcessed = id =>
    testDb.prepare('SELECT processed_at FROM webhook_events WHERE id = ?').get(id).processed_at !== null;

  const envelope = (waId, wamid, text) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba-1', changes: [{ field: 'messages', value: {
      contacts: [{ profile: { name: 'Replay Tester' } }],
      messages: [{ id: wamid, from: waId, timestamp: '1700000000', type: 'text', text: { body: text } }],
    } }] }],
  });

  test('a stored envelope that never processed can be replayed into the inbox', () => {
    const id = store(envelope('910000005551', 'replay-1', 'hello from replay'));
    const r = replayUnprocessed();
    assert.ok(r.replayed >= 1);
    assert.equal(isProcessed(id), true);
    assert.ok(inboxThread('910000005551').messages.some(m => m.text === 'hello from replay'),
      'the message must actually land, not just get stamped done');
  });

  // The property that makes the button safe to put in front of a human.
  test('replaying the same envelope twice does not duplicate anything', () => {
    const id = store(envelope('910000005552', 'replay-2', 'only once'));
    replayUnprocessed();
    const after = inboxThread('910000005552').messages.length;
    const unreadAfter = inboxSummary({ all: true }).threads
      .find(t => t.waId === '910000005552').unread;

    // Force it back to unprocessed and run it again, as a double-click would.
    testDb.prepare('UPDATE webhook_events SET processed_at = NULL WHERE id = ?').run(id);
    replayUnprocessed();

    assert.equal(inboxThread('910000005552').messages.length, after,
      'messages dedupes on the wamid primary key');
    assert.equal(inboxSummary({ all: true }).threads.find(t => t.waId === '910000005552').unread,
      unreadAfter, 'and the unread badge must not climb on a redelivery');
  });

  test('an envelope that still cannot be parsed stays unprocessed', () => {
    const id = store('{ not json at all');
    const r = replayUnprocessed();
    assert.ok(r.failed >= 1);
    assert.equal(isProcessed(id), false,
      'marking it done would throw away the only copy of what Meta sent');
    assert.ok(r.errors.some(e => e.id === id));
    testDb.prepare('DELETE FROM webhook_events WHERE id = ?').run(id);
  });

  test('one bad envelope does not stop the good ones after it', () => {
    const bad  = store('{ broken');
    const good = store(envelope('910000005553', 'replay-3', 'after the bad one'));
    const r = replayUnprocessed();
    assert.ok(r.replayed >= 1 && r.failed >= 1);
    assert.equal(isProcessed(good), true);
    assert.equal(isProcessed(bad), false);
    testDb.prepare('DELETE FROM webhook_events WHERE id = ?').run(bad);
  });

  test('replaying with nothing pending is a no-op, not an error', () => {
    const r = replayUnprocessed();
    assert.equal(r.attempted, 0);
    assert.equal(r.replayed, 0);
    assert.equal(r.failed, 0);
  });

  test('an already-processed envelope is never picked up again', () => {
    const id = store(envelope('910000005554', 'replay-4', 'done already'), Date.now());
    replayUnprocessed();
    assert.equal(inboxThread('910000005554'), null,
      'a processed row must not be reprocessed just because it is still on disk');
    testDb.prepare('DELETE FROM webhook_events WHERE id = ?').run(id);
  });
}

console.log('\nwebhook ingest — what an envelope means');
{
  const { processEnvelope } = require('./src/services/ingest');
  const { setIO } = require('./src/state');
  // No entry id on purpose: an envelope that carries one teaches CFG.wabaId,
  // and that would leak into every template test that runs after this block.
  const envelopeOf = (field, value) => ({
    object: 'whatsapp_business_account', entry: [{ changes: [{ field, value }] }],
  });
  // Every socket event emitted while fn runs. The real io goes back afterwards
  // whatever fn did, so a failing assertion cannot leave the app talking to a
  // test double.
  const listening = async fn => {
    const heard = [];
    setIO({ emit: (event, payload) => heard.push({ event, payload }) });
    try { await fn(); } finally { setIO(require('./server').io); }
    return heard;
  };

  // Meta pushes this when the number is flagged, unflagged, or changes tier.
  // The warm-up gate re-derives its rung from S.quality on every send, and
  // nothing refreshed that value while a campaign ran — only an operator opening
  // a page, or the next Start — on a retry ladder that now spans days.
  testAsync('a quality update re-reads the rating from Graph; a failed re-read keeps the last one', async () => {
    const saved = { fetch: global.fetch, quality: S.quality,
                    token: CFG.accessToken, phone: CFG.phoneNumberId };
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = 'test-phone';
    const asked = [];
    try {
      global.fetch = async url => {
        asked.push(String(url));
        return { json: async () => ({ quality_rating: 'YELLOW', messaging_limit_tier: 'TIER_1K' }) };
      };
      S.quality = 'GREEN';
      processEnvelope(envelopeOf('phone_number_quality_update',
        { display_phone_number: '15550000000', event: 'DOWNGRADE', current_limit: 'TIER_1K' }));
      await new Promise(r => setImmediate(r));
      assert.equal(S.quality, 'YELLOW',
        'the warm-up gate steps back a rung on this value — it has to be what Meta reports now, mid-campaign');
      assert.ok(asked.some(u => u.includes('quality_rating')),
        'read back from Graph, not mapped from the event name — the payload says DOWNGRADE, not which colour');

      global.fetch = async () => { throw new Error('network down'); };
      const heard = await listening(async () => {
        processEnvelope(envelopeOf('phone_number_quality_update', { event: 'FLAGGED' }));
        await new Promise(r => setImmediate(r));
      });
      assert.equal(S.quality, 'YELLOW', 'a re-read that failed must not clobber the last rating anyone saw');
      assert.ok(heard.some(h => h.event === 'log' && /quality rating/i.test(h.payload.msg)
                                && /network down/.test(h.payload.msg)),
        'and the failure is said out loud, not swallowed');
    } finally {
      global.fetch = saved.fetch; S.quality = saved.quality;
      CFG.accessToken = saved.token; CFG.phoneNumberId = saved.phone;
    }
  });

  // fetchAccountInfo() maps a missing rating to the string 'UNKNOWN' (so the
  // account screen has something to show) — which is truthy, so assigning
  // S.quality directly from a successful-but-ratingless re-read overwrote a
  // held RED/YELLOW warm-up hold with a value the ladder does not recognise,
  // lifting the hold on no evidence the number recovered. adoptQuality is the
  // one door every other reader of Meta's rating goes through for exactly
  // this (warmup.js, /start, Settings); this webhook path has to use it too.
  testAsync('a quality update whose re-read carries no rating does not lift a held RED', async () => {
    const saved = { fetch: global.fetch, quality: S.quality,
                    token: CFG.accessToken, phone: CFG.phoneNumberId };
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = 'test-phone';
    try {
      S.quality = 'RED';
      // No quality_rating field at all — fetchAccountInfo turns this into 'UNKNOWN'.
      global.fetch = async () => ({ json: async () => ({ messaging_limit_tier: 'TIER_1K' }) });
      processEnvelope(envelopeOf('phone_number_quality_update', { event: 'FLAGGED' }));
      await new Promise(r => setImmediate(r));
      assert.equal(S.quality, 'RED', 'UNKNOWN is not evidence the number recovered — the held rung must stay held');

      global.fetch = async () => ({ json: async () => ({ quality_rating: 'YELLOW', messaging_limit_tier: 'TIER_1K' }) });
      processEnvelope(envelopeOf('phone_number_quality_update', { event: 'DOWNGRADE' }));
      await new Promise(r => setImmediate(r));
      assert.equal(S.quality, 'YELLOW', 'a real rating on the same path is still adopted');
    } finally {
      global.fetch = saved.fetch; S.quality = saved.quality;
      CFG.accessToken = saved.token; CFG.phoneNumberId = saved.phone;
    }
  });

  // The wa_id Meta reports is not always the number the campaign dialed —
  // Brazil's ninth digit, Mexico's 521, Argentina's 9. Filed under the wa_id
  // alone, an opt-out suppressed a string no campaign row will ever match, and
  // the next campaign messaged the person who had just asked us to stop.
  test('an opt-out tap suppresses the number we dialed as well as the wa_id it came from', () => {
    const dialed = '5511988887777', waId = '551188887777';
    recordOutbound({ wamid: 'wamid.BR1', waId: dialed, name: 'Marco', body: 'x', runId: null });
    processEnvelope(envelopeOf('messages', {
      contacts: [{ wa_id: waId, profile: { name: 'Marco' } }],
      messages: [{ id: 'wamid.BR1-tap', from: waId, timestamp: '1700000000', type: 'button',
                   context: { from: '15550000000', id: 'wamid.BR1' },
                   button: { text: OPT_OUT_LABEL, payload: OPT_OUT_LABEL } }],
    }));
    assert.equal(contacts.isDisabled(waId), true, 'the wa_id Meta reported is suppressed, as it always was');
    assert.equal(contacts.isDisabled(dialed), true,
      'and so is the form in the CSV — that is the string the next campaign checks before it dials');
    assert.equal(contacts.getRow(dialed).disabled_reason, 'opt_out',
      'recorded as the customer asking to stop, which only an explicit re-enable may undo');
    markRead(waId);
  });

  // summary() rebuilds the whole thread list — two correlated subqueries per
  // thread that ever replied — and recordInbound used to emit one per MESSAGE.
  // Meta batches, so an envelope of fifty replies was fifty rebuilds pushed down
  // every open socket to render the same final list.
  testAsync('an envelope of three messages rebuilds the thread list once, not three times', async () => {
    const senders = ['919000004901', '919000004902', '919000004903'];
    const three = envelopeOf('messages', {
      contacts: senders.map((wa_id, i) => ({ wa_id, profile: { name: ['Asha', 'Rahul', 'Sarah'][i] } })),
      messages: senders.map((from, i) => ({ id: `wamid.batch-${i}`, from, timestamp: '1700000000',
                                            type: 'text', text: { body: `hello ${i}` } })),
    });
    const first = (await listening(() => processEnvelope(three))).filter(h => h.event === 'inbox');
    assert.equal(first.length, 1,
      'one thread-list rebuild per webhook — summary() walks every thread that ever replied, and Meta batches');
    const ids = first[0].payload.threads.map(t => t.waId);
    assert.ok(senders.every(s => ids.includes(s)), 'and the one it sends already carries all three conversations');

    const again = (await listening(() => processEnvelope(three))).filter(h => h.event === 'inbox');
    assert.equal(again.length, 0, 'a redelivery records nothing new, so there is nothing to announce');
    senders.forEach(markRead);
  });

  // Before this, `inbound` was the only thing that could trigger an 'inbox'
  // emit — a status-only envelope carried none, so an open thread never
  // learned a reply it sent had just been refused (or picked up its ticks):
  // the transcript sat there showing the message as still on its way.
  testAsync('a delivery failure emits inbox once, though nothing arrived to reply to', async () => {
    const waId = '919000005801';
    recordOutbound({ wamid: 'wamid.failonly-1', waId, name: 'FailOnly', body: 'x', runId: null });
    const failedStatus = envelopeOf('messages', { statuses: [{
      id: 'wamid.failonly-1', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)),
      recipient_id: waId, errors: [{ code: 131049, title: 'Not delivered' }],
    }] });

    const first = (await listening(() => processEnvelope(failedStatus))).filter(h => h.event === 'inbox');
    assert.equal(first.length, 1, 'the transition into failed must reach an open thread the same way a reply does');

    const again = (await listening(() => processEnvelope(failedStatus))).filter(h => h.event === 'inbox');
    assert.equal(again.length, 0,
      'a redelivery of the same failure is not a second transition into failed, so applyStatus returns nothing to announce');
  });
}

console.log('\ndiagnostics');
{
  const diag = require('./src/services/diagnostics');

  test('the snapshot renders without reaching Meta or the network', () => {
    const saved = global.fetch;
    global.fetch = () => { throw new Error('diagnostics must not call out'); };
    try { assert.ok(diag.snapshot().at > 0); } finally { global.fetch = saved; }
  });

  test('it reports every table this app has, so a missing one is visible', () => {
    const rows = diag.snapshot().rows;
    for (const t of ['messages', 'threads', 'contacts', 'media', 'media_assets',
                     'templates', 'campaign_runs', 'run_recipients', 'webhook_events']) {
      assert.equal(typeof rows[t], 'number', `row count missing for ${t}`);
    }
  });

  test('it counts unprocessed webhooks and samples what is stuck', () => {
    const id = Number(testDb.prepare('INSERT INTO webhook_events (received_at, body) VALUES (?, ?)')
      .run(Date.now(), '{ unparseable').lastInsertRowid);
    const d = diag.snapshot();
    assert.ok(d.webhooks.unprocessed >= 1);
    assert.ok(d.webhooks.stuck.some(s => s.id === id), 'a count alone does not say WHAT is stuck');
    assert.ok(d.webhooks.stuck[0].preview.length > 0);
    testDb.prepare('DELETE FROM webhook_events WHERE id = ?').run(id);
  });

  test('it reports credential presence but never a credential', () => {
    const json = JSON.stringify(diag.snapshot());
    for (const secret of [CFG.accessToken, CFG.appSecret, CFG.appPassword, CFG.webhookVerifyToken]) {
      if (secret) assert.ok(!json.includes(secret), 'a diagnostics page must not leak what it is diagnosing');
    }
    assert.equal(typeof diag.snapshot().account.accessToken, 'boolean');
  });

  test('the scanner address is reported as set or not, never as a path', () => {
    const { CLAMAV } = require('./src/config');
    const saved = CLAMAV.address;
    CLAMAV.address = '/var/run/clamav/clamd.ctl';
    try {
      const d = diag.snapshot();
      assert.equal(d.scanner.configured, true);
      assert.equal(d.scanner.address, 'set');
      assert.ok(!JSON.stringify(d).includes('clamd.ctl'));
    } finally { CLAMAV.address = saved; }
  });

  test('it flags the free-space floor that would silently refuse every save', () => {
    const { MEDIA_LIMITS } = require('./src/config');
    const saved = MEDIA_LIMITS.minFreeBytes;
    MEDIA_LIMITS.minFreeBytes = Number.MAX_SAFE_INTEGER;
    try { assert.equal(diag.snapshot().storage.belowFloor, true); }
    finally { MEDIA_LIMITS.minFreeBytes = saved; }
  });

  test('a media directory that does not exist yet is zero, not a throw', () => {
    const s = diag.snapshot().storage;
    assert.equal(typeof s.mediaDir.bytes, 'number');
    assert.equal(typeof s.uploadDir.files, 'number');
  });
}

// ── The transcript is the conversation ────────────────────────────────────────
// A campaign message Meta refused reached nobody. The customer has never seen
// it, cannot answer it and does not know it exists, so it is not part of what
// the two of them said to each other. It used to render as a bubble tagged "Not
// delivered", which put words in our mouth that were never spoken — and once the
// retry ladder reaches someone on a later attempt, the SAME copy appeared twice
// in one thread, reading as the business having spammed them.
//
// The ROWS stay. countsForRun counts them, the funnel joins on them to decide
// the gaveUp bucket, applyStatus needs them so a redelivered webhook is
// recognised rather than logged as unknown, and the skip report is the audit
// trail. Campaign history answers "we tried and Meta refused"; the inbox answers
// "what did we say to each other".
console.log('\nthe transcript excludes what was never delivered');
{
  test('a failed outbound is not in the thread, and is counted instead', () => {
    seedThread('910000006661', 'Failed Send', 0, 1700000000000);
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status, error_code, error_title)
                    VALUES (?, ?, 'out', 'template', ?, ?, 'failed', ?, ?)`)
      .run('fail-1', '910000006661', 'the message', 1700000000000, 131047, 'Re-engagement message');
    const t = inboxThread('910000006661');
    assert.equal(t.messages.find(x => x.id === 'fail-1'), undefined,
      'the recipient never saw this, so it is not something we said to them');
    assert.equal(t.undelivered, 1,
      'but the operator is told it happened rather than left wondering whether the campaign reached them');
    assert.equal(t.total, 0, 'the count matches the list, or the "load earlier" button lies');
  });

  // The three-valued-logic trap, and it is worth a test of its own: status is
  // NULL on every inbound row and on an outbound one Meta has not reported on
  // yet. `NULL = 'failed'` is NULL, so `NOT (dir = 'out' AND NULL)` is NULL,
  // which a WHERE treats as not-true — the `=` spelling of this rule hid every
  // outbound message from the moment it was sent until its receipt arrived.
  test('an outbound with no status yet is still in the thread', () => {
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at)
                    VALUES (?, ?, 'out', 'text', ?, ?)`)
      .run('nostatus-1', '910000006661', 'just sent', 1700000000001);
    const t = inboxThread('910000006661');
    assert.ok(t.messages.some(x => x.id === 'nostatus-1'),
      'NULL is not "failed" — SQL says NULL, and a WHERE reads that as no');
    assert.equal(t.undelivered, 1, 'and it is not counted as undelivered either');
  });

  test('a delivered message is in the thread and carries no error', () => {
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status)
                    VALUES (?, ?, 'out', 'template', ?, ?, 'delivered')`)
      .run('fine-1', '910000006661', 'fine', 1700000000002);
    const m = inboxThread('910000006661').messages.find(x => x.id === 'fine-1');
    assert.ok(m, 'this one actually arrived');
    assert.equal(m.error, undefined,
      'no error key at all — VISIBLE excludes every failed row, so an error payload here was dead code');
  });

  test('an inbound message is never hidden, whatever the outbound rule says', () => {
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at)
                    VALUES (?, ?, 'in', 'text', ?, ?)`)
      .run('inb-1', '910000006661', 'their reply', 1700000000003);
    assert.ok(inboxThread('910000006661').messages.some(x => x.id === 'inb-1'),
      'the rule is scoped to dir = out — hiding a customer message would be indefensible');
  });

  test('search does not surface a message that was never delivered', () => {
    const hits = inboxSearch('the message', { waId: '910000006661' }).messages;
    assert.equal(hits.some(m => m.id === 'fail-1'), false,
      'finding it in search and not in the thread is the two disagreeing');
  });

  test('the thread list previews a delivered message, never a refused one', () => {
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status, error_code)
                    VALUES (?, ?, 'out', 'template', ?, ?, 'failed', ?)`)
      .run('fail-3', '910000006661', 'newest but refused', 1700000009999, 131049);
    const t = inboxSummary({ all: true }).threads.find(x => x.waId === '910000006661');
    assert.notEqual(t.preview, 'newest but refused',
      'a preview the thread underneath does not contain is the list lying about the conversation');
    assert.equal(t.preview, 'their reply', 'the newest thing actually exchanged');
  });

  // threads.last_at is stamped when the send is ACCEPTED, which is the only
  // moment available — Meta refuses hours later. Left alone, a thread whose
  // newest message nobody received sorted above conversations that had actually
  // moved, showing a preview older than its own timestamp.
  test('a refused send stops counting towards the thread clock', () => {
    seedThread('910000006662', 'Clock', 500, 500);
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status)
                    VALUES ('clk-in', '910000006662', 'in', 'text', 'hello', 500, NULL)`).run();
    testDb.prepare(`INSERT OR REPLACE INTO messages (wamid, wa_id, dir, type, body, at, status)
                    VALUES ('clk-out', '910000006662', 'out', 'template', 'blast', 9000, 'accepted')`).run();
    testDb.prepare("UPDATE threads SET last_at = 9000 WHERE wa_id = '910000006662'").run();

    applyStatus({ id: 'clk-out', status: 'failed', errors: [{ code: 131049, title: 'capped' }] });

    const row = testDb.prepare("SELECT last_at FROM threads WHERE wa_id = '910000006662'").get();
    assert.equal(row.last_at, 500,
      'the clock falls back to the newest message still in the conversation');
    // Idempotent: Meta redelivers statuses and Replay re-runs stored envelopes.
    applyStatus({ id: 'clk-out', status: 'failed', errors: [{ code: 131049, title: 'capped' }] });
    assert.equal(testDb.prepare("SELECT last_at FROM threads WHERE wa_id = '910000006662'").get().last_at, 500);
  });
}

console.log('\nmigration');

// Never point these at src/config's real FILES. The migration RENAMES its
// sources when it finishes, so a test using the real paths would overwrite and
// then delete the repo's actual inbox.json and msg-index.json — destroying a
// self-hoster's message history the first time they ran `npm test`.
const migDir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'wa-migrate-'));
const F = {
  inbox:    pathx.join(migDir, 'inbox.json'),
  msgIndex: pathx.join(migDir, 'msg-index.json'),
};

test('migration is idempotent and moves both files', () => {
  const fresh = openDb(':memory:');
  const inboxFixture = {
    '919800000001': {
      waId: '919800000001', name: 'Old Friend', unread: 2,
      lastInboundAt: 1600000000000, lastAt: 1600000001000,
      messages: [
        { id: 'old-in-1',  dir: 'in',  type: 'text', text: 'hi',    at: 1600000000000 },
        { id: 'old-out-1', dir: 'out', type: 'text', text: 'hello', at: 1600000001000, status: 'read' },
      ],
    },
  };
  const indexFixture = { msgIndex: { 'old-tmpl-1': { phone: '919800000002', name: 'Blast', status: 'delivered' } } };

  fsx.writeFileSync(F.inbox,    JSON.stringify(inboxFixture));
  fsx.writeFileSync(F.msgIndex, JSON.stringify(indexFixture));
  try {
    const first = migrateJsonToSql(fresh, F);
    // 2, not 1: the inbox.json thread (919800000001) plus the msgIndex-only
    // recipient (919800000002), which used to insert a thread without ever
    // incrementing this counter (F9).
    assert.equal(first.threads, 2);
    assert.equal(first.inboundMessages, 1);
    assert.equal(first.outboundMessages, 2);   // 1 from the thread, 1 from msgIndex

    const rows = fresh.prepare('SELECT count(*) AS n FROM messages').get().n;
    assert.equal(rows, 3);
    assert.equal(fresh.prepare("SELECT status FROM messages WHERE wamid = 'old-out-1'").get().status, 'read');
    assert.equal(fresh.prepare("SELECT status FROM messages WHERE wamid = 'old-tmpl-1'").get().status, 'delivered');
    assert.equal(fresh.prepare("SELECT unread FROM threads WHERE wa_id = '919800000001'").get().unread, 2);

    // The files are renamed, so a second boot has nothing to do.
    assert.equal(fsx.existsSync(F.inbox), false);
    assert.equal(fsx.existsSync(`${F.inbox}.migrated`), true);

    const second = migrateJsonToSql(fresh, F);
    assert.deepEqual(second, { threads: 0, inboundMessages: 0, outboundMessages: 0, skipped: true });
    assert.equal(fresh.prepare('SELECT count(*) AS n FROM messages').get().n, 3, 'a second run must not change the data');
  } finally {
    for (const f of [F.inbox, F.msgIndex, `${F.inbox}.migrated`, `${F.msgIndex}.migrated`]) {
      if (fsx.existsSync(f)) fsx.unlinkSync(f);
    }
  }
});
test('migration with no files present is a no-op', () => {
  const fresh = openDb(':memory:');
  assert.deepEqual(migrateJsonToSql(fresh, F), { threads: 0, inboundMessages: 0, outboundMessages: 0, skipped: false });
});
test('migration skips when messages already exist', () => {
  const fresh = openDb(':memory:');
  fresh.prepare("INSERT INTO messages (wamid, wa_id, dir, type, at) VALUES ('x','1','in','text',1)").run();
  assert.equal(migrateJsonToSql(fresh, F).skipped, true);
});
test('a number that is both an inbox thread and a campaign recipient keeps the inbox row', () => {
  // The inbox loop runs before the msgIndex loop and both insertThread calls
  // use INSERT OR IGNORE, so the first write — the inbox one, with real
  // unread/lastInboundAt — must win. If a future refactor reorders the two
  // loops, this number would silently flatten to unread:0, last_inbound_at:0.
  const overlapDir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'wa-migrate-overlap-'));
  const OF = {
    inbox:    pathx.join(overlapDir, 'inbox.json'),
    msgIndex: pathx.join(overlapDir, 'msg-index.json'),
  };
  const waId = '919800000099';
  const inboxFixture = {
    [waId]: {
      waId, name: 'Both Worlds', unread: 5,
      lastInboundAt: 1700000000000, lastAt: 1700000001000,
      messages: [
        { id: 'ov-in-1', dir: 'in', type: 'text', text: 'hey', at: 1700000000000 },
      ],
    },
  };
  const indexFixture = { msgIndex: { 'ov-tmpl-1': { phone: waId, name: 'Blast', status: 'delivered' } } };

  fsx.writeFileSync(OF.inbox,    JSON.stringify(inboxFixture));
  fsx.writeFileSync(OF.msgIndex, JSON.stringify(indexFixture));
  try {
    const fresh = openDb(':memory:');
    migrateJsonToSql(fresh, OF);
    const t = fresh.prepare('SELECT unread, last_inbound_at FROM threads WHERE wa_id = ?').get(waId);
    assert.equal(t.unread, 5, 'the inbox row\'s unread must survive, not be flattened to 0');
    assert.equal(t.last_inbound_at, 1700000000000, 'the inbox row\'s last_inbound_at must survive, not be flattened to 0');
  } finally {
    for (const f of [OF.inbox, OF.msgIndex, `${OF.inbox}.migrated`, `${OF.msgIndex}.migrated`]) {
      if (fsx.existsSync(f)) fsx.unlinkSync(f);
    }
  }
});

console.log('\nF7 — corrupt migration source');
test('a source file that fails to parse is left in place, not renamed, and logged as an error', () => {
  // readJSON (src/lib/store.js) swallows a JSON.parse throw and returns {} —
  // from migrate.js's side that is indistinguishable from a file that was
  // genuinely empty. Either way, nothing must be renamed out from under a
  // false "0 threads, 0 messages" success line.
  const corruptDir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'wa-migrate-corrupt-'));
  const CF = { inbox: pathx.join(corruptDir, 'inbox.json'), msgIndex: pathx.join(corruptDir, 'msg-index.json') };
  fsx.writeFileSync(CF.inbox, '{ this is not valid json');
  try {
    const fresh = openDb(':memory:');
    const before = logMark();
    const result = migrateJsonToSql(fresh, CF);
    assert.equal(result.threads, 0);
    assert.equal(result.inboundMessages, 0);
    assert.equal(result.outboundMessages, 0);
    assert.equal(fsx.existsSync(CF.inbox), true, 'a corrupt source must not be renamed away');
    assert.equal(fsx.existsSync(`${CF.inbox}.migrated`), false);
    const logged = logsAfter(before).some(l => l.level === 'error' && l.msg.includes(CF.inbox));
    assert.ok(logged, 'a corrupt or empty source must be logged as an error, not silently declared migrated');
  } finally {
    for (const f of [CF.inbox, CF.msgIndex, `${CF.inbox}.migrated`, `${CF.msgIndex}.migrated`]) {
      if (fsx.existsSync(f)) fsx.unlinkSync(f);
    }
  }
});

console.log('\nF6 — idempotent failure handling');
test('a redelivered failed status yields one failLog entry, not one per redelivery', () => {
  // A private failLog: it is capped at 50, and once the suite before this has
  // filled it, a push is paired with a shift and the length cannot move —
  // which would read as "no entry" whatever applyStatus did.
  const held = S.failLog;
  S.failLog = [];
  try {
    seedOut('m-f1');
    applyStatus({ id: 'm-f1', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable' }] });
    assert.equal(S.failLog.length, 1);
    assert.equal(statusOf('m-f1').status, 'failed');
    // Meta redelivers webhooks it did not get a 200 for, so the identical
    // 'failed' status for the same wamid can arrive more than once.
    applyStatus({ id: 'm-f1', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable' }] });
    assert.equal(S.failLog.length, 1, 'a redelivered failure must not push a second failLog entry');
    assert.equal(statusOf('m-f1').status, 'failed');
  } finally { S.failLog = held; }
});
test('a later failed webhook still updates the error code and title', () => {
  // Still worth recording the best detail seen, even though only the FIRST
  // transition into 'failed' reaches the operator-visible failLog.
  seedOut('m-f2');
  applyStatus({ id: 'm-f2', status: 'failed', errors: [{ code: 1, title: 'Generic' }] });
  applyStatus({ id: 'm-f2', status: 'failed', errors: [{ code: 131026, title: 'Undeliverable' }] });
  const r = statusOf('m-f2');
  assert.equal(r.error_code, 131026);
  assert.equal(r.error_title, 'Undeliverable');
});

console.log('\nF1 — run attribution');
test('a null current run reports zero counters and zero spend even with unattributed traffic', () => {
  // By this point in the suite the db already holds inbox replies ('reply'
  // section) and migrated legacy rows ('migration' section), both landed
  // with run_id NULL by design. A null current run must report "no campaign
  // running", not surface that unrelated traffic as if it were one (F1).
  const savedRunId = S.currentRunId;
  const savedFailed = S.failed;
  S.currentRunId = null;
  S.failed = 0;
  assert.deepEqual(countsForRun(null), { accepted: 0, delivered: 0, read: 0, failed: 0 });
  const st = buildState();
  assert.equal(st.accepted, 0);
  assert.equal(st.delivered, 0);
  assert.equal(st.read, 0);
  assert.equal(st.failed, 0);
  assert.equal(st.pricing.spent, 0);
  S.currentRunId = savedRunId;
  S.failed = savedFailed;
});

const { FILES: F1_FILES } = require('./src/config');
// campaign.json is real runtime state (not customer data, unlike
// inbox.json/msg-index.json), so unlike the migration tests above these two
// are allowed to touch its real path — but they still save and restore
// whatever was there before, leaving no trace either way.
const withSavedCampaignFile = fn => {
  const savedState = { contacts: S.contacts, currentIdx: S.currentIdx, phase: S.phase,
                        dailyCount: S.dailyCount, dailyDate: S.dailyDate, skipped: S.skipped,
                        currentRunId: S.currentRunId, pauseReason: S.pauseReason };
  const existed = fsx.existsSync(F1_FILES.campaign);
  const contents = existed ? fsx.readFileSync(F1_FILES.campaign, 'utf8') : null;
  try {
    fn();
  } finally {
    Object.assign(S, savedState);
    if (existed) fsx.writeFileSync(F1_FILES.campaign, contents);
    else if (fsx.existsSync(F1_FILES.campaign)) fsx.unlinkSync(F1_FILES.campaign);
  }
};

test('a resumed campaign restores the run id it had before the restart', () => withSavedCampaignFile(() => {
  const runId = startRun('resume-test');
  Object.assign(S, { contacts: [{ name: 'X', dialStr: '910000000000' }], currentIdx: 0, phase: 'running', currentRunId: runId });
  saveCampaignNow();

  // Simulate a fresh process: nothing carries over except what is on disk.
  S.currentRunId = null; S.currentIdx = 0; S.phase = 'idle'; S.contacts = [];
  resumeIfInterrupted();
  assert.equal(S.currentRunId, runId,
    'the persisted run id must survive a restart — a resumed send stamped with a different (or no) run id merges into the wrong bucket');
}));
// The original F1 fix opened a run so resumed sends were not attributed to
// run_id NULL. run_recipients supersedes it: a campaign.json with no run id has
// no queue, and there is nothing to attribute. Re-sending to the whole array —
// with no record of who was already messaged — is the one outcome that must not
// happen, so this now refuses to resume and says why.
test('a pre-queue campaign.json is refused rather than resumed against no queue', () => withSavedCampaignFile(() => {
  const legacy = { contacts: [{ name: 'Y', dialStr: '910000000001' }], currentIdx: 0,
                    phase: 'running', dailyCount: 0, dailyDate: null, skipped: 0, config: {} };
  fsx.writeFileSync(F1_FILES.campaign, JSON.stringify(legacy));
  S.currentRunId = null; S.phase = 'idle';
  const before = logMark();
  resumeIfInterrupted();
  assert.equal(S.currentRunId, null, 'no run is opened for a queue that does not exist');
  assert.equal(S.phase, 'idle', 'and nothing starts sending');
  assert.ok(logsAfter(before).some(l => /NOT resumed/.test(l.msg)),
    'the operator must be told their interrupted run did not come back');
}));
// node:sqlite enforces the run_id REFERENCES, so a campaign.json that outlived
// its database (wa.db restored from an older backup) must not hand the loop a
// run id no INSERT can bind — the first test-send used to die on it with an
// unhandled "FOREIGN KEY constraint failed".
test('a campaign.json pointing at a run the database has never seen starts idle', () => withSavedCampaignFile(() => {
  const savedDelay = S.config.delaySec;
  fsx.writeFileSync(F1_FILES.campaign, JSON.stringify({
    phase: 'running', currentRunId: 99999999, pauseReason: null,
    config: { delaySec: 7 }, savedAt: Date.now(),
  }));
  S.currentRunId = null; S.phase = 'idle';
  try {
    resumeIfInterrupted();
    assert.equal(S.currentRunId, null, 'a phantom run id must not be adopted');
    assert.equal(S.phase, 'idle', 'and no active phase survives with no real run behind it');
    assert.equal(S.config.delaySec, 7, "the operator's own settings still come back");
  } finally { S.config.delaySec = savedDelay; }
}));

console.log('\nF2 — webhook body size limit');
testAsync('a signed envelope well over the old 100kb express default is accepted and recorded', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const server = await startWebhookServer();
  const before = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  let res;
  try {
    const port = server.address().port;
    // 150kb of padding — comfortably past Express's 100kb default, which is
    // roughly 300 batched statuses for this app and the normal shape of a
    // Meta status webhook for a bulk sender, not an edge case.
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [], padding: 'x'.repeat(150 * 1024) });
    res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(payload, 'test-secret') },
      body: payload,
    });
  } finally {
    server.close();
    CFG.appSecret = savedSecret;
  }
  assert.equal(res.status, 200, 'a batched webhook over the 100kb express default must not be rejected with 413');
  const after = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  assert.equal(after, before + 1, 'the oversized envelope must actually be recorded, not merely accepted');
});

// These two need the REAL app, not the bare webhook router: the size-limit
// test compares /webhook's allowance against /api/login's, and the
// unparseable-body test exercises the error middleware server.js registers
// after routes.mount(app) — neither exists on startWebhookServer's bare mount.
testAsync('a signed body that is not JSON is stored for replay, not 400d — and a badly signed one is still refused', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, r));
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const raw = Buffer.from('{ not json');
    const sig = sign(raw, 'test-secret');
    const before = testDb.prepare('SELECT count(*) n FROM webhook_events WHERE processed_at IS NULL').get().n;

    const r = await fetch(`${base}/webhook`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
    });
    assert.equal(r.status, 200, 'Meta retries a 400 forever with identical bytes — a permanently lost batch');
    assert.equal(testDb.prepare('SELECT count(*) n FROM webhook_events WHERE processed_at IS NULL').get().n, before + 1,
      'the envelope must land in the replay queue ingest.js already knows how to hold');

    const forged = await fetch(`${base}/webhook`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' },
    });
    assert.equal(forged.status, 401,
      'an unparseable body with a bad signature must still be refused, exactly like a parseable one — the parse failure must not become a second way past the HMAC check');
  } finally {
    s.close();
    CFG.appSecret = savedSecret;
  }
});
// Same durability boundary as "when the write fails the route answers 500,
// never 200, and stores nothing" above, on the OTHER entrance to
// recordEnvelope: the catch block server.js's error middleware wraps its call
// in must hold on the unparseable-body path too, not just the normal one.
// Same ALTER TABLE … RENAME technique, through the full app so the error
// middleware (not the bare router) is what answers.
testAsync('when the write fails on the unparseable-body entrance too, the route answers 500 and stores nothing', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, r));
  const before = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  testDb.exec('ALTER TABLE webhook_events RENAME TO webhook_events_hidden');
  let res;
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const raw = Buffer.from('{ not json');
    res = await fetch(`${base}/webhook`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw, 'test-secret') },
    });
  } finally {
    testDb.exec('ALTER TABLE webhook_events_hidden RENAME TO webhook_events');
    s.close();
    CFG.appSecret = savedSecret;
  }
  assert.equal(res.status, 500,
    'a signed-but-unstorable envelope must never be acknowledged 200 — Meta would take the 200 as proof it landed and never resend it');
  const after = testDb.prepare('SELECT count(*) AS n FROM webhook_events').get().n;
  assert.equal(after, before, 'the failed write must leave no phantom row on this entrance either');
});
testAsync('only /webhook accepts a multi-megabyte JSON body', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, r));
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const big = JSON.stringify({ object: 'x', pad: 'a'.repeat(2 * 1024 * 1024) });
    const w = await fetch(`${base}/webhook`, {
      method: 'POST', body: big,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(big, 'test-secret') },
    });
    assert.equal(w.status, 200, 'a batched status webhook is legitimately large');

    const l = await fetch(`${base}/api/login`, {
      method: 'POST', body: big, headers: { 'content-type': 'application/json' },
    });
    assert.equal(l.status, 413, 'nothing unauthenticated but the signed webhook should be allowed to parse megabytes');
  } finally {
    s.close();
    CFG.appSecret = savedSecret;
  }
});

console.log('\nC3 — the webhook verifies the signature before it parses anything');
testAsync('unsigned, malformed-signature and encoded bodies are refused before parsing; a JSON parser ahead of the route fails loud', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  require('./src/routes/webhook')._resetStrikes();
  const server = await startWebhookServer();
  const realParse = JSON.parse;
  let parsed = 0;
  JSON.parse = (...a) => { if (String(a[0]).includes('c3-marker')) parsed++; return realParse(...a); };
  try {
    const url = `http://127.0.0.1:${server.address().port}/webhook`;
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [], marker: 'c3-marker' });
    const post = headers => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload });
    assert.equal((await post({})).status, 401, 'no signature header');
    assert.equal((await post({ 'x-hub-signature-256': 'sha256=00' })).status, 401, 'a signature that is not 64 hex digits');
    assert.equal((await post({ 'x-hub-signature-256': sign('other', 'test-secret') })).status, 401, 'a well-formed signature over different bytes');
    assert.equal(parsed, 0, 'not one unsigned body was parsed — parsing is the cost an attacker used to get for free');
    assert.equal((await post({ 'x-hub-signature-256': sign(payload, 'test-secret'), 'content-encoding': 'gzip' })).status, 415,
      'an encoded body is refused, never inflated before it is verified');
    assert.equal((await post({ 'x-hub-signature-256': sign(payload, 'test-secret') })).status, 200, 'the genuine article still lands');
    assert.equal(parsed, 1, 'and is parsed exactly once, after verification');
  } finally { JSON.parse = realParse; server.close(); CFG.appSecret = savedSecret; }

  // Mis-wiring a JSON parser in front of the route must not silently verify a re-serialised body.
  CFG.appSecret = 'test-secret';
  const app2 = express();
  app2.use(express.json());
  app2.use('/', require('./src/routes/webhook'));
  const s2 = http.createServer(app2);
  await new Promise(r => s2.listen(0, '127.0.0.1', r));
  try {
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const r = await fetch(`http://127.0.0.1:${s2.address().port}/webhook`, {
      method: 'POST', body: payload,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(payload, 'test-secret') },
    });
    assert.equal(r.status, 500, 'a parser ahead of the webhook is a wiring bug and must say so, not 200');
  } finally { s2.close(); CFG.appSecret = savedSecret; }
});
testAsync('repeated bad signatures from one caller are answered 429 without reading the body; IPv6 is grouped by /64', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const wh = require('./src/routes/webhook');
  wh._resetStrikes();
  const server = await startWebhookServer();
  try {
    const url = `http://127.0.0.1:${server.address().port}/webhook`;
    const codes = [];
    for (let i = 0; i < 32; i++) {
      codes.push((await fetch(url, { method: 'POST', body: '{}', headers: { 'x-hub-signature-256': 'sha256=00' } })).status);
    }
    assert.ok(codes.slice(0, 30).every(c => c === 401), 'the first thirty are ordinary refusals');
    assert.equal(codes.at(-1), 429, 'then the caller is throttled');
  } finally { wh._resetStrikes(); server.close(); CFG.appSecret = savedSecret; }
});

testAsync('a webhook POST with no body is the caller\'s fault (400, a strike), and an encoded body is a strike too — neither floods the log', async () => {
  const savedSecret = CFG.appSecret;
  CFG.appSecret = 'test-secret';
  const wh = require('./src/routes/webhook');
  wh._resetStrikes();
  const server = await startWebhookServer();
  const net = require('node:net');
  try {
    const port = server.address().port;
    const raw = () => new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.write(
        `POST /webhook HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hub-Signature-256: sha256=${'0'.repeat(64)}\r\nConnection: close\r\n\r\n`));
      let out = ''; sock.on('data', d => { out += d; }); sock.on('end', () => resolve(out)); sock.on('error', reject);
    });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push(Number(/^HTTP\/1\.1 (\d+)/.exec(await raw())?.[1]));
    assert.deepEqual(codes, [400, 400, 400], 'no body is not "a parser ran first": that 500 was reachable by anyone who could reach the port');
    const url = `http://127.0.0.1:${port}/webhook`;
    for (let i = 0; i < 3; i++) {
      await fetch(url, { method: 'POST', body: '{}', headers: { 'x-hub-signature-256': `sha256=${'1'.repeat(64)}`, 'content-encoding': 'x' } });
    }
    // Matched by text, not by index: the log keeps 500 lines, so an index taken when it is full points past the end.
    const lines = S.logs.filter(l => /carried no body|x-encoded/.test(l.msg));
    assert.equal(lines.length, 2, 'one line per reason per minute, not one per request');
    assert.ok(lines.every(l => l.level !== 'error'), 'a stranger\'s malformed request is a warning, not the server\'s error');
  } finally { wh._resetStrikes(); server.close(); CFG.appSecret = savedSecret; }
});

console.log('\nC4 + batch isolation + username users at the webhook');
{
  const { processEnvelope } = require('./src/services/ingest');
  const msg = (id, from, extra = {}) => ({ id, from, timestamp: '1765100000', type: 'text', text: { body: `hello ${id}` }, ...extra });
  const env = (phoneId, messages, contacts = [], statuses = [], entryId = 'WABA-T') => ({
    object: 'whatsapp_business_account',
    entry: [{ id: entryId, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: phoneId },
      contacts, messages, statuses } }] }],
  });
  const threadOf = waId => testDb.prepare('SELECT * FROM threads WHERE wa_id = ?').get(waId);

  test('C4: a signed envelope for ANOTHER phone number creates no thread, no opt-out, no learned account', () => {
    const savedWaba = CFG.wabaId;
    CFG.wabaId = '';
    try {
      processEnvelope(env('someone-elses-number', [
        msg('wamid.C4-1', '919000000441', { type: 'button', button: { text: OPT_OUT_LABEL } }),
      ], [{ wa_id: '919000000441', profile: { name: 'Asha' } }], [], 'WABA-OTHER'));
      assert.equal(threadOf('919000000441'), undefined, 'another business\'s customer must not appear in our inbox');
      assert.equal(contacts.isDisabled('919000000441'), false, 'nor be switched off in our campaigns');
      assert.equal(CFG.wabaId, '', 'nor teach us their account id');

      processEnvelope(env(CFG.phoneNumberId, [msg('wamid.C4-2', '919000000442')], [], [], 'WABA-OURS'));
      assert.ok(threadOf('919000000442'), 'our own number\'s traffic still lands');
      assert.equal(CFG.wabaId, 'WABA-OURS', 'and our account is learned from it');
    } finally { CFG.wabaId = savedWaba; }
  });

  test('one unreadable message does not drop the rest of its batch, and the envelope stays for replay', () => {
    let threw = null;
    try {
      processEnvelope(env(CFG.phoneNumberId, [
        msg('wamid.ISO-1', '919000000451'),
        { id: 'wamid.ISO-2', timestamp: '1765100000', type: 'text', text: { body: 'no sender at all' } },
        msg('wamid.ISO-3', '919000000453'),
      ]));
    } catch (e) { threw = e; }
    assert.ok(threadOf('919000000451') && threadOf('919000000453'), 'the messages either side of the bad one are kept');
    assert.ok(threw && /1 item\(s\) failed/.test(threw.message), 'and the failure is reported, so the envelope is not marked processed');
  });

  test('a username user with no phone number is filed under their BSUID, never turned into digits', () => {
    const bsuid = 'US.13491208655302741918';
    processEnvelope(env(CFG.phoneNumberId,
      [{ id: 'wamid.BSUID-1', from_user_id: bsuid, timestamp: '1765100000', type: 'text', text: { body: 'hi from a username' } }],
      [{ user_id: bsuid, profile: { name: 'Marco', username: 'marco.k' } }]));
    const t = threadOf(bsuid);
    assert.ok(t, 'the conversation exists, keyed on the BSUID');
    assert.equal(t.name, 'Marco', 'with the profile name matched on user_id, not wa_id');
    assert.equal(threadOf('13491208655302741918'), undefined, 'stripping the letters would have made a fake phone number');
  });

  test('B1 at the webhook: a 10-digit wa_id from Meta (Singapore) is not given India\'s 91', () => {
    processEnvelope(env(CFG.phoneNumberId, [msg('wamid.SG-1', '6591234567')]));
    assert.ok(threadOf('6591234567'), 'Meta\'s wa_id is already E.164 — kept exactly');
    assert.equal(threadOf('916591234567'), undefined, 'a guessed 91 would file it under a stranger in India');
  });
}

console.log('\nC8 — customer numbers are masked in every log line');
test('maskPhones hides +numbers and bare 10–13 digit runs, and leaves Meta ids, codes and amounts readable', () => {
  const { maskPhones } = require('./src/lib/mask');
  assert.equal(maskPhones('reply from Asha (+919000000123): hi'), 'reply from Asha (+9190•••••123): hi');
  assert.equal(maskPhones('test send → +6591234567'), 'test send → +6591•••567', 'a 10-digit E.164 number too');
  assert.equal(maskPhones('Recipient 919000000123 not in allowed list'), 'Recipient 9190•••••123 not in allowed list',
    'Meta error text carries bare numbers');
  assert.equal(maskPhones('add WABA_ID=102938475610293 to .env'), 'add WABA_ID=102938475610293 to .env',
    'a 15-digit Meta id is an instruction the operator must be able to copy');
  assert.equal(maskPhones('[131049] failed after 3 tries, ₹0.8631 each'), '[131049] failed after 3 tries, ₹0.8631 each');
  assert.equal(maskPhones('wamid.HBgMOTE5MDAwMDAwMTIzFQIAERgS'), 'wamid.HBgMOTE5MDAwMDAwMTIzFQIAERgS', 'ids are not numbers');
  assert.equal(maskPhones(null), '');
  // Shapes an automated review found leaking through the first version of the pattern.
  for (const [input, digits] of [
    ['wa.me/919000000123', '919000000123'], ['tel:919000000123', '919000000123'],
    ['+91 90000 00123', '9000000123'], ['+1 (860) 555-1234', '8605551234'],
    ['from 65912345 (8-digit)', '65912345'], ['wa_id 49151234567890', '49151234567890'],
    ['dash-separated: 919000000123-x', '919000000123'],
  ]) assert.ok(!maskPhones(input).includes(digits), `masked: ${input} -> ${maskPhones(input)}`);
  assert.equal(maskPhones('PHONE_NUMBER_ID=123456789012345'), 'PHONE_NUMBER_ID=123456789012345', 'a labelled id stays copyable');
  assert.equal(maskPhones('phone number id: 123456789012345'), 'phone number id: 123456789012345');
  assert.equal(maskPhones('app 1234567890123456'), 'app 1234567890123456', '16+ digits are Meta ids, never phone numbers');
});
test('log() masks what it stores, broadcasts and prints — the raw number never leaves the process', () => {
  const { log, S: St } = require('./src/state');
  const out = console.log;
  let printed = '';
  console.log = line => { printed += line; };
  try { log('info', 'reply from Rahul (+919000000777): call me on 9000000777'); }
  finally { console.log = out; }
  const last = St.logs.at(-1).msg;
  assert.doesNotMatch(last, /9000000777/, 'the live log the dashboard shows');
  assert.doesNotMatch(printed, /9000000777/, 'the server log on disk');
  assert.match(last, /\+9190•+777/, 'still enough to tell two people apart');
});

console.log('\nC9/C10/C2 — who did what, sessions that end, a login limiter that cannot be dodged');
testAsync('the audit trail records logins, every state change and every export — with the session, device and IP — and never a secret', async () => {
  const authm = require('./src/middleware/auth');
  authm._reset();
  const savedPw = CFG.appPassword, savedTok = CFG.accessToken;
  CFG.appPassword = 'correct horse battery';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const ua = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';
  const newest = () => testDb.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 1').get();
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const bad = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua },
      body: JSON.stringify({ password: 'wrong' }) });
    assert.equal(bad.status, 401);
    assert.equal(newest().action, 'Failed login', 'a wrong password is evidence worth keeping');
    assert.equal(newest().device, 'Chrome on Android');

    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua },
      body: JSON.stringify({ password: 'correct horse battery' }) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const signedIn = newest();
    assert.equal(signedIn.action, 'Signed in');
    assert.match(signedIn.session, /^S-[0-9a-f]{6}$/, 'a session label that names the device without revealing the token');
    const sess = await (await fetch(`${base}/api/session`, { headers: { cookie } })).json();
    assert.equal(sess.label, signedIn.session, 'the screen can tell the operator which entries are "this device"');

    const before = testDb.prepare('SELECT count(*) n FROM audit_log').get().n;
    await fetch(`${base}/api/state`, { headers: { cookie } });
    assert.equal(testDb.prepare('SELECT count(*) n FROM audit_log').get().n, before, 'an ordinary read is not an event');

    await fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ accessToken: 'EAAsecret-should-never-be-stored', delaySec: 'abc' }) });
    const cfg = newest();
    assert.equal(cfg.action, 'Changed settings');
    assert.equal(cfg.session, signedIn.session, 'attributed to the session that did it');
    assert.doesNotMatch(cfg.detail, /EAAsecret/, 'a token typed into Settings must never be written to the audit table');
    assert.match(cfg.detail, /\[redacted\]/);
    assert.match(cfg.detail, /refused/, 'a refused change is recorded as refused, not as a success');

    await fetch(`${base}/api/contacts/directory/export.csv`, { headers: { cookie } });
    assert.equal(newest().action, 'Downloaded the contact list', 'an export carries the whole list out of the building');

    const listed = await (await fetch(`${base}/api/audit?limit=3`, { headers: { cookie } })).json();
    assert.equal(listed.entries.length, 3);
    assert.equal(listed.entries[0].action, 'Downloaded the contact list', 'newest first');

    await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie } });
    assert.equal(newest().action, 'Signed out');
  } finally { s.close(); CFG.appPassword = savedPw; CFG.accessToken = savedTok; authm._reset(); }
});
test('sessions end after 12 idle hours as well as after 7 days, and a valid use extends only the idle clock', () => {
  const authm = require('./src/middleware/auth');
  const realNow = Date.now;
  const t0 = realNow();
  try {
    Date.now = () => t0;
    const tok = authm.createSession({ ip: '203.0.113.9', device: 'Firefox on Windows' });
    Date.now = () => t0 + authm.SESSION_IDLE_MS - 1000;
    assert.equal(authm.validSession(tok), true, 'used just inside the idle limit');
    Date.now = () => t0 + 2 * authm.SESSION_IDLE_MS - 2000;
    assert.equal(authm.validSession(tok), true, 'each use restarts the idle clock');
    Date.now = () => t0 + 3 * authm.SESSION_IDLE_MS;
    assert.equal(authm.validSession(tok), false, 'a forgotten tab signs itself out');
    Date.now = () => t0;
    const tok2 = authm.createSession();
    for (let h = 11; h < 7 * 24; h += 11) { Date.now = () => t0 + h * 3600 * 1000; authm.validSession(tok2); }
    Date.now = () => t0 + (7 * 24 + 1) * 3600 * 1000;
    assert.equal(authm.validSession(tok2), false, 'constant use still ends at the absolute 7-day limit');
  } finally { Date.now = realNow; }
});
testAsync('a blocked caller costs one audit row; past the server-wide limit strangers share one capped lane, and a browser that signed in before skips it', async () => {
  const authm = require('./src/middleware/auth');
  const devices = require('./src/services/devices');
  authm._reset();
  const savedPw = CFG.appPassword, savedSlow = { ...authm.LOGIN_SLOW };
  CFG.appPassword = 'correct horse battery';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const count = like => testDb.prepare('SELECT count(*) AS n FROM audit_log WHERE action LIKE ?').get(like).n;
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    const login = (pw, ip, cookie) => fetch(`${base}/api/login`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ password: pw }) });
    const before = count('Login blocked%');
    const codes = [];
    for (let i = 0; i < 15; i++) codes.push((await login('wrong', '198.51.100.7')).status);
    assert.deepEqual(codes.slice(10), [429, 429, 429, 429, 429]);
    assert.equal(count('Login blocked%') - before, 1, 'each refused try was a disk write anyone could buy without signing in');

    authm._reset();
    Object.assign(authm.LOGIN_SLOW, { after: 2, delayMs: 150, maxQueue: 2 });
    // The owner signed in once before the flood: that is what makes this browser known.
    const first = await login('correct horse battery', '198.51.100.40');
    const set = first.headers.getSetCookie().find(c => c.startsWith('wa_device='));
    assert.ok(set, 'a correct password gives the browser a device cookie');
    assert.match(set, /Path=\/api\/login/i, 'sent only to the sign-in route, never with every API call');
    assert.match(set, /HttpOnly/i);
    const device = set.split(';')[0];
    const again = await login('correct horse battery', '198.51.100.40', device);
    assert.equal(again.headers.getSetCookie().find(c => c.startsWith('wa_device=')).split(';')[0], device, 'a known browser keeps its cookie');
    assert.equal(devices.knownDevice('A'.repeat(43)), false, 'a made-up cookie is not a known browser');

    await login('wrong', '198.51.100.21');
    await login('wrong', '198.51.100.22');   // the server-wide limit is reached
    const t0 = Date.now();
    const timed = p => p.then(r => ({ status: r.status, ms: Date.now() - t0 }));
    const [owner, ...strangers] = await Promise.all([
      timed(login('correct horse battery', '198.51.100.41', device)),
      ...[1, 2, 3, 4].map(i => timed(login('wrong', `198.51.100.3${i}`))),
    ]);
    assert.equal(owner.status, 200, 'a flood of guesses must never refuse the owner\'s browser — a locked-out owner cannot press Stop');
    assert.ok(owner.ms >= 140, 'and it still waits before the check, so the answer\'s timing names nothing');
    assert.deepEqual(strangers.map(r => r.status).sort(), [401, 401, 429, 429],
      'strangers get maxQueue places in the lane; the rest are refused without the password being checked');
    const checked = strangers.filter(r => r.status === 401).map(r => r.ms).sort((a, b) => a - b);
    assert.ok(checked[0] >= 140 && checked[1] >= 280, `one check per delay across every address, so a botnet cannot outrun it (${checked})`);
  } finally { Object.assign(authm.LOGIN_SLOW, savedSlow); authm._reset(); CFG.appPassword = savedPw; s.close(); }
});
test('an open socket is not use: the minute timer and a reconnect leave the idle clock alone', () => {
  const authm = require('./src/middleware/auth');
  const realNow = Date.now;
  const t0 = realNow();
  try {
    Date.now = () => t0;
    const tok = authm.createSession();
    Date.now = () => t0 + authm.SESSION_IDLE_MS - 1000;
    assert.equal(authm.sessionAlive(tok), true);
    assert.equal(authm._sessions.get(tok).lastSeen, t0, 'checking a socket\'s session must not count as someone at the keyboard');
    Date.now = () => t0 + authm.SESSION_IDLE_MS + 1000;
    assert.equal(authm.sessionAlive(tok), false, 'so a forgotten tab with its socket open still signs out after 12 hours');
    authm.destroySession(tok);
  } finally { Date.now = realNow; }
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'src', 'middleware', 'auth.js'), 'utf8');
  assert.match(src, /socketsBySession\.keys\(\)\]\) if \(!sessionAlive\(token\)\)/, 'the minute timer peeks rather than refreshing every live socket\'s session');
});
test('a request the page makes by itself is checked but not counted as use, so a polling tab still signs out', () => {
  const authm = require('./src/middleware/auth');
  const fs = require('node:fs'), path = require('node:path');
  const savedPw = CFG.appPassword;
  CFG.appPassword = 'correct horse battery';
  const realNow = Date.now;
  const t0 = realNow();
  const call = (tok, background) => {
    let status = 200, passed = false;
    const req = { method: 'GET', ip: '127.0.0.1', socket: {}, headers: { cookie: `wa_session=${tok}`, ...(background ? { 'x-background': '1' } : {}) } };
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    authm.requireAuth(req, res, () => { passed = true; });
    return passed ? 200 : status;
  };
  try {
    Date.now = () => t0;
    const tok = authm.createSession();
    Date.now = () => t0 + authm.SESSION_IDLE_MS - 1000;
    assert.equal(call(tok, true), 200, 'a poll inside the idle limit is answered');
    assert.equal(authm._sessions.get(tok).lastSeen, t0, 'the diagnostics and forwarding polls every 15-20 s kept a forgotten tab signed in for its whole 7 days');
    Date.now = () => t0 + authm.SESSION_IDLE_MS + 1000;
    assert.equal(call(tok, true), 401, 'past it the poll is refused, and the page goes to the sign-in screen');
    const tok2 = authm.createSession();
    Date.now = () => t0 + 2 * authm.SESSION_IDLE_MS;
    assert.equal(call(tok2, false), 200);
    assert.equal(authm._sessions.get(tok2).lastSeen, Date.now(), 'a request someone asked for still counts as use');
    authm.destroySession(tok); authm.destroySession(tok2);
  } finally { Date.now = realNow; CFG.appPassword = savedPw; }
  const read = f => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
  assert.match(read('views/diagnostics.jsx'), /setInterval\(\(\) => load\(true\), 15000\)/, 'the diagnostics poll is marked');
  assert.match(read('views/settings.jsx'), /setInterval\(\(\) => loadFwd\(true\), 20000\)/, 'the forwarding card poll is marked');
  const app = read('app.jsx');
  assert.match(app, /setInterval\(\(\) => loadTemplates\(undefined, undefined, true\), 15000\)/, 'the template review poll is marked');
  assert.match(app, /sock\.on\('templates', \(\) => reloadTmpl\.current\(undefined, undefined, true\)\)/, 'a socket-driven reload is not use either');
  assert.match(app, /sock\.on\('template-events', \(\) => reloadTmplEvt\.current\(true\)\)/);
  assert.match(app, /poll: +p +=> req\(p, \{ headers: \{ 'X-Background': '1' \} \}\)/);
  assert.match(read('views/inbox.jsx'), /api\.poll\(`\/api\/inbox\/\$\{waId\}`\)/, 'an open thread refreshed by each new message is not someone reading it');
  assert.match(read('views/contacts.jsx'), /if \(totalsSeen\.current\) load\(true\)/, 'the contact list reloaded by an opt-out webhook is not use');
  assert.match(read('views/campaign.jsx'), /\(opened\.current \? api\.poll : api\.get\)\('\/api\/campaign\/skips'\)/, 'nor is the skip report a phase change reloads');
  assert.match(read('views/settings.jsx'), /\(countsOpened\.current \? api\.poll : api\.get\)\('\/api\/contacts\/directory\?size=1'\)/);
});
test('signing out closes that session\'s live sockets, and "sign out every other device" leaves only this one', () => {
  const authm = require('./src/middleware/auth');
  const savedPw = CFG.appPassword;
  CFG.appPassword = 'correct horse battery';
  try {
    const mine = authm.createSession(), other = authm.createSession();
    let closed = 0;
    const fakeSocket = tok => ({ handshake: { headers: { cookie: `wa_session=${tok}` } }, on() {}, disconnect() { closed++; } });
    authm.socketAuth(fakeSocket(other), () => {});
    authm.socketAuth(fakeSocket(other), () => {});
    assert.ok(authm.revokeOthers(mine) >= 1, 'every other session in the map is signed out');
    assert.equal(closed, 2, 'a stolen session stops streaming customer messages the moment it is revoked');
    assert.equal(authm.validSession(other), false);
    assert.equal(authm.validSession(mine), true, 'the device that pressed the button stays signed in');
    authm.destroySession(mine);
  } finally { CFG.appPassword = savedPw; }
});
test('the login limiter keys IPv6 callers by /64, and APP_PASSWORD strength is checked', () => {
  const authm = require('./src/middleware/auth');
  assert.equal(authm.callerKey('2001:db8:1:2:aaaa::1'), authm.callerKey('2001:db8:1:2:bbbb::9'),
    'rotating addresses inside one /64 is one caller');
  assert.notEqual(authm.callerKey('2001:db8:1:2::1'), authm.callerKey('2001:db8:1:3::1'));
  assert.equal(authm.callerKey('203.0.113.7'), '203.0.113.7');
  assert.equal(authm.callerKey('2001:db8::1:2:3:4'), authm.callerKey('2001:db8::5:2:3:4'),
    'a shortened address is expanded first: both are in 2001:db8:0:0::/64, not two different callers');
  assert.equal(authm.callerKey('2001:0DB8:0001:0002:0:0:0:1'), authm.callerKey('2001:db8:1:2::9'), 'leading zeros and case do not split one /64');
  assert.equal(authm.callerKey('fe80::1%eth0'), 'fe80:0:0:0::/64', 'a zone id is not part of the address');
  for (const f of ['src/routes/webhook.js', 'src/routes/download.js', 'src/middleware/auth.js']) {
    assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, f), 'utf8'), /require\('\.\.\/lib\/net'\)/,
      `${f} uses the one caller-key rule, not a copy of it`);
  }
  assert.match(authm.passwordWeakness('short'), /at least 12/);
  assert.match(authm.passwordWeakness('passwordpassword'), /commonly guessed/);
  assert.equal(authm.passwordWeakness('tidy-lantern-orbit-mango'), null);
});

console.log('\nCSV formula defusal (C5)');

test('C5: an exported cell that a spreadsheet would run as a formula is defused, server and browser alike', () => {
  const { csvField } = require('./server');
  // A profile name arrives unsanitised over the webhook; leading whitespace must not smuggle the = past the check.
  for (const evil of ['=HYPERLINK("http://x","y")', ' =1+1', '\t=1', '+SUM(1)', '-2+3', '@SUM(A1)'])
    assert.ok(/^"?'/.test(csvField(evil)), `server export must defuse ${JSON.stringify(evil)} — got ${csvField(evil)}`);
  assert.equal(csvField('Asha'), 'Asha', 'an ordinary name is written as it is');

  const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'ui.jsx'), 'utf8');
  const block = /\/\/ <csv-cell>\n([\s\S]*?)\/\/ <\/csv-cell>/.exec(src);
  assert.ok(block, 'ui.jsx keeps csvCell inside the <csv-cell> fence this test reads');
  const csvCell = new Function(`${block[1]}; return csvCell;`)();
  for (const evil of ['=HYPERLINK("http://x","y")', ' =1+1', '\t=1', '+SUM(1)', '-2+3', '@SUM(A1)', '\r=1'])
    assert.ok(csvCell(evil).startsWith(`"'`), `campaign report must defuse ${JSON.stringify(evil)} — got ${csvCell(evil)}`);
  assert.equal(csvCell('+919000000001'), '"+919000000001"', 'a phone number is data, not a formula, and keeps its +');
  assert.equal(csvCell('Rahul "R" Shah'), '"Rahul ""R"" Shah"', 'RFC 4180 quoting still applies');
  assert.ok(!/[\r\n]/.test(csvCell('Asha\nRahul')), 'a newline in a name must not split one contact into two rows');
  assert.equal(csvCell(null), '""', 'an empty cell stays empty');
  assert.equal(csvCell(3), '"3"', 'a count is written as it is');
});

console.log('\nsecurity review follow-ups (masking, audit detail)');

test('masking: separators in any number or arrangement cannot carry seven dialable digits past the masker', () => {
  const { maskPhones } = require('./src/lib/mask');
  const leaks = (input) => {
    const want = input.replace(/\D/g, '');
    const got = maskPhones(input).replace(/[^\d]/g, '');
    for (let i = 0; i + 7 <= want.length; i++) if (got.includes(want.slice(i, i + 7))) return true;
    return false;
  };
  for (const input of ['+91 - 90000 00123', '+ 91 90000 00123', '+91  90000--00123', '90000 00123', '98765-43210',
                       '(987) 654-3210', 'call 91 90000 00123 now'])
    assert.ok(!leaks(input), `"${input}" must not leave seven of its digits readable — got "${maskPhones(input)}"`);
  // What the log needs to stay useful: addresses, timestamps and the ids an operator copies into .env.
  for (const keep of ['failed login from 192.168.100.200', '2026-12-07T18:01:00.000Z', '2026-12-07 23:31', 'WABA ID resolved: 102938475610293',
                      'webhook for another phone number ignored (account 102938475610293)'])
    assert.equal(maskPhones(keep), keep, `"${keep}" carries no customer number and must stay readable`);
  assert.ok(leaks('x') === false && !maskPhones('wa id 919000000123').includes('919000000123'),
    'a bare "id" label is not an exemption: "wa id <number>" is a customer');
  for (const t of ['account holder 919000000123', 'account 919000000123', 'app id: 919000000123'])
    assert.ok(!maskPhones(t).includes('919000000123'), `"${t}": a label exempts only a Meta-length id (14+ digits), never a phone`);
});

test('audit detail: always valid JSON, customer numbers masked, free text and bulk lists summarised', () => {
  const audit = require('./src/services/audit');
  const { db } = require('./src/lib/db');
  const before = db.prepare('SELECT max(id) AS m FROM audit_log').get().m || 0;
  try {
    audit.record({ actor: { label: 'S-test01', ip: '127.0.0.1', device: 'test' }, action: 'Replied to a customer',
      target: '/inbox/919000000123/reply', status: 200,
      detail: { input: { text: 'Hello Asha, your order 919000000555 is ready'.repeat(20),
                         numbers: Array.from({ length: 50 }, (_, i) => `9190000${String(i).padStart(5, '0')}`),
                         forwardTo: '919000000777', note: 'x'.repeat(5000), a: 'y'.repeat(119), b: 'z'.repeat(119),
                         c: 'w'.repeat(119), d: 'v'.repeat(119), e: 'u'.repeat(119), f: 't'.repeat(119) } } });
    const rows = audit.list({ limit: 5 }).filter(r => r.id > before);
    assert.equal(rows.length, 1, 'the entry was written');
    const r = rows[0];
    assert.equal(typeof r.detail, 'object', 'an oversized detail is still parseable — the Activity list must not throw');
    const raw = JSON.stringify(r.detail) + r.target;
    for (const n of ['919000000123', '919000000555', '919000000777', '919000000001'])
      assert.ok(!raw.includes(n), `${n} must not sit in the audit trail in full for a year`);
    assert.equal(r.detail.truncated, true, 'an oversized detail says it was cut');
    audit.record({ actor: {}, action: 'small', detail: { input: { text: 'Hi Asha', numbers: Array.from({ length: 50 }, (_, i) => i) } } });
    const small = audit.list({ limit: 5 }).find(x => x.action === 'small').detail.input;
    assert.equal(small.text, '[7 characters]', 'message text is summarised: the messages table already holds it');
    assert.equal(small.numbers.length, 6, 'a bulk list keeps five examples and a count');
    assert.match(small.numbers[5], /50 in all/, 'the count says how many there were');
    // A broken row (written before this fix) must not take the whole list down.
    db.prepare(`INSERT INTO audit_log (at, action, detail) VALUES (?, 'legacy', '{"cut off')`).run(Date.now());
    const again = audit.list({ limit: 5 }).find(x => x.action === 'legacy');
    assert.ok(again && again.detail && typeof again.detail === 'object', 'an unparseable stored detail is returned as raw text, not thrown');
  } finally {
    db.prepare('DELETE FROM audit_log WHERE id > ?').run(before);
  }
});

console.log('\nMeta platform: portfolio messaging limit (v24+)');

testAsync('the messaging limit is read from the portfolio field on v24+, and the deprecated field only on older versions', async () => {
  const { fetchAccountInfo, apiVersionWarning } = require('./src/services/graph');
  const saved = { fetch: global.fetch, v: CFG.apiVersion, token: CFG.accessToken, phone: CFG.phoneNumberId };
  CFG.accessToken = 'test-token'; CFG.phoneNumberId = 'test-phone';
  const asked = [];
  try {
    global.fetch = async url => {
      asked.push(decodeURIComponent(String(url)));
      return { json: async () => ({ quality_rating: 'GREEN', whatsapp_business_manager_messaging_limit: 'TIER_2K', messaging_limit_tier: 'TIER_1K' }) };
    };
    CFG.apiVersion = 'v24.0';
    const now = await fetchAccountInfo();
    assert.ok(asked[0].includes('whatsapp_business_manager_messaging_limit') && !asked[0].includes('messaging_limit_tier'),
      'v24+ asks for the portfolio field: messaging_limit_tier is deprecated and limits are portfolio-wide now');
    assert.equal(now.tier, 'TIER_2K'); assert.equal(now.tierCap, 2000, 'the first step above 250 is 2,000 since Oct 2025');
    assert.equal(now.limitScope, 'portfolio', 'the screen can say the limit is shared by every number in the portfolio');

    asked.length = 0; CFG.apiVersion = 'v23.0';
    const old = await fetchAccountInfo();
    assert.ok(asked[0].includes('messaging_limit_tier') && !asked[0].includes('whatsapp_business_manager'),
      'an older pinned version must not ask for a field it does not have — Graph fails the whole read, rating included');
    assert.equal(old.tierCap, 1000);

    assert.equal(apiVersionWarning('v24.0'), null); assert.equal(apiVersionWarning('v27.0'), null);
    assert.match(apiVersionWarning('v23.0') || '', /v24/, 'an operator pinned below v24 is told why and what to set');
    assert.match(apiVersionWarning('latest') || '', /API_VERSION/, 'a value that is not a version is named, not guessed at');
    assert.equal(require('./src/config').CFG.apiVersion !== undefined, true);
  } finally {
    global.fetch = saved.fetch; CFG.apiVersion = saved.v; CFG.accessToken = saved.token; CFG.phoneNumberId = saved.phone;
  }
});

test('the shipped API version is one where the portfolio limit field exists', () => {
  const src = fsx.readFileSync(pathx.join(__dirname, 'src', 'config.js'), 'utf8');
  const v = /API_VERSION\s*\|\|\s*'v(\d+)\.0'/.exec(src);
  assert.ok(v && Number(v[1]) >= 24, 'the default must be v24.0 or newer — v23 lacks the field and expires 8 Oct 2027');
  assert.equal(v[1], '27', 'the default is v27.0, the newest version checked against Meta changelogs; bump it here and in README together');
});

testAsync('business_capability_update and the new quality-webhook field are read for our account only', async () => {
  const { setIO } = require('./src/state');
  const { processEnvelope } = require('./src/services/ingest');
  const listening = async fn => {
    const heard = [];
    setIO({ emit: (event, payload) => heard.push({ event, payload }) });
    try { await fn(); } finally { setIO(require('./server').io); }
    return heard;
  };
  const saved = { fetch: global.fetch, waba: CFG.wabaId };
  global.fetch = async () => ({ json: async () => ({}) });
  try {
    CFG.wabaId = '102938475610293';
    const env = (field, value, id = '102938475610293') => ({ object: 'whatsapp_business_account', entry: [{ id, changes: [{ field, value }] }] });
    const heard = await listening(async () => {
      processEnvelope(env('business_capability_update', { max_daily_conversations_per_business: 10000, max_phone_numbers_per_business: 2 }));
      processEnvelope(env('business_capability_update', { max_daily_conversations_per_business: 100000 }, '999999999999999'));
      processEnvelope(env('phone_number_quality_update', { event: 'UPGRADE', max_daily_conversations_per_business: 'UNLIMITED', current_limit: 'TIER_10K' }));
      await new Promise(r => setImmediate(r));
    });
    const msgs = heard.filter(h => h.event === 'log').map(h => h.payload.msg);
    assert.ok(msgs.some(m => /messaging limit/i.test(m) && /10,000/.test(m)), 'the new portfolio limit is said in the log');
    assert.equal(msgs.filter(m => /messaging limit is now/i.test(m)).length, 1, "another business's capability update is not ours to report");
    assert.ok(msgs.some(m => /unlimited/i.test(m)), 'the quality webhook reports the portfolio limit, not the retiring current_limit');
  } finally { global.fetch = saved.fetch; CFG.wabaId = saved.waba; }
});

console.log('\nB9 — clamd answering mid-stream');

testAsync('B9: clamd refusing a large file mid-stream reads as oversize, not as the scanner being down', async () => {
  const net = require('node:net');
  const { scanBuffer } = require('./src/lib/clamav');
  const { CLAMAV } = require('./src/config');
  let pingAnswers = true;
  // Like real clamd: past StreamMaxLength it answers at once and hangs up while the client is still writing.
  const srv = net.createServer(sock => {
    let got = 0, answered = false, head = '';
    sock.on('error', () => {});
    sock.on('data', d => {
      head += head.length < 16 ? d.toString('latin1', 0, 16) : '';
      if (head.startsWith('zPING')) { if (pingAnswers) sock.end('PONG\0'); else sock.destroy(); return; }
      got += d.length;
      if (!answered && got > 256 * 1024) {
        answered = true;
        sock.write('INSTREAM size limit exceeded. ERROR\0', () => sock.destroy());
      }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const saved = CLAMAV.address;
  CLAMAV.address = `127.0.0.1:${srv.address().port}`;
  try {
    for (let i = 0; i < 5; i++) {
      const r = await scanBuffer(Buffer.alloc(30 * 1024 * 1024, 7));
      assert.equal(r.status, 'oversize',
        `a 30 MB video must be "too big to scan", not "scanner down" — got ${r.status}: ${r.signature}`);
    }
    pingAnswers = false;
    const down = await scanBuffer(Buffer.alloc(30 * 1024 * 1024, 7));
    assert.ok(down.status === 'error' || down.status === 'oversize' && /size limit/.test(down.signature),
      `a clamd that hangs up and then will not answer PING is down, unless it said "size limit" first — got ${down.status}`);
    const small = await scanBuffer(Buffer.alloc(1024, 7));
    assert.notEqual(small.status, 'oversize', 'a small file is never called oversize because the daemon hung up');
  } finally { CLAMAV.address = saved; await new Promise(r => srv.close(r)); }
});

console.log('\nB14 — media lookups use an index');

test('B14: an inbox page and the shared-file check seek media by index, not by scanning every file ever received', () => {
  const { openDb } = require('./src/lib/db');
  const d = openDb(':memory:');
  const plan = sql => d.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail).join(' | ');
  const { PAGE_SQL } = require('./src/services/inbox');
  const { SIBLING_SQL } = require('./src/services/media');
  const page = plan(PAGE_SQL);
  assert.match(page, /md USING (COVERING )?INDEX idx_media_wamid/, `every row of an inbox page joins media on wamid — got: ${page}`);
  assert.doesNotMatch(page, /SCAN md\b/, 'a scan here is the whole media table once per message on the page');
  const sib = plan(SIBLING_SQL);
  assert.match(sib, /USING (COVERING )?INDEX idx_media_path/, `Discard and every sweep ask whether a file is shared — got: ${sib}`);
});

console.log('\nB2 — inbound content is kept, shown and searchable');

test('B2: describe() writes what the customer actually sent, for every inbound shape Meta documents', () => {
  const { describe } = require('./src/services/inbox');
  assert.equal(describe({ type: 'image', image: { id: 'm1', caption: 'Rate for this tile?' } }), 'Rate for this tile?',
    'a caption is the customer\'s words — it was replaced by "[image]"');
  assert.equal(describe({ type: 'image', image: { id: 'm1' } }), '[image]', 'no caption keeps the placeholder the list preview relabels');
  const loc = describe({ type: 'location', location: { latitude: 19.07, longitude: 72.87, name: 'Asha Tiles', address: 'MG Road, Pune' } });
  assert.match(loc, /Asha Tiles/); assert.match(loc, /MG Road, Pune/);
  assert.match(loc, /maps\.google\.com\/\?q=19\.07,72\.87/, 'a location is somewhere you can open, not "Shared a location."');
  const card = describe({ type: 'contacts', contacts: [{ name: { formatted_name: 'Rahul Shah' }, phones: [{ phone: '+91 90000 00001', wa_id: '919000000001' }] }] });
  assert.match(card, /Rahul Shah/); assert.match(card, /\+91 90000 00001/, 'a shared contact keeps the number they shared');
  const order = describe({ type: 'order', order: { catalog_id: 'c1', text: 'Deliver Monday', product_items: [
    { product_retailer_id: 'TILE-60', quantity: 2, item_price: 450, currency: 'INR' },
    { product_retailer_id: 'GROUT-5', quantity: 1, item_price: 120.5, currency: 'INR' }] } });
  assert.match(order, /TILE-60/); assert.match(order, /2 ×/); assert.match(order, /450/); assert.match(order, /INR/);
  assert.match(order, /Deliver Monday/, 'the note on an order is the customer talking');
  const form = describe({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { name: 'flow', body: 'Sent',
    response_json: JSON.stringify({ flow_token: 'secret-ish', city: 'Pune', qty: 40 }) } } });
  assert.match(form, /city: Pune/); assert.match(form, /qty: 40/);
  assert.doesNotMatch(form, /secret-ish/, 'the flow token is plumbing, not an answer');
  const ad = describe({ type: 'text', text: { body: 'Is this in stock?' }, referral: { headline: 'Winter sale', source_url: 'https://fb.me/x' } });
  assert.match(ad, /^Is this in stock\?/); assert.match(ad, /Winter sale/, 'which ad brought them in is worth knowing before replying');
  assert.match(describe({ type: 'text', text: { body: 'see this' }, context: { forwarded: true } }), /Forwarded/);
  assert.match(describe({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'a', title: 'Tiles', description: 'Floor' } } }), /Tiles/);
  assert.equal(describe({ type: 'unsupported' }), '[unsupported]', 'unsupported keeps its placeholder; the inbox explains it');
});

test('B2: a shared location is found by searching its address; old placeholder rows are rebuilt from the stored envelope once', () => {
  const inbox = require('./src/services/inbox');
  const { redescribeInbound, REDESCRIBE_NAME } = require('./src/services/repair');
  const WA = '919000000871';
  inbox.recordInbound({ id: 'wamid.B2-LOC', from: WA, timestamp: '1700000000', type: 'location',
    location: { latitude: 18.5, longitude: 73.8, name: 'Marco Hardware', address: 'Kothrud, Pune' } }, 'Marco', WA);
  const hit = inbox.search('Kothrud').messages.find(m => m.id === 'wamid.B2-LOC');
  assert.ok(hit, 'searching the address finds the message — a "[location]" body could never be found');

  const raw = { id: 'wamid.B2-OLD', from: WA, timestamp: '1700000100', type: 'order',
    order: { catalog_id: 'c', product_items: [{ product_retailer_id: 'SKU-77', quantity: 3, item_price: 10, currency: 'INR' }] } };
  testDb.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, raw, at) VALUES (?, ?, 'in', 'order', '[order]', ?, ?)")
    .run(raw.id, WA, JSON.stringify(raw), 1700000100000);
  testDb.prepare('DELETE FROM repairs WHERE name = ?').run(REDESCRIBE_NAME);
  try {
    const r = redescribeInbound();
    assert.ok(r.changed >= 1, 'the old row is rebuilt from its own envelope');
    assert.match(testDb.prepare("SELECT body FROM messages WHERE wamid = 'wamid.B2-OLD'").get().body, /SKU-77/);
    assert.equal(redescribeInbound().skipped, true, 'and it runs once — the repairs marker says so');
  } finally {
    testDb.prepare("DELETE FROM messages WHERE wamid IN ('wamid.B2-LOC', 'wamid.B2-OLD')").run();
  }
});

test('B2: the inbox shows a generic note only for a bare placeholder, never in place of real content', () => {
  const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'views', 'inbox.jsx'), 'utf8');
  assert.match(src, /TYPE_NOTE\[m\.type\] && m\.text === `\[\$\{m\.type\}\]`/,
    'a location, order or "changed their number" line is content; the note is only for a row with nothing else to show');
});

console.log('\nper-business settings from .env (one server per business)');
{
  const fs = require('fs');
  const LOCALE_KEYS = ['TZ_OFFSET', 'TZ_LABEL', 'DEFAULT_COUNTRY_CODE', 'QUIET_START', 'QUIET_END'];
  // Re-requires config (and anything named) under a modified environment, then puts the live modules back.
  const freshWith = (env, ...mods) => {
    const ids = ['./src/config', ...mods].map(m => require.resolve(m));
    const held = ids.map(id => require.cache[id]);
    const saved = {};
    // Blank rather than deleted: dotenv never overwrites a key that is present, so a local .env cannot leak in.
    for (const k of LOCALE_KEYS) { saved[k] = process.env[k]; process.env[k] = ''; }
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    ids.forEach(id => delete require.cache[id]);
    try { return ids.map(id => require(id)); }
    finally {
      for (const k of LOCALE_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      ids.forEach((id, i) => { require.cache[id] = held[i]; });
    }
  };
  const localeOf = env => { const { LOCALE } = freshWith(env)[0]; const { warnings, ...rest } = LOCALE; return { ...rest, warnings }; };

  test('unset, every setting is today\'s India behaviour', () => {
    assert.deepEqual(localeOf({}), { tzOffsetMs: 19800000, tzLabel: 'IST', countryCode: '91', quietStart: 23, quietEnd: 5, warnings: [] },
      'an existing deployment upgrades without a single .env change and nothing moves');
  });

  test('a business elsewhere sets its own clock, night and country', () => {
    assert.deepEqual(localeOf({ TZ_OFFSET: '+04:00', TZ_LABEL: 'GST', DEFAULT_COUNTRY_CODE: '971', QUIET_START: '22', QUIET_END: '7' }),
      { tzOffsetMs: 4 * 3600000, tzLabel: 'GST', countryCode: '971', quietStart: 22, quietEnd: 7, warnings: [] });
    const west = localeOf({ TZ_OFFSET: '-03:30' });
    assert.equal(west.tzOffsetMs, -3.5 * 3600000);
    assert.equal(west.tzLabel, 'UTC-03:30', 'with no label of its own, a non-IST offset names itself rather than claiming IST');
    assert.equal(localeOf({ DEFAULT_COUNTRY_CODE: 'none' }).countryCode, null, 'none switches every country guess off');
  });

  test('a setting that does not parse falls back to the default and is named at boot', () => {
    const l = localeOf({ TZ_OFFSET: 'Asia/Dubai', TZ_LABEL: '<b>x</b>', DEFAULT_COUNTRY_CODE: '+0', QUIET_START: '25', QUIET_END: 'x' });
    assert.deepEqual([l.tzOffsetMs, l.tzLabel, l.countryCode, l.quietStart, l.quietEnd], [19800000, 'IST', '91', 23, 5],
      'a typo must not silently move the night or the country every number is guessed into');
    for (const k of LOCALE_KEYS) assert.ok(l.warnings.some(w => w.includes(k)), `${k}: a refused value is said out loud, not swallowed`);
    assert.equal(localeOf({ TZ_OFFSET: '+15:00' }).tzOffsetMs, 19800000, 'no zone on Earth is UTC+15');
  });

  test('files customers send: fetched on request and kept 90 days, unless the settings say otherwise', () => {
    const of = env => { const { autosave, retentionDays, warnings } = require('./src/config').parseKeeping(env); return [autosave, retentionDays, warnings.length]; };
    assert.deepEqual(of({}), [false, 90, 0], 'an existing install upgrades and nothing changes');
    assert.deepEqual(of({ WA_MEDIA_AUTOSAVE: ' On ', WA_MEDIA_RETENTION_DAYS: 'Forever' }), [true, Infinity, 0]);
    assert.deepEqual(of({ WA_MEDIA_AUTOSAVE: 'off', WA_MEDIA_RETENTION_DAYS: '30' }), [false, 30, 0]);
    assert.deepEqual(of({ WA_MEDIA_AUTOSAVE: 'sure', WA_MEDIA_RETENTION_DAYS: 'for ever' }), [false, 90, 2],
      'a misspelt one is named at boot: found out after 90 days, the files are gone');
  });

  test('the day, the night and every stamp follow TZ_OFFSET and the quiet hours', () => {
    const [, s] = freshWith({ TZ_OFFSET: '+04:00', TZ_LABEL: 'GST', QUIET_START: '22', QUIET_END: '7' }, './src/lib/schedule');
    const at = Date.UTC(2026, 11, 8, 19, 0);                     // Tue 8 Dec, 11:00 pm at UTC+4
    assert.equal(s.startOfIstDay(at), Date.UTC(2026, 11, 7, 20, 0), 'today starts at the business\'s midnight');
    assert.equal(s.deferPastQuietHours(at), Date.UTC(2026, 11, 9, 3, 0), '11 pm is inside 22–07, so the send waits for 7:00 am there');
    assert.equal(s.deferPastQuietHours(Date.UTC(2026, 11, 8, 12, 0)), Date.UTC(2026, 11, 8, 12, 0), '4 pm local is daytime');
    assert.equal(s.istDateTime(at), 'Tue 8 Dec, 11:00 pm');
    assert.equal(s.quietSentence(), 'between 7:00 am and 10:00 pm GST');
    const live = require('./src/lib/schedule');
    assert.equal(live.quietSentence(), 'between 5:00 am and 11:00 pm IST', 'the shipped sentence, unchanged');
    assert.deepEqual({ ...live.QUIET_WINDOW }, { start: 23, end: 5, resumeAt: 5 });
  });

  test('day keys, log clocks and plain dates follow TZ_OFFSET too', () => {
    const [, s] = freshWith({ TZ_OFFSET: '+04:00' }, './src/lib/schedule');
    const late = Date.UTC(2026, 11, 8, 20, 30, 5);               // Wed 9 Dec, 00:30:05 at UTC+4
    assert.equal(s.istDayKey(late), '2026-12-09', 'the warm-up day and the export filenames roll over at the business\'s midnight');
    assert.equal(s.istClock24(late), '00:30:05');
    assert.equal(s.istDate(late), '9 Dec 2026');
    const { todayKey } = require('./src/state');
    assert.equal(todayKey(), require('./src/lib/schedule').istDayKey(Date.now()), 'todayKey is the business\'s day, not a named zone');
  });

  test('no file names a time zone: the business\'s clock comes from TZ_OFFSET alone', () => {
    const pathx = require('path');
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? (e.name === 'vendor' ? [] : walk(pathx.join(d, e.name))) : [pathx.join(d, e.name)]);
    const named = [...walk(pathx.join(__dirname, 'src')), ...walk(pathx.join(__dirname, 'public'))]
      .filter(f => /\.(js|jsx)$/.test(f) && /timeZone:|Asia\/Kolkata|'\+5 hours'|'\+30 minutes'/.test(fs.readFileSync(f, 'utf8')))
      .map(f => pathx.relative(__dirname, f));
    assert.deepEqual(named, [], 'a hard-coded zone keeps that screen on India time when the business is elsewhere');
  });

  test('the warm-up\'s sending days in SQL use the same clock as todayKey', () => {
    const [, s] = freshWith({ TZ_OFFSET: '-05:00' }, './src/lib/schedule');
    const late = Date.UTC(2026, 11, 9, 2, 30);                    // Tue 8 Dec, 21:30 at UTC-5
    const day = testDb.prepare("SELECT date(? / 1000, 'unixepoch', ?) AS d").get(late, s.sqlDayShift()).d;
    assert.equal(day, s.istDayKey(late), 'reconcileWarmupDays merges these days with W.days, so both must roll over at the business\'s midnight');
    assert.equal(day, '2026-12-08');
    const ist = require('./src/lib/schedule');
    assert.equal(testDb.prepare("SELECT date(? / 1000, 'unixepoch', ?) AS d").get(late, ist.sqlDayShift()).d, ist.istDayKey(late));
  });

  test('DEFAULT_COUNTRY_CODE drives the guess, and India\'s own number rules stay India\'s', () => {
    const { normalize } = require('./src/lib/phone');
    assert.equal(normalize('9000000001', '91').d, '919000000001', 'India: unchanged');
    const uae = normalize('050 123 4567', '971');
    assert.deepEqual([uae.d, uae.guessed], ['971501234567', true], 'a trunk zero is replaced by the business\'s own code, and counted as a guess');
    assert.deepEqual([normalize('+971 50 123 4567', '971').d, normalize('+971 50 123 4567', '971').guessed], ['971501234567', false]);
    assert.equal(normalize('9000000001', '971'), null,
      'ten bare digits are an Indian mobile only in India; elsewhere they are refused rather than dialled as some stranger\'s');
    assert.equal(normalize('+9000000001', '971').shortPlus, false, 'the missing-91 warning is India\'s alone');
    assert.equal(normalize('050 123 4567', null), null, 'with guessing off, a national number is refused, never assumed');
    assert.equal(normalize('447700900123', null).d, '447700900123', 'a full international number still reads as written');
  });

  test('/locale.js hands the browser the clock the server keeps, and nothing else', async () => {
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`http://127.0.0.1:${s.address().port}/locale.js`);
      assert.equal(r.status, 200, 'the login screen needs it too, so it sits outside the password gate');
      assert.match(r.headers.get('content-type'), /javascript/);
      const body = await r.text();
      const m = /^window\.WA_LOCALE = (\{.*\});$/m.exec(body);
      assert.ok(m, body);
      assert.deepEqual(Object.keys(JSON.parse(m[1])).sort(), ['countryCode', 'quietEnd', 'quietStart', 'tzLabel', 'tzOffsetMs'],
        'public, so it carries the five display settings and never a token or an id');
    } finally { s.close(); }
  });

  test('the browser date block reads the configured offset and agrees with the server under it', () => {
    const src = fs.readFileSync(require('path').join(__dirname, 'public', 'ui.jsx'), 'utf8');
    const block = /\/\/ <ist-dates>\n([\s\S]*?)\/\/ <\/ist-dates>/.exec(src)[1];
    const { stampIST } = new Function('window', `${block}; return { stampIST };`)({ WA_LOCALE: { tzOffsetMs: 4 * 3600000 } });
    const [, s] = freshWith({ TZ_OFFSET: '+04:00' }, './src/lib/schedule');
    const at = Date.UTC(2026, 11, 8, 19, 0);
    assert.equal(stampIST(at), s.istDateTime(at), 'the screen and the server name a moment the same way in any zone');
  });
}

console.log('\nC8 — a customer\'s words stay in the inbox, never in the log');
test('an inbound message is logged by type and size, never by its text', () => {
  const before = logMark();
  recordInbound({ id: `mid.c8.${Date.now()}`, from: '919000000881', timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text', text: { body: 'my card PIN is 4242, please call' } }, 'Sarah');
  const line = logsAfter(before).map(l => l.msg).find(m => /reply from Sarah/.test(m));
  assert.ok(line, 'the arrival is still logged, so an operator watching the live log sees it');
  assert.ok(!/PIN|4242|please call/.test(line), `the log reaches every open dashboard and the server journal: ${line}`);
  assert.match(line, /text, 32 characters/, 'what arrived and how much, so the line is still useful');
});

console.log('\nC14 — a stored path never reads outside its folder');
{
  const pathMod = require('path');
  const fs = require('fs');
  const { UPLOAD_DIR, MEDIA_DIR } = require('./src/config');
  const { ensureMediaId } = require('./src/services/media');
  // One real file per store, one level ABOVE it, so existsSync alone would happily serve it.
  const secretOf = dir => {
    const f = pathMod.join(dir, '..', `c14-secret-${pathMod.basename(dir)}.txt`);
    fs.writeFileSync(f, 'outside the store');
    return f;
  };
  const upSecret = secretOf(UPLOAD_DIR);
  const inSecret = secretOf(MEDIA_DIR);
  const escape = (dir, f) => pathMod.relative(dir, f);

  const assetId = Number(testDb.prepare(`INSERT INTO media_assets (sha256, path, filename, mime_type, file_size, kind, uploaded_at)
    VALUES (?, ?, 'list.pdf', 'application/pdf', 17, 'document', ?)`)
    .run(`c14-${Date.now()}`, escape(UPLOAD_DIR, upSecret), Date.now()).lastInsertRowid);
  const mediaId = `mid.c14.${Date.now()}`;
  testDb.prepare(`INSERT INTO media (media_id, wamid, mime_type, filename, file_size, path, downloaded_at, scan_status, risk)
    VALUES (?, ?, 'image/jpeg', 'x.jpg', 17, ?, ?, 'clean', 'safe')`)
    .run(mediaId, `wamid.c14.${Date.now()}`, escape(MEDIA_DIR, inSecret), Date.now());

  testAsync('the asset and inbound streams refuse a path that escapes their folder', async () => {
    const a = express();
    a.use('/api', require('./src/routes/media'));
    const s = http.createServer(a);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      for (const url of [`/api/media/asset/${assetId}`, `/api/media/inbound/${mediaId}`]) {
        const r = await fetch(base + url);
        const body = await r.text();
        assert.notEqual(r.status, 200, `${url}: a row whose path climbs out of its store must not be served`);
        assert.ok(!body.includes('outside the store'), `${url}: not one byte of the outside file may leave the server`);
      }
    } finally { s.close(); }
  });

  testAsync('a send refuses an asset whose path escapes the upload folder, before any network call', async () => {
    let called = false;
    const real = global.fetch;
    global.fetch = async () => { called = true; throw new Error('no network in this test'); };
    try {
      const r = await ensureMediaId(assetId);
      assert.equal(r.ok, false, 'the bytes outside UPLOAD_DIR must never be uploaded to Meta');
    } finally { global.fetch = real; }
    assert.equal(called, false, 'the refusal comes before any request leaves the server');
  });

  process.on('exit', () => { for (const f of [upSecret, inSecret]) try { fs.unlinkSync(f); } catch {} });
}

console.log('\nsecurity headers');
testAsync('the SPA shell and an API response both carry the baseline hardening headers', async () => {
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, r));
  try {
    const base = `http://127.0.0.1:${s.address().port}`;
    for (const path of ['/', '/api/session']) {
      const r = await fetch(`${base}${path}`);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN',
        `${path}: DENY would blank the same-origin PDF <object> preview in views/inbox.jsx`);
      assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'self'/,
        `${path}: 'none' would break that same PDF preview`);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff',
        `${path}: without it a browser can sniff a response into something it will render`);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer',
        `${path}: the URL (which can carry a session-adjacent path) must not leak to a third party via Referer`);
    }
  } finally { s.close(); }
});

console.log('\nmedia routes');
{
  // Mirrors startWebhookServer: mount the real router on a bare app so the
  // handlers are exercised without session plumbing. The auth gate itself is
  // asserted separately below, against the real app.
  function startMediaServer() {
    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/media'));
    const s = http.createServer(a);
    return new Promise(r => s.listen(0, () => r(s)));
  }

  testAsync('upload → list → download returns the same bytes', async () => {
    const server = await startMediaServer();
    try {
      const port = server.address().port;
      const bytes = Buffer.from(`%PDF route test ${Date.now()}`);
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'application/pdf' }), 'catalogue.pdf');

      const up = await (await fetch(`http://127.0.0.1:${port}/api/media/upload`,
        { method: 'POST', body: form })).json();
      assert.equal(up.ok, true, up.error);
      assert.equal(up.asset.filename, 'catalogue.pdf');

      const list = await (await fetch(`http://127.0.0.1:${port}/api/media`)).json();
      assert.ok(list.assets.some(a => a.id === up.asset.id), 'the new asset must appear in the library');

      const dl = await fetch(`http://127.0.0.1:${port}/api/media/asset/${up.asset.id}`);
      assert.equal(dl.status, 200);
      assert.equal(dl.headers.get('x-content-type-options'), 'nosniff',
        'an operator upload is served with the inbound route\'s hardening, not a bare stream');
      assert.match(dl.headers.get('content-security-policy'), /sandbox/,
        'the same sandboxed CSP the inbound route sends, in case a browser is ever handed this to render');
      assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), bytes.toString());
    } finally { server.close(); }
  });

  testAsync('an unknown asset id is a 404, not a crash', async () => {
    const server = await startMediaServer();
    try {
      const port = server.address().port;
      const r = await fetch(`http://127.0.0.1:${port}/api/media/asset/99999999`);
      assert.equal(r.status, 404);
    } finally { server.close(); }
  });

  // This route used to percent-encode INSIDE a quoted filename, where some
  // browsers decode escapes and others keep them: "Price list.pdf" saved as
  // "Price%20list.pdf". The plain filename= has to read as-is, and RFC 5987's
  // filename*= is the only portable carrier for a name that is not ASCII.
  testAsync('an asset named with spaces or non-ASCII gets an RFC 5987 header, never %20 in the plain filename', async () => {
    const server = await startMediaServer();
    try {
      const port = server.address().port;
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(`%PDF rfc5987 ${Date.now()}`)], { type: 'application/pdf' }), 'Price list.pdf');
      const up = await (await fetch(`http://127.0.0.1:${port}/api/media/upload`,
        { method: 'POST', body: form })).json();
      assert.equal(up.ok, true, up.error);

      const spaced = await fetch(`http://127.0.0.1:${port}/api/media/asset/${up.asset.id}`);
      assert.equal(spaced.headers.get('content-disposition'),
        `inline; filename="Price list.pdf"; filename*=UTF-8''Price%20list.pdf`,
        'a space must reach the browser as a space, and inline stays: the composer previews images in an <img>');

      // A non-ASCII name arrives through a rename on the Storage page, which
      // is a real path to one and does not depend on how a browser encoded
      // the multipart upload.
      const renamed = renameAsset(up.asset.id, 'Liste de prix — été.pdf');
      assert.equal(renamed.ok, true, renamed.error);
      const cd = (await fetch(`http://127.0.0.1:${port}/api/media/asset/${up.asset.id}`))
        .headers.get('content-disposition');
      assert.match(cd, /^inline; /);
      const star = cd.match(/filename\*=UTF-8''([^;]+)$/);
      assert.ok(star, `filename*= is the only portable carrier for a non-ASCII name — got: ${cd}`);
      assert.equal(decodeURIComponent(star[1]), 'Liste de prix — été.pdf',
        'the encoded form must decode back to exactly the name the operator chose');
      const quoted = cd.match(/filename="([^"]*)"/)[1];
      assert.doesNotMatch(quoted, /%[0-9A-F]{2}/i,
        'an escape inside the quoted filename can be saved literally — that was the bug');
      assert.match(quoted, /^[\x20-\x7e]+$/, 'the plain fallback must be printable ASCII to be a legal header at all');
    } finally { server.close(); }
  });

  // The file can vanish between the route's existence check and the read — the
  // hourly sweep or a Discard. A read stream's 'error' with nobody listening is
  // an uncaught exception, and that took the whole server down over one download.
  testAsync('a file that vanishes mid-download fails that download, not the server', async () => {
    const server = await startMediaServer();
    const realCreate = fsx.createReadStream;
    try {
      const port = server.address().port;
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(`%PDF vanish ${Date.now()}`)], { type: 'application/pdf' }), 'vanish.pdf');
      const up = await (await fetch(`http://127.0.0.1:${port}/api/media/upload`,
        { method: 'POST', body: form })).json();
      assert.equal(up.ok, true, up.error);

      fsx.createReadStream = () => new (require('stream').Readable)({
        read() { this.destroy(Object.assign(new Error('gone'), { code: 'ENOENT' })); },
      });
      await fetch(`http://127.0.0.1:${port}/api/media/asset/${up.asset.id}`)
        .then(r => r.arrayBuffer()).catch(() => null);
      fsx.createReadStream = realCreate;

      const again = await fetch(`http://127.0.0.1:${port}/api/media/asset/${up.asset.id}`);
      assert.equal(again.status, 200, 'the server must still be answering after one download failed');
    } finally { fsx.createReadStream = realCreate; server.close(); }
  });

  // uploads/ is never served statically. Anyone who could guess a hash would
  // otherwise be able to read customer-facing business documents.
  //
  // Both halves matter. The 401 alone would pass even if the router were never
  // mounted — requireAuth rejects every /api path before routing — so the
  // signed-in 200 is what proves the route exists AND sits below the gate.
  testAsync('the media library is mounted below the password gate', async () => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const anon = await fetch(`${base}/api/media`);
      assert.equal(anon.status, 401, 'GET /api/media must require a session');

      const signedIn = await fetch(`${base}/api/media`,
        { headers: { cookie: `wa_session=${createSession()}` } });
      assert.equal(signedIn.status, 200, 'a signed-in caller must reach the media router');
      assert.ok(Array.isArray((await signedIn.json()).assets));
    } finally { s.close(); CFG.appPassword = savedPw; }
  });

  // Same two halves as above. The 400 proves the route exists and reached the
  // service; the 401 proves an anonymous caller cannot send a file to a customer.
  testAsync('the media reply route is mounted below the password gate', async () => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const post = (headers) => fetch(`${base}/api/inbox/919700000099/media`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ assetId: 1, caption: 'hi' }),
      });

      assert.equal((await post()).status, 401,
        'an anonymous caller must not be able to send a file to a customer');

      const signedIn = await post({ cookie: `wa_session=${createSession()}` });
      assert.equal(signedIn.status, 400,
        'a signed-in caller reaches the service, which refuses because that thread has no open window');
      assert.equal((await signedIn.json()).ok, false);

      const noAsset = await fetch(`${base}/api/inbox/919700000099/media`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `wa_session=${createSession()}` },
        body: JSON.stringify({ caption: 'no file' }),
      });
      assert.equal(noAsset.status, 400, 'a post with no assetId is refused before the service is called');
      assert.match((await noAsset.json()).error, /Pick a file/);
    } finally { s.close(); CFG.appPassword = savedPw; }
  });
}

console.log('\nsocket.io origin enforcement');
testAsync('a WebSocket/polling handshake from a foreign origin is refused', async () => {
  // The REAL singleton server, not a second http.createServer(app): socket.io
  // is attached to this exact instance in server.js, so only it has a
  // /socket.io/ transport to hit. Torn down with io.close() rather than
  // server.close() — io.close() also clears any engine.io client/timer state a
  // handshake below leaves behind before it closes the httpServer, which is
  // what keeps this test from being why the suite does not exit on its own.
  const { server: realServer, io: realIo } = require('./server');
  await new Promise(resolve => realServer.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${realServer.address().port}`;
    const bad = await fetch(`${base}/socket.io/?EIO=4&transport=polling`, { headers: { origin: 'https://evil.example' } });
    assert.notEqual(bad.status, 200, 'CORS never applied to the upgrade; allowRequest is what refuses it');

    const ok = await fetch(`${base}/socket.io/?EIO=4&transport=polling`);
    // No cookie → socketAuth refuses at connect, but the transport handshake itself is allowed.
    assert.equal(ok.status, 200, 'same-origin clients (no Origin header on polling) must still connect');
  } finally {
    await new Promise(resolve => realIo.close(resolve));
  }
});

console.log('\nC1 — a malformed cookie can never crash the server');
test('readCookie returns null for any cookie it cannot decode, never throws', () => {
  const { readCookie } = require('./src/middleware/auth');
  for (const bad of ['wa_session=%', 'wa_session=%E0%A4%A', 'wa_session=%zz', 'a=1; wa_session=%%%']) {
    assert.equal(readCookie({ headers: { cookie: bad } }, 'wa_session'), null, `refused, not thrown: ${bad}`);
  }
  assert.equal(readCookie({ headers: { cookie: 'a=1; wa_session=ab%20cd' } }, 'wa_session'), 'ab cd', 'a good cookie still decodes');
  assert.equal(readCookie({ headers: { cookie: `wa_session=${'x'.repeat(9000)}` } }, 'wa_session'), null, 'an oversized header is not parsed');
  assert.equal(readCookie({ headers: {} }, 'wa_session'), null);
  assert.equal(readCookie({}, 'wa_session'), null, 'no headers object at all is still just "no cookie"');
});
testAsync('a socket.io connect carrying wa_session=% is refused and the process keeps running', async () => {
  const savedPw = CFG.appPassword;
  CFG.appPassword = 'correct horse';
  const { server: realServer, io: realIo } = require('./server');
  const crashes = [];
  const onRejection = e => crashes.push(e);
  process.on('unhandledRejection', onRejection);
  await new Promise(resolve => realServer.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${realServer.address().port}/socket.io/?EIO=4&transport=polling`;
    const headers = { cookie: 'wa_session=%' };
    const open = await (await fetch(base, { headers })).text();
    const sid = JSON.parse(open.slice(1)).sid;
    // "40" is the namespace CONNECT packet: it is what runs the io.use() middleware.
    const post = await fetch(`${base}&sid=${sid}`, { method: 'POST', headers, body: '40' });
    assert.equal(post.status, 200);
    const reply = await (await fetch(`${base}&sid=${sid}`, { headers })).text();
    assert.match(reply, /^44/, 'answered with a connect_error, not a crash');
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(crashes.map(e => e.message), [], 'no unhandled rejection — that is what used to exit the process');
  } finally {
    process.off('unhandledRejection', onRejection);
    CFG.appPassword = savedPw;
    await new Promise(resolve => realIo.close(resolve));
  }
});

console.log('\nHTTP wiring — route order, auth, CSRF origin, upload');
// One boot of the real app/router table, walking every edge this batch
// touches in the order an operator would actually hit them: locked out,
// logged in, refused for a foreign Origin, throttled, then the two mount-order
// traps (search-before-:waId, and the multer major B1 upgraded).
testAsync('route order, session auth, CSRF origin, the login limiter and a multipart upload all work over real HTTP', async () => {
  const savedPw = CFG.appPassword;
  CFG.appPassword = 'correct horse';
  const s = http.createServer(app);
  await new Promise(r => s.listen(0, r));
  try {
    const base = `http://127.0.0.1:${s.address().port}`;

    // 1. Everything under /api is behind requireAuth before any router's own
    // logic runs — settings.js never sees an unauthenticated /state request.
    assert.equal((await fetch(`${base}/api/state`)).status, 401,
      'route order is the security boundary: the gate must refuse before the handler does');

    // 2. Exempt from the gate so the Docker healthcheck keeps working.
    assert.equal((await fetch(`${base}/health`)).status, 200);

    // 3. Meta cannot sign in, so /webhook sits above requireAuth — reachable,
    // but its own two checks (verify token, HMAC) still refuse a bad caller.
    assert.equal((await fetch(`${base}/webhook`)).status, 403,
      'no hub.verify_token configured must refuse the challenge, not echo it');
    assert.equal((await fetch(`${base}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).status, 401, 'an unsigned POST must never reach recordEnvelope');

    // 4. The right password sets a cookie, and that cookie is what clears the
    // gate point 1 hit — same route, now signed in.
    const login = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct horse' }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^wa_session=/, 'a successful login must set the session cookie');
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200,
      'the same cookie that failed at point 1 must now pass');

    // 5. sameSite=strict is the primary CSRF defence, but originAllowed is the
    // server-side backstop for a state-changing request that announces an
    // origin this app does not serve — a valid cookie must not be enough alone.
    assert.equal((await fetch(`${base}/api/pause`, {
      method: 'POST', headers: { cookie, origin: 'https://evil.example' },
    })).status, 403, 'a foreign Origin on a state-changing POST is refused even with a valid session');

    // 6. A distinct source IP (trust proxy 1 honours X-Forwarded-For), so
    // exhausting this budget cannot lock out the login at point 4 above,
    // wherever this assertion ends up relative to it.
    let last;
    for (let i = 0; i < 11; i++) {
      last = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
        body: JSON.stringify({ password: 'wrong' }),
      });
    }
    assert.equal(last.status, 429, 'the 11th attempt inside the window must be throttled');

    // 7. Mounted before /inbox/:waId (src/routes/inbox.js) — unmount that
    // order and "search" is read as a wa_id, and this 404s instead of
    // returning a search result.
    const search = await fetch(`${base}/api/inbox/search?q=a`, { headers: { cookie } });
    assert.equal(search.status, 200);
    assert.equal(typeof (await search.json()).tooShort, 'boolean',
      'a thread-not-found body has no tooShort field — this is what proves /search matched, not /:waId');

    // 8. Pins the multer 2.x upgrade (B1): a real multipart body through the
    // real router, not a direct call to the CSV parser.
    const savedPhase = S.phase;
    S.phase = 'idle';
    try {
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from('name,phone\nAsha,+91 90000 00001\n')], { type: 'text/csv' }), 'contacts.csv');
      const up = await fetch(`${base}/api/upload-csv`, { method: 'POST', headers: { cookie }, body: form });
      const upBody = await up.json();
      assert.equal(upBody.ok, true, upBody.error);
    } finally { S.phase = savedPhase; }
  } finally {
    s.close();
    CFG.appPassword = savedPw;
  }
});

console.log('\nmedia — Meta identifiers');
{
  const fsx = require('fs');
  const seed = () => {
    const r = saveUpload({ buffer: Buffer.from(`bytes-${Math.random()}`),
                           originalname: 'sheet.pdf', mimetype: 'application/pdf' });
    assert.equal(r.ok, true, r.error);
    return r.asset.id;
  };

  // Every one of these stubs global.fetch. testAsync runs one at a time, so the
  // restore in the finally block always lands before the next test's stub.
  const withFetch = async (impl, fn) => {
    const real = global.fetch;
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return impl(String(url), opts, calls); };
    try { return await fn(calls); } finally { global.fetch = real; }
  };
  const json = obj => ({ ok: true, status: 200, json: async () => obj, headers: new Headers() });

  testAsync('ensureHandle runs the two-step resumable upload and caches the handle', async () => {
    const savedToken = CFG.accessToken, savedApp = CFG.appId;
    CFG.accessToken = 'test-token'; CFG.appId = '1234567890';
    const id = seed();
    try {
      await withFetch((url, opts) => {
        if (url.includes('/uploads?')) return json({ id: 'upload:SESSION' });
        assert.equal(opts.headers.Authorization, 'OAuth test-token',
          'step two of the resumable upload uses OAuth, not Bearer — Bearer 400s');
        return json({ h: 'h:TESTHANDLE' });
      }, async calls => {
        const r = await ensureHandle(id);
        assert.equal(r.ok, true, r.error);
        assert.equal(r.handle, 'h:TESTHANDLE');
        assert.equal(calls.length, 2, 'resumable upload is two calls');
      });
      // Cached: a second call must not touch the network.
      await withFetch(() => { throw new Error('must not refetch a cached handle'); },
        async () => assert.equal((await ensureHandle(id)).handle, 'h:TESTHANDLE'));
    } finally { CFG.accessToken = savedToken; CFG.appId = savedApp; }
  });

  testAsync('a handle less than 23h old is reused without any fetch', async () => {
    const id = seed();
    db.prepare('UPDATE media_assets SET meta_handle = ?, meta_handle_at = ? WHERE id = ?')
      .run('h:FRESH', Date.now() - 60 * 60 * 1000, id);
    await withFetch(() => { throw new Error('must not fetch for a handle inside its 23h window'); },
      async () => {
        const r = await ensureHandle(id);
        assert.equal(r.ok, true, r.error);
        assert.equal(r.handle, 'h:FRESH');
      });
  });

  testAsync('a handle 24h old (or with no recorded age) is re-minted, not reused forever', async () => {
    const savedToken = CFG.accessToken, savedApp = CFG.appId;
    CFG.accessToken = 'test-token'; CFG.appId = '1234567890';
    const upload = url => url.includes('/uploads?') ? json({ id: 'upload:SESSION2' }) : json({ h: 'h:FRESH2' });
    try {
      const stale = seed();
      db.prepare('UPDATE media_assets SET meta_handle = ?, meta_handle_at = ? WHERE id = ?')
        .run('h:STALE', Date.now() - 24 * 60 * 60 * 1000, stale);
      await withFetch(upload, async calls => {
        const r = await ensureHandle(stale);
        assert.equal(r.handle, 'h:FRESH2', 'a 24h-old handle must not be trusted');
        assert.equal(calls.length, 2, 'the full two-step upload runs again');
      });
      const row = getAsset(stale);
      assert.equal(row.meta_handle, 'h:FRESH2');
      assert.ok(row.meta_handle_at > Date.now() - 5000, 'meta_handle_at is re-stamped on a fresh mint');

      const unstamped = seed();
      db.prepare('UPDATE media_assets SET meta_handle = ? WHERE id = ?').run('h:NOAGE', unstamped);
      await withFetch(upload, async calls => {
        const r = await ensureHandle(unstamped);
        assert.equal(r.handle, 'h:FRESH2', 'a handle with no recorded age must not be trusted as fresh either');
        assert.equal(calls.length, 2);
      });
    } finally { CFG.accessToken = savedToken; CFG.appId = savedApp; }
  });

  testAsync('ensureHandle refuses clearly when APP_ID is not configured', async () => {
    const savedApp = CFG.appId;
    CFG.appId = '';
    const id = seed();
    try {
      const r = await ensureHandle(id);
      assert.equal(r.ok, false);
      assert.match(r.error, /APP_ID/, 'the error must name the missing setting');
    } finally { CFG.appId = savedApp; }
  });

  testAsync('ensureHandle refuses a missing file before any fetch, not with a network error', async () => {
    const savedToken = CFG.accessToken, savedApp = CFG.appId;
    CFG.accessToken = 'test-token'; CFG.appId = '1234567890';
    const id = seed();
    fsx.unlinkSync(assetPath(getAsset(id)));   // e.g. wa.db restored without the uploads directory
    try {
      const r = await withFetch(() => { throw new Error('must not fetch for a file that is not on disk'); },
        () => ensureHandle(id));
      assert.equal(r.ok, false);
      assert.match(r.error, /missing on this server/i, 'not "Could not reach graph.facebook.com" — there was nothing to send it');
    } finally { CFG.accessToken = savedToken; CFG.appId = savedApp; }
  });

  testAsync('ensureMediaId uploads once and caches', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    try {
      await withFetch(() => json({ id: '9990001' }), async calls => {
        const r = await ensureMediaId(id);
        assert.equal(r.ok, true, r.error);
        assert.equal(r.mediaId, '9990001');
        assert.equal(calls.length, 1);
      });
      await withFetch(() => { throw new Error('must not re-upload a fresh media id'); },
        async () => assert.equal((await ensureMediaId(id)).mediaId, '9990001'));
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  // Meta deletes media at 30 days. Refreshing at 29 means a campaign that
  // starts on day 29 does not fail halfway through when the id expires mid-run.
  testAsync('a media id older than 29 days is re-uploaded', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    try {
      await withFetch(() => json({ id: 'first' }), async () => { await ensureMediaId(id); });
      db.prepare('UPDATE media_assets SET media_id_at = ? WHERE id = ?')
        .run(Date.now() - (MEDIA_ID_TTL_MS + 1000), id);
      await withFetch(() => json({ id: 'second' }), async calls => {
        const r = await ensureMediaId(id);
        assert.equal(r.mediaId, 'second', 'a stale media id must be re-uploaded, not reused');
        assert.equal(calls.length, 1);
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  testAsync('force re-uploads even when the cached id is fresh', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    try {
      await withFetch(() => json({ id: 'aaa' }), async () => { await ensureMediaId(id); });
      await withFetch(() => json({ id: 'bbb' }), async () => {
        assert.equal((await ensureMediaId(id, { force: true })).mediaId, 'bbb');
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  testAsync('ensureMediaId refuses a missing file before any fetch, not with a network error', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    fsx.unlinkSync(assetPath(getAsset(id)));
    try {
      const r = await withFetch(() => { throw new Error('must not fetch for a file that is not on disk'); },
        () => ensureMediaId(id));
      assert.equal(r.ok, false);
      assert.match(r.error, /missing on this server/i);
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  // readBytes() turns `media_assets.path` into a filesystem path with no
  // containment check of its own — the same class of bug 6.11 closed for
  // dropBytes/deleteAsset/rescanIfNeeded, just reached from these two instead.
  // A tampered row must not get its target read and handed to Meta as though
  // it were the operator's own file.
  testAsync('ensureHandle refuses an asset whose path escapes UPLOAD_DIR, never reading it', async () => {
    const pathx = require('path');
    const { UPLOAD_DIR } = require('./src/config');
    const savedToken = CFG.accessToken, savedApp = CFG.appId;
    CFG.accessToken = 'test-token'; CFG.appId = '1234567890';
    const id = seed();
    const outside = pathx.join(UPLOAD_DIR, '..', `wa-outside-${process.pid}-${Date.now()}.txt`);
    fsx.writeFileSync(outside, 'not actually an uploaded asset');
    db.prepare('UPDATE media_assets SET path = ? WHERE id = ?')
      .run(pathx.join('..', pathx.basename(outside)), id);
    try {
      const r = await withFetch(() => { throw new Error('must not fetch — the path escapes UPLOAD_DIR'); },
        () => ensureHandle(id));
      assert.equal(r.ok, false);
      // Its own sentence, not missingMsg: re-uploading repairs a genuinely
      // missing file, but an escaped path means the ROW looks corrupted,
      // which "upload it again" alone does not explain how to fix.
      assert.match(r.error, /outside the uploads directory/i);
      assert.match(r.error, /corrupted/i);
    } finally { fsx.unlinkSync(outside); CFG.accessToken = savedToken; CFG.appId = savedApp; }
  });

  testAsync('ensureMediaId refuses an asset whose path escapes UPLOAD_DIR, never reading it', async () => {
    const pathx = require('path');
    const { UPLOAD_DIR } = require('./src/config');
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    const outside = pathx.join(UPLOAD_DIR, '..', `wa-outside-${process.pid}-${Date.now()}-2.txt`);
    fsx.writeFileSync(outside, 'not actually an uploaded asset');
    db.prepare('UPDATE media_assets SET path = ? WHERE id = ?')
      .run(pathx.join('..', pathx.basename(outside)), id);
    try {
      const r = await withFetch(() => { throw new Error('must not fetch — the path escapes UPLOAD_DIR'); },
        () => ensureMediaId(id));
      assert.equal(r.ok, false);
      assert.match(r.error, /outside the uploads directory/i);
      assert.match(r.error, /corrupted/i);
    } finally { fsx.unlinkSync(outside); CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  testAsync('a Graph error is returned as a message, not thrown', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    try {
      await withFetch(() => json({ error: { message: 'Upload failed', code: 100 } }), async () => {
        const r = await ensureMediaId(id);
        assert.equal(r.ok, false);
        assert.match(r.error, /Upload failed/);
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  // Without a signal, fetch waits on undici's own ~5-minute timers, so one
  // wedged connection would hold up a template submission or a campaign send
  // for minutes. Verified by replacing AbortSignal.timeout with a spy — the
  // real signal still runs underneath, so the request behaves identically.
  const spyTimeout = () => {
    const real = AbortSignal.timeout;
    const seen = [];
    AbortSignal.timeout = ms => { seen.push(ms); return real(ms); };
    return { seen, restore: () => { AbortSignal.timeout = real; } };
  };

  testAsync('ensureHandle: the session-open call carries graphMs, the byte-push carries transferMs', async () => {
    const savedToken = CFG.accessToken, savedApp = CFG.appId;
    CFG.accessToken = 'test-token'; CFG.appId = '1234567890';
    const id = seed();
    const { TIMEOUTS } = require('./src/config');
    const spy = spyTimeout();
    try {
      await withFetch(url => url.includes('/uploads?') ? json({ id: 'upload:SESSION' }) : json({ h: 'h:X' }),
        () => ensureHandle(id));
      assert.deepEqual(spy.seen, [TIMEOUTS.graphMs, TIMEOUTS.transferMs],
        'the session-open call is a small JSON request; the byte-push is what actually moves the file');
    } finally { spy.restore(); CFG.accessToken = savedToken; CFG.appId = savedApp; }
  });

  testAsync('ensureMediaId upload carries transferMs — it moves the file, it does not just ask about it', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seed();
    const { TIMEOUTS } = require('./src/config');
    const spy = spyTimeout();
    try {
      await withFetch(() => json({ id: 'media-timeout-1' }), () => ensureMediaId(id));
      assert.deepEqual(spy.seen, [TIMEOUTS.transferMs]);
    } finally { spy.restore(); CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });
}

console.log('\nsend path — header component');
{
  const withFetch = async (impl, fn) => {
    const real = global.fetch;
    const calls = [];
    global.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return impl(String(url), opts, calls); };
    try { return await fn(calls); } finally { global.fetch = real; }
  };
  const json = obj => ({ ok: true, status: 200, json: async () => obj, headers: new Headers() });
  const seedDoc = () => saveUpload({ buffer: Buffer.from(`doc-${Math.random()}`),
                                     originalname: 'price-list.pdf', mimetype: 'application/pdf' }).asset.id;

  testAsync('a document header carries the original filename, not the hash path', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seedDoc();
    try {
      await withFetch(() => json({ id: '555' }), async () => {
        const r = await headerComponent(id);
        assert.equal(r.ok, true, r.error);
        assert.deepEqual(r.component, {
          type: 'header',
          parameters: [{ type: 'document', document: { id: '555', filename: 'price-list.pdf' } }],
        });
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  testAsync('an image header carries no filename — WhatsApp does not show one', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId;
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = saveUpload({ buffer: Buffer.from(`img-${Math.random()}`),
                            originalname: 'banner.png', mimetype: 'image/png' }).asset.id;
    try {
      await withFetch(() => json({ id: '777' }), async () => {
        const r = await headerComponent(id);
        assert.deepEqual(r.component.parameters[0], { type: 'image', image: { id: '777' } });
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; }
  });

  testAsync('sendTemplate prepends the header before the body component', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId, savedCfg = { ...S.config };
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seedDoc();
    Object.assign(S.config, { headerAssetId: id, templateName: 'plan_test', templateLanguage: 'en',
                              paramCount: 1, paramValues: [{ source: 'name', value: '' }] });
    try {
      await withFetch(url => url.includes('/media')
        ? json({ id: '888' })
        : json({ messages: [{ id: 'wamid.plan.header' }] }), async calls => {
        const r = await sendTemplate({ name: 'Asha', dialStr: '910000000000' });
        assert.equal(r.ok, true, r.error);
        const sent = JSON.parse(calls.find(c => c.url.endsWith('/messages')).opts.body);
        assert.equal(sent.template.components[0].type, 'header');
        assert.equal(sent.template.components[1].type, 'body');
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; Object.assign(S.config, savedCfg); }
  });

  // Meta deletes media at 30 days and our clock is not their clock. A send that
  // comes back complaining about the media must not fail the whole campaign
  // when re-uploading the file fixes it.
  testAsync('a media failure re-uploads once and retries the send', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId, savedCfg = { ...S.config };
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    const id = seedDoc();
    Object.assign(S.config, { headerAssetId: id, templateName: 'plan_test', templateLanguage: 'en',
                              paramCount: 0, paramValues: [] });
    let sends = 0;
    try {
      await withFetch(url => {
        if (url.includes('/media')) return json({ id: `media-${Date.now()}` });
        sends += 1;
        return sends === 1
          ? json({ error: { message: 'Media upload error: media not found', code: 131053 } })
          : json({ messages: [{ id: 'wamid.plan.retry' }] });
      }, async () => {
        const r = await sendTemplate({ name: 'Asha', dialStr: '910000000000' });
        assert.equal(r.ok, true, 'the retry after a media refresh must succeed');
        assert.equal(sends, 2, 'exactly one retry, not a loop');
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; Object.assign(S.config, savedCfg); }
  });

  testAsync('a send with no header asset is unchanged', async () => {
    const savedToken = CFG.accessToken, savedPhone = CFG.phoneNumberId, savedCfg = { ...S.config };
    CFG.accessToken = 'test-token'; CFG.phoneNumberId = '100000000000000';
    Object.assign(S.config, { headerAssetId: null, templateName: 'plan_test', templateLanguage: 'en',
                              paramCount: 1, paramValues: [{ source: 'name', value: '' }] });
    try {
      await withFetch(() => json({ messages: [{ id: 'wamid.plan.plain' }] }), async calls => {
        await sendTemplate({ name: 'Asha', dialStr: '910000000000' });
        const sent = JSON.parse(calls[0].opts.body);
        assert.equal(sent.template.components.length, 1);
        assert.equal(sent.template.components[0].type, 'body');
      });
    } finally { CFG.accessToken = savedToken; CFG.phoneNumberId = savedPhone; Object.assign(S.config, savedCfg); }
  });
}

// A fake clamd, shared by every section below that needs one. It speaks the
// INSTREAM half of the protocol only, which is the entire surface this app
// uses: read zINSTREAM\0, read length-prefixed chunks until a zero length,
// answer one line. A null reply leaves the socket open on purpose, which is how
// the timeout path gets exercised.
const withClamd = async (reply, fn, { drop = false } = {}) => {
  const net = require('node:net');
  const { CLAMAV } = require('./src/config');
  const chunks = [];
  const srv = net.createServer(sock => {
    if (drop) return sock.destroy();
    // The header is consumed exactly once. Re-scanning for the NUL on every
    // data event would find one inside the payload instead and reframe the
    // whole stream.
    let buf = Buffer.alloc(0), gotHeader = false;
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!gotHeader) {
        const head = buf.indexOf(0);
        if (head < 0) return;
        buf = buf.subarray(head + 1);
        gotHeader = true;
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) { if (reply !== null) sock.end(reply); return; }
        if (buf.length < 4 + len) return;
        chunks.push(Buffer.from(buf.subarray(4, 4 + len)));
        buf = buf.subarray(4 + len);
      }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const saved = CLAMAV.address;
  CLAMAV.address = `127.0.0.1:${srv.address().port}`;
  try { return await fn(chunks); }
  finally { CLAMAV.address = saved; await new Promise(r => srv.close(r)); }
};

// Most sections want a save to succeed without a scanner in the way. Scanning
// is exercised deliberately, in the section that is about scanning.
const withoutScanner = async fn => {
  const { CLAMAV } = require('./src/config');
  const saved = CLAMAV.address; CLAMAV.address = '';
  try { return await fn(); } finally { CLAMAV.address = saved; }
};

console.log('\ninbound media — save, serve, expire');
{
  const fsm    = require('fs');
  const crypto = require('node:crypto');

  // Meta's media download is two hops and both need the token: GET /{media_id}
  // hands back a short-lived CDN url, and that url still rejects an
  // unauthenticated GET. The stub answers both, and passes local requests
  // through so a route test can still reach its own server.
  const withMeta = async (impl, fn) => {
    const real = global.fetch;
    const calls = [];
    global.fetch = async (url, opts) => {
      if (String(url).startsWith('http://127.0.0.1')) return real(url, opts);
      calls.push({ url: String(url), opts });
      return impl(String(url), opts, calls);
    };
    try { return await fn(calls); } finally { global.fetch = real; }
  };

  const sha = b => crypto.createHash('sha256').update(b).digest('hex');

  // A real inbound image webhook, recorded through the real ingest path so the
  // media row is created the way production creates it.
  let n = 0;
  const seedInbound = ({ bytes, sha256, ageMs = 0, mime = 'image/jpeg', type = 'image', filename } = {}) => {
    const i  = ++n;
    const id = `mid.test.${i}.${Date.now()}`;
    const at = Date.now() - ageMs;
    recordInbound({
      id, from: '910000000001', timestamp: String(Math.floor(at / 1000)), type,
      [type]: {
        id, mime_type: mime, sha256: sha256 ?? (bytes ? sha(bytes) : undefined),
        file_size: bytes ? bytes.length : 0, ...(filename ? { filename } : {}),
      },
    }, 'Media Tester');
    return id;
  };

  const metaOk = (bytes, mime = 'image/jpeg') => (url) => url.includes('lookaside')
    ? { ok: true, status: 200, arrayBuffer: async () => bytes, headers: new Headers() }
    : { ok: true, status: 200, headers: new Headers(),
        json: async () => ({ url: 'https://lookaside.fbsbx.com/whatsapp/1', mime_type: mime, file_size: bytes.length, sha256: sha(bytes) }) };

  const withToken = async fn => {
    const t = CFG.accessToken; CFG.accessToken = 'test-token';
    try { return await fn(); } finally { CFG.accessToken = t; }
  };

  testAsync('saveInbound fetches the bytes and fills path and downloaded_at', async () => {
    const bytes = Buffer.from(`jpeg-bytes-${Date.now()}`);
    const id = seedInbound({ bytes });
    await withToken(() => withMeta(metaOk(bytes), async calls => {
      const r = await saveInbound(id);
      assert.equal(r.ok, true, r.error);
      assert.equal(calls.length, 2, 'resolve then download — two hops, both authenticated');
      assert.match(calls[1].opts.headers.Authorization, /^Bearer /,
        'the CDN url rejects an unauthenticated GET');
      const row = getInbound(id);
      assert.ok(row.path, 'path must be set once the bytes are on disk');
      assert.ok(row.downloaded_at > 0);
      assert.equal(fsm.readFileSync(inboundPath(row)).toString(), bytes.toString());
    }));
  });

  // Without a signal, fetch waits on undici's own ~5-minute timers — a byte
  // transfer (this app's own 100 MB document ceiling) genuinely needs longer
  // than a small JSON call, which is why the two hops carry different budgets.
  testAsync('saveInbound: the metadata GET carries graphMs, the CDN download carries transferMs', async () => {
    const bytes = Buffer.from(`timeout-${Date.now()}`);
    const id = seedInbound({ bytes });
    const { TIMEOUTS } = require('./src/config');
    const real = AbortSignal.timeout;
    const seen = [];
    AbortSignal.timeout = ms => { seen.push(ms); return real(ms); };
    try {
      await withToken(() => withMeta(metaOk(bytes), () => saveInbound(id)));
      assert.deepEqual(seen, [TIMEOUTS.graphMs, TIMEOUTS.transferMs],
        'resolving the media id is a small JSON call; the CDN fetch is what actually pulls the file');
    } finally { AbortSignal.timeout = real; }
  });

  testAsync('saving twice never refetches and never rewrites', async () => {
    const bytes = Buffer.from(`once-${Date.now()}`);
    const id = seedInbound({ bytes });
    await withToken(() => withMeta(metaOk(bytes), () => saveInbound(id)));
    const first = getInbound(id).downloaded_at;
    await withToken(() => withMeta(() => { throw new Error('must not refetch saved media'); }, async () => {
      const r = await saveInbound(id);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.already, true, 'a saved row reports itself, it does not re-download');
      assert.equal(getInbound(id).downloaded_at, first, 'downloaded_at must not move');
    }));
  });

  // A truncated CDN response otherwise gets written as a valid file forever,
  // and nothing downstream would ever notice.
  testAsync('a sha256 mismatch refuses the write and leaves path NULL', async () => {
    const bytes = Buffer.from(`truncated-${Date.now()}`);
    const id = seedInbound({ bytes, sha256: 'f'.repeat(64) });
    await withToken(() => withMeta(metaOk(bytes), async () => {
      const r = await saveInbound(id);
      assert.equal(r.ok, false);
      assert.match(r.error, /checksum|sha256/i, 'the error must name what failed');
      assert.equal(getInbound(id).path, null, 'a corrupt download must not be recorded as saved');
    }));
  });

  // The bug this suite could not see. Every fixture above seeds a HEX digest,
  // but a real webhook envelope carries base64 — so the comparison the code
  // actually performs in production was never the one being tested, and a check
  // that refused 100% of real saves passed every test here.
  const shaB64 = b => crypto.createHash('sha256').update(b).digest('base64');

  testAsync('a base64 webhook sha256 verifies against the download', async () => {
    const bytes = Buffer.from(`b64-checksum-${Date.now()}`);
    const id = seedInbound({ bytes, sha256: shaB64(bytes) });
    await withToken(() => withMeta(metaOk(bytes), async () => {
      const r = await saveInbound(id);
      assert.equal(r.ok, true,
        'Meta states one digest in two encodings; refusing one of them refuses every real file');
      assert.ok(getInbound(id).path);
    }));
  });

  testAsync('a base64 sha256 that genuinely differs is still refused', async () => {
    const bytes = Buffer.from(`b64-wrong-${Date.now()}`);
    const id = seedInbound({ bytes, sha256: shaB64(Buffer.from('entirely other bytes')) });
    await withToken(() => withMeta(metaOk(bytes), async () => {
      const r = await saveInbound(id);
      assert.equal(r.ok, false, 'normalising encodings must not turn the guard off');
      assert.equal(getInbound(id).path, null);
    }));
  });

  testAsync('an unreadable webhook digest falls back to the Graph value, not to nothing', async () => {
    const bytes = Buffer.from(`unreadable-${Date.now()}`);
    // metaOk reports the correct hex digest, so the fallback should succeed.
    const id = seedInbound({ bytes, sha256: 'not-a-digest-at-all!!' });
    await withToken(() => withMeta(metaOk(bytes), async () => {
      assert.equal((await saveInbound(id)).ok, true);
    }));
  });

  test('sha256Hex normalises every encoding Meta uses, and nothing else', () => {
    const bytes = Buffer.from('hash me');
    const hex   = crypto.createHash('sha256').update(bytes).digest('hex');

    assert.equal(sha256Hex(hex), hex, 'hex passes through');
    assert.equal(sha256Hex(hex.toUpperCase()), hex, 'and case does not matter');
    assert.equal(sha256Hex(shaB64(bytes)), hex, 'base64 decodes to the same 32 bytes');
    assert.equal(sha256Hex(shaB64(bytes).replace(/\+/g, '-').replace(/\//g, '_')), hex,
      'base64url too — the padding and alphabet vary, the digest does not');

    // Anything that is not 32 bytes however it was written is unrecognised, and
    // unrecognised must not read as a match.
    assert.equal(sha256Hex('deadbeef'), null, 'too short to be a sha256');
    assert.equal(sha256Hex('z'.repeat(64)), null, 'right length, not hex');
    assert.equal(sha256Hex(''), null);
    assert.equal(sha256Hex(null), null);
    assert.equal(sha256Hex(undefined), null);
  });

  testAsync('an unknown media id is an error, not a throw', async () => {
    const r = await saveInbound('mid.does.not.exist');
    assert.equal(r.ok, false);
    assert.match(r.error, /no inbound media found/i);
  });

  test('inbound media expires 7 days after the message, as Meta deletes webhook media ids', () => {
    assert.equal(INBOUND_TTL_MS, 7 * 24 * 60 * 60 * 1000, 'Meta keeps a webhook media id 7 days since 9 Oct 2025; 30 promised a Save that fails on days 8–30');
    const { inboundExpired } = require('./src/services/media');
    const now = Date.now(), day = 24 * 60 * 60 * 1000;
    assert.equal(inboundExpired({ path: null, message_at: now - 6 * day }, now), false, 'a 6-day-old file can still be saved');
    assert.equal(inboundExpired({ path: null, message_at: now - 8 * day }, now), true, 'an 8-day-old file is gone at Meta and must say so before any fetch');
    assert.equal(inboundExpired({ path: 'x', message_at: now - 8 * day }, now), false, 'a file we already saved is not expired');
  });

  testAsync('media past 7 days reports expired and is refused before any fetch', async () => {
    const bytes = Buffer.from('too-old');
    const id = seedInbound({ bytes, ageMs: INBOUND_TTL_MS + 60_000 });
    await withToken(() => withMeta(() => { throw new Error('expired media must not be fetched'); }, async () => {
      const r = await saveInbound(id);
      assert.equal(r.ok, false);
      assert.match(r.error, /7 days/, 'the refusal names the real window');
    }));
  });

  testAsync('the thread carries the media descriptor, and text messages carry none', async () => {
    const bytes = Buffer.from(`thread-${Date.now()}`);
    const mediaId = seedInbound({ bytes, mime: 'application/pdf', type: 'document', filename: 'invoice.pdf' });
    recordInbound({ id: `mid.text.${Date.now()}`, from: '910000000001',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text', text: { body: 'plain words' } }, 'Media Tester');

    const t = inboxThread('910000000001');
    const withMedia = t.messages.find(m => m.id === mediaId);
    assert.equal(withMedia.media.mediaId, mediaId);
    assert.equal(withMedia.media.filename, 'invoice.pdf');
    assert.equal(withMedia.media.mime, 'application/pdf');
    assert.equal(withMedia.media.saved, false);
    assert.equal(withMedia.media.expired, false);
    assert.equal(t.messages.find(m => m.text === 'plain words').media, null,
      'a text message must not carry a media object');
  });

  testAsync('an expired attachment is flagged expired in the thread', async () => {
    const id = seedInbound({ bytes: Buffer.from('old'), ageMs: INBOUND_TTL_MS + 60_000 });
    const m = inboxThread('910000000001').messages.find(x => x.id === id);
    assert.equal(m.media.expired, true, 'the UI needs this to render expired instead of a Save button');
  });

  const serve = async () => {
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    return s;
  };
  // The whole /api surface sits behind the password gate, and a developer .env
  // usually has APP_PASSWORD set — so these requests carry a real session
  // rather than assuming the gate is open.
  const asOperator = { headers: { cookie: `wa_session=${createSession()}` } };

  // 409, not 404: "you have not downloaded this yet" and "no such media" are
  // different problems with different fixes, and the UI acts on the difference.
  testAsync('GET before save is a 409, after save streams the bytes', async () => {
    // Real JPEG magic, not a made-up string: `safe` now requires the bytes to
    // agree with the declared type, so a fixture that only claims to be an
    // image would (correctly) come back as a download.
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`route-${Date.now()}`)]);
    const id = seedInbound({ bytes });
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const early = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
      assert.equal(early.status, 409, 'not downloaded yet is not the same as not found');

      const missing = await fetch(`${base}/api/media/inbound/mid.nope`, asOperator);
      assert.equal(missing.status, 404);

      const anon = await fetch(`${base}/api/media/inbound/${id}`, { headers: { cookie: 'wa_session=nope' } });
      assert.ok(anon.status === 401 || CFG.appPassword === '',
        'customer media must never be readable without a session');

      await withToken(() => withMeta(metaOk(bytes), async () => {
        const saved = await fetch(`${base}/api/media/inbound/${id}`, { method: 'POST', ...asOperator });
        assert.equal((await saved.json()).ok, true);
      }));

      const dl = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
      assert.equal(dl.status, 200);
      assert.match(dl.headers.get('content-type'), /image\/jpeg/);
      assert.match(dl.headers.get('content-disposition'), /^inline/);
      assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), bytes.toString());

      const att = await fetch(`${base}/api/media/inbound/${id}?download=1`, asOperator);
      assert.match(att.headers.get('content-disposition'), /^attachment/);
      assert.equal(Buffer.from(await att.arrayBuffer()).toString(), bytes.toString());
    } finally { s.close(); }
  });

  // The mime type on a media row is whatever the customer's file carried —
  // Meta relays it, it is not ours. Reflecting a script-capable type back with
  // `inline` would run that script on the same origin as the dashboard, with
  // the operator's session cookie attached.
  //
  // These types are now `block`, so the default answer is a refusal rather than
  // a hardened download. The original guarantee still has to hold on the far
  // side of an explicit risk=accept, which is what the second half asserts:
  // accepting the risk buys the bytes, never the rendering.
  for (const hostile of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    testAsync(`a customer-supplied ${hostile} attachment is never served inline`, async () => {
      const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/config")</script></svg>');
      const id = seedInbound({ bytes, mime: hostile, type: 'document', filename: 'invoice.svg' });
      const s = await serve();
      try {
        const base = `http://127.0.0.1:${s.address().port}`;
        await withoutScanner(() => withToken(() => withMeta(metaOk(bytes, hostile), async () => {
          await fetch(`${base}/api/media/inbound/${id}`, { method: 'POST', ...asOperator });
        })));

        const refused = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
        assert.equal(refused.status, 403, 'a script-capable type is not served at all by default');
        assert.equal((await refused.json()).risk, 'block');

        const r = await fetch(`${base}/api/media/inbound/${id}?risk=accept`, asOperator);
        assert.equal(r.status, 200);
        assert.match(r.headers.get('content-disposition'), /^attachment/,
          'a script-capable type must download, never render');
        assert.match(r.headers.get('content-type'), /application\/octet-stream/,
          'the browser must not be told this is renderable');
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff',
          'without nosniff the browser sniffs the bytes and renders it anyway');
        assert.match(r.headers.get('content-security-policy'), /sandbox/,
          'sandbox is the backstop if the type ever slips through');
      } finally { s.close(); }
    });
  }

  testAsync('a real image is still served inline, and still hardened', async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`safe-${Date.now()}`)]);
    const id = seedInbound({ bytes, mime: 'image/jpeg' });
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      await withToken(() => withMeta(metaOk(bytes), async () => {
        await fetch(`${base}/api/media/inbound/${id}`, { method: 'POST', ...asOperator });
      }));
      const r = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
      assert.match(r.headers.get('content-type'), /image\/jpeg/, 'the inbox renders this in an <img>');
      assert.match(r.headers.get('content-disposition'), /^inline/);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    } finally { s.close(); }
  });

  // WhatsApp voice notes arrive as "audio/ogg; codecs=opus". Matching the
  // allowlist on the full string would push every voice note down the
  // attachment path and silently break the audio player.
  testAsync('a mime type with parameters still matches the allowlist', async () => {
    const bytes = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.from(`voice-${Date.now()}`)]);
    const id = seedInbound({ bytes, mime: 'audio/ogg; codecs=opus', type: 'audio' });
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      await withToken(() => withMeta(metaOk(bytes, 'audio/ogg; codecs=opus'), async () => {
        await fetch(`${base}/api/media/inbound/${id}`, { method: 'POST', ...asOperator });
      }));
      const r = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
      assert.match(r.headers.get('content-disposition'), /^inline/,
        'a voice note must still play in the thread');
    } finally { s.close(); }
  });

  // ── What a download is called ─────────────────────────────────────────────────
  // WhatsApp sends a filename with a document and with nothing else, and this
  // route used to fall back to Meta's numeric media id: every photo, video and
  // voice note saved as a bare number with no extension, which nothing on the
  // operator's machine would open. In production that was 63 of 63 photos, 42
  // of 43 videos and 7 of 7 voice notes.
  //
  // Two fixed instants. 13:52:55 UTC is 19:22:55 IST on the same day. 20:40:05
  // UTC is 02:10:05 IST on the NEXT day, so a name built from UTC, or from the
  // server's own zone anywhere outside India, gets the date wrong as well.
  const PHOTO_AT = Date.UTC(2026, 9, 24, 13, 52, 55);
  const NIGHT_AT = Date.UTC(2026, 9, 24, 20, 40, 5);
  const { downloadName, DOWNLOAD_EXT } = require('./server');

  test('downloadName — nameless media is named like WhatsApp\'s own exports, at the message\'s IST time', () => {
    // Asked under a zone that is not India's. The owner's laptop IS in India,
    // so a name built from local-time getters would pass there and be wrong on
    // every server that is not; this has to fail on both.
    const tz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const at = PHOTO_AT;
      assert.equal(downloadName({ type: 'image', mime: 'image/jpeg', at }), 'WhatsApp Image 2026-10-24 at 19.22.55.jpg');
      assert.equal(downloadName({ type: 'video', mime: 'video/mp4', at }), 'WhatsApp Video 2026-10-24 at 19.22.55.mp4');
      assert.equal(downloadName({ type: 'audio', mime: 'audio/ogg; codecs=opus', at }), 'WhatsApp Audio 2026-10-24 at 19.22.55.ogg',
        'a voice note carries codec parameters, and they come off before the lookup');
      assert.equal(downloadName({ type: 'sticker', mime: 'image/webp', at }), 'WhatsApp Sticker 2026-10-24 at 19.22.55.webp',
        'a sticker is image/webp like any other webp — only the message type knows it was a sticker');
      assert.equal(downloadName({ type: 'document', mime: 'application/pdf', at }), 'WhatsApp Document 2026-10-24 at 19.22.55.pdf');
      assert.equal(downloadName({ type: 'image', mime: 'image/jpeg', at: NIGHT_AT }), 'WhatsApp Image 2026-10-25 at 02.10.05.jpg',
        'IST is five and a half hours ahead: a UTC clock would name this the 24th');
    } finally {
      if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    }
  });

  test('downloadName — a customer\'s own name is kept, and only an allowlisted type adds an extension', () => {
    const at = PHOTO_AT;
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'Invoice Oct.pdf', at }), 'Invoice Oct.pdf',
      'the name the customer chose is the one the operator will recognise');
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'Invoice Oct', at }), 'Invoice Oct.pdf',
      'a name with no extension opens in nothing, so the declared type supplies one');
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'scan.jpeg', at }), 'scan.jpeg',
      'an extension the customer gave is never second-guessed or doubled');
    assert.equal(downloadName({ type: 'document', mime: 'text/html', filename: 'invoice', at }), 'invoice',
      'a declared text/html must not turn a bare name into one a browser opens as a page');
    for (const mime of ['text/html', 'image/svg+xml', 'application/x-msdownload', 'application/javascript', 'application/zip', undefined]) {
      assert.equal(downloadName({ type: 'document', mime, at }), 'WhatsApp Document 2026-10-24 at 19.22.55',
        `${mime}: the mime is the customer's word, so a type off the allowlist adds no extension at all`);
    }
    assert.equal(downloadName({ type: 'image', mime: 'image/jpeg', filename: '   ', at }), 'WhatsApp Image 2026-10-24 at 19.22.55.jpg',
      'a blank name is no name');
    assert.equal(downloadName({ type: 'image', mime: 'image/jpeg' }), 'WhatsApp Image.jpg',
      'with no time to name it by, the name says less rather than borrowing another clock');
  });

  // Dates here are written with dots, so the last dot in a customer's name is
  // often not an extension at all.
  test('downloadName — a dotted date is not an extension, and a trailing dot is not a name', () => {
    const at = PHOTO_AT;
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'Invoice 24.10.2026', at }),
      'Invoice 24.10.2026.pdf', '".2026" is not a file type — without .pdf the saved invoice opens in nothing');
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'Invoice Oct.', at }),
      'Invoice Oct.pdf', 'a trailing dot must not turn into "Invoice Oct..pdf"');
    assert.equal(downloadName({ type: 'image', mime: 'image/jpeg', filename: '...', at }),
      'WhatsApp Image 2026-10-24 at 19.22.55.jpg', 'a name that is only dots is no name');
    assert.equal(downloadName({ type: 'document', mime: 'application/pdf', filename: 'setup.exe', at }),
      'setup.exe', 'a real extension is the customer\'s, even a dangerous one — the risk gate decides about that file, and renaming it would hide what it is');
  });

  // Windows drops trailing dots and spaces when it saves a file, so the
  // operator's disk sees "evil.bat" for a customer's "evil.bat." — the risk
  // gate must judge the same extension the disk will, and the name served must
  // not end in anything the gate did not see.
  test('a trailing dot or space cannot hide an extension from the risk gate', () => {
    const script = Buffer.from('@echo off\r\nstart calc\r\n');
    for (const name of ['evil.bat.', 'evil.bat ', 'evil.bat. . ', 'evil.exe...']) {
      const ext = name.startsWith('evil.bat') ? '.bat' : '.exe';
      assert.equal(extOf(name), ext, `"${name}" saves as …${ext} on Windows, so that is its extension`);
      assert.equal(classify({ mime: 'application/pdf', filename: name, bytes: script }).tier, 'block',
        `"${name}" must be judged as the ${ext} it becomes on disk, not as a file with no extension`);
      for (const mime of ['application/pdf', 'application/octet-stream']) {
        assert.equal(extOf(downloadName({ type: 'document', mime, filename: name, at: PHOTO_AT })), ext,
          `${mime}: the served name must not end in an extension the gate never judged`);
      }
    }
  });

  test('every extension downloadName can add is one classify() itself rates safe or ok', () => {
    assert.ok(DOWNLOAD_EXT.size > 0);
    for (const [mime, ext] of DOWNLOAD_EXT) {
      assert.equal(extOf(`x${ext}`), ext, `${ext} must survive the extension sanitiser unchanged`);
      const { tier } = classify({ mime, filename: `x${ext}` });
      assert.ok(tier === 'safe' || tier === 'ok',
        `${mime} → ${ext} is rated ${tier}: an extension this module warns on or blocks must never be MADE UP from a customer's declared type`);
    }
  });

  // Seeded through the real ingest path and saved through the real route, then
  // the message's clock is pinned. The pin comes AFTER the save on purpose:
  // saveInbound refuses a message older than Meta's 30-day media window, so a
  // literal date seeded up front would turn these red a month after they were
  // written. The webhook's sha256 is base64, as production sends it.
  const savedAt = async (base, at, { bytes, ...seed }) => {
    const id = seedInbound({ bytes, sha256: crypto.createHash('sha256').update(bytes).digest('base64'), ...seed });
    await withoutScanner(() => withToken(() => withMeta(metaOk(bytes, seed.mime), async () => {
      const r = await (await fetch(`${base}/api/media/inbound/${id}`, { method: 'POST', ...asOperator })).json();
      assert.equal(r.ok, true, r.error);
    })));
    testDb.prepare('UPDATE messages SET at = ? WHERE wamid = ?').run(at, id);
    return id;
  };

  testAsync('a nameless photo downloads as "WhatsApp Image <IST time>.jpg", not as Meta\'s media id', async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`named-${Date.now()}`)]);
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const id = await savedAt(base, PHOTO_AT, { bytes });

      const att = await fetch(`${base}/api/media/inbound/${id}?download=1`, asOperator);
      assert.equal(att.headers.get('content-disposition'),
        `attachment; filename="WhatsApp Image 2026-10-24 at 19.22.55.jpg"; filename*=UTF-8''WhatsApp%20Image%202026-10-24%20at%2019.22.55.jpg`,
        'both the plain and the RFC 5987 form must carry the name and its extension');
      assert.match(att.headers.get('content-type'), /application\/octet-stream/,
        'naming a download must not change what it is served as');

      const inline = await fetch(`${base}/api/media/inbound/${id}`, asOperator);
      assert.match(inline.headers.get('content-disposition'), /^inline; filename="WhatsApp Image 2026-10-24 at 19\.22\.55\.jpg"/,
        'a preview saved from the browser gets the same name');
    } finally { s.close(); }
  });

  testAsync('a voice note downloads as .ogg, dated by the IST day its message arrived', async () => {
    const bytes = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.from(`ptt-${Date.now()}`)]);
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      const id = await savedAt(base, NIGHT_AT, { bytes, mime: 'audio/ogg; codecs=opus', type: 'audio' });
      const cd = (await fetch(`${base}/api/media/inbound/${id}?download=1`, asOperator)).headers.get('content-disposition');
      assert.match(cd, /^attachment; filename="WhatsApp Audio 2026-10-25 at 02\.10\.05\.ogg"/,
        'opus in an ogg container is .ogg, and 20:40 UTC is already the 25th in India');
    } finally { s.close(); }
  });

  testAsync('a named document keeps its exact name, and one with no extension gains .pdf', async () => {
    const s = await serve();
    try {
      const base = `http://127.0.0.1:${s.address().port}`;
      for (const [filename, expected] of [['Invoice Oct.pdf', 'Invoice Oct.pdf'], ['Invoice Oct', 'Invoice Oct.pdf']]) {
        const bytes = Buffer.from(`%PDF-1.7 ${filename} ${Date.now()}`);
        const id = await savedAt(base, PHOTO_AT, { bytes, mime: 'application/pdf', type: 'document', filename });
        const cd = (await fetch(`${base}/api/media/inbound/${id}?download=1`, asOperator)).headers.get('content-disposition');
        assert.equal(cd, `attachment; filename="${expected}"; filename*=UTF-8''${encodeURIComponent(expected)}`,
          `"${filename}" must download as "${expected}"`);
      }
    } finally { s.close(); }
  });

  // The mime on these rows is the customer's word. A name this route invents
  // must not end in .html or .exe because a stranger said so: the operator's
  // own machine decides what to RUN by the extension, not by the header.
  for (const [mime, head] of [['text/html', '<html><script>1</script></html>'], ['application/x-msdownload', 'MZ\x90\x00']]) {
    testAsync(`a nameless ${mime} file gains no extension from the type the customer declared`, async () => {
      const bytes = Buffer.from(`${head}${Date.now()}`);
      const s = await serve();
      try {
        const base = `http://127.0.0.1:${s.address().port}`;
        const id = await savedAt(base, PHOTO_AT, { bytes, mime, type: 'document' });
        const r = await fetch(`${base}/api/media/inbound/${id}?risk=accept`, asOperator);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('content-disposition'),
          `attachment; filename="WhatsApp Document 2026-10-24 at 19.22.55"; filename*=UTF-8''WhatsApp%20Document%202026-10-24%20at%2019.22.55`);
        assert.match(r.headers.get('content-type'), /application\/octet-stream/);
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
        assert.match(r.headers.get('content-security-policy'), /sandbox/);
      } finally { s.close(); }
    });
  }

  // ── Hardening: what has to be true before customer bytes reach this disk ─────
  console.log('\ninbound media — save hardening');
  {
    const { CLAMAV, MEDIA_LIMITS } = require('./src/config');

    testAsync('a saved file records its risk tier and what the bytes looked like', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`p${Date.now()}`)]);
      const id = seedInbound({ bytes, filename: 'holiday.jpg' });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      const row = getInbound(id);
      assert.equal(row.risk, 'safe');
      assert.equal(row.sniffed_mime, 'jpeg');
      assert.ok(row.risk_reason);
    });

    testAsync('an executable claiming to be a pdf is stored as block, not ok', async () => {
      const bytes = Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.from(`x${Date.now()}`)]);
      const id = seedInbound({ bytes, mime: 'application/pdf', type: 'document', filename: 'invoice.pdf' });
      const r = await withoutScanner(() => withToken(() =>
        withMeta(metaOk(bytes, 'application/pdf'), () => saveInbound(id))));
      assert.equal(r.ok, true, 'the operator asked for it, so it is fetched and stored');
      const row = getInbound(id);
      assert.equal(row.risk, 'block');
      assert.equal(row.sniffed_mime, 'exe');
      assert.ok(row.path, 'stored — the refusal happens at serve time, not save time');
    });

    testAsync('the sanitized extension is what reaches the filesystem path', async () => {
      const bytes = Buffer.from(`t${Date.now()}`);
      const id = seedInbound({ bytes, mime: 'text/plain', type: 'document', filename: 'notes.../../../etc/passwd' });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes, 'text/plain'), () => saveInbound(id))));
      const row = getInbound(id);
      assert.ok(!row.path.includes('/'), `stored filename must be a bare name, got ${row.path}`);
      assert.ok(!row.path.includes('..'));
      assert.ok(fsm.existsSync(inboundPath(row)));
    });

    testAsync('B15: a kept file whose bytes vanished reads as not saved, and Save fetches it again still kept', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`b15-${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      fsm.unlinkSync(inboundPath(getInbound(id)));
      const shown = inboxThread('910000000001').messages.find(m => m.id === id).media;
      assert.equal(shown.saved, false, 'a file missing from disk must offer Save, not a broken preview');
      let fetched = 0;
      const r = await withoutScanner(() => withToken(() => withMeta((url, o) => { fetched++; return metaOk(bytes)(url, o); }, () => saveInbound(id))));
      assert.equal(r.ok, true, r.error);
      assert.ok(fetched > 0, 'the bytes must be fetched again from WhatsApp, not reported as already here');
      const row = getInbound(id);
      assert.ok(fsm.existsSync(inboundPath(row)), 'the file is back on disk');
      assert.equal(row.provisional, 0, 'a file the operator kept stays kept after the re-fetch');
    });

    testAsync('B15: a Preview of a kept file whose bytes vanished does not demote it to the 24-hour clock', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`b15p-${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      fsm.unlinkSync(inboundPath(getInbound(id)));
      const r = await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id, { provisional: true }))));
      assert.equal(r.ok, true, r.error);
      assert.equal(getInbound(id).provisional, 0, 'kept was the operator\'s decision; a missing file does not undo it');
    });

    testAsync('a saved file is readable only by this process', async () => {
      const bytes = Buffer.from(`m${Date.now()}`);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      const mode = fsm.statSync(inboundPath(getInbound(id))).mode & 0o777;
      assert.equal(mode, 0o600, 'customer media must not be world-readable on a shared host');
    });

    testAsync('a response bigger than the cap is refused before it is written', async () => {
      const saved = MEDIA_LIMITS.maxBytes;
      MEDIA_LIMITS.maxBytes = 16;
      try {
        const bytes = Buffer.alloc(64, 7);
        const id = seedInbound({ bytes });
        const r = await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
        assert.equal(r.ok, false);
        assert.match(r.error, /limit/i);
        assert.equal(getInbound(id).path, null);
      } finally { MEDIA_LIMITS.maxBytes = saved; }
    });

    testAsync('a save is refused when the disk is nearly full', async () => {
      const saved = MEDIA_LIMITS.minFreeBytes;
      MEDIA_LIMITS.minFreeBytes = Number.MAX_SAFE_INTEGER;
      try {
        const bytes = Buffer.from(`d${Date.now()}`);
        const id = seedInbound({ bytes });
        const r = await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
        assert.equal(r.ok, false);
        assert.match(r.error, /disk space/i);
        assert.equal(getInbound(id).path, null);
      } finally { MEDIA_LIMITS.minFreeBytes = saved; }
    });

    testAsync('the free-space check is size-aware — an enormous claimed size is refused even though bavail alone looks fine', async () => {
      const savedFree = MEDIA_LIMITS.minFreeBytes, savedMax = MEDIA_LIMITS.maxBytes;
      // minFreeBytes at 0 means `free < 0` is never true, so only a check that
      // SUBTRACTS the incoming size can catch this. maxBytes is raised out of
      // the way so it is this check, not the separate size cap, under test.
      MEDIA_LIMITS.minFreeBytes = 0;
      MEDIA_LIMITS.maxBytes = Number.MAX_SAFE_INTEGER;
      const bytes = Buffer.from(`huge${Date.now()}`);
      const id = seedInbound({ bytes });
      const hugeMeta = url => url.includes('lookaside')
        ? { ok: true, status: 200, arrayBuffer: async () => bytes, headers: new Headers() }
        : { ok: true, status: 200, headers: new Headers(),
            json: async () => ({ url: 'https://lookaside.fbsbx.com/whatsapp/1', mime_type: 'image/jpeg',
                                  file_size: Number.MAX_SAFE_INTEGER }) };
      try {
        const r = await withoutScanner(() => withToken(() => withMeta(hugeMeta, () => saveInbound(id))));
        assert.equal(r.ok, false, 'no real disk has this much free space once the claimed size is subtracted');
        assert.match(r.error, /disk space/i);
      } finally { MEDIA_LIMITS.minFreeBytes = savedFree; MEDIA_LIMITS.maxBytes = savedMax; }
    });

    testAsync('with no scanner configured a save succeeds and says so', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`n${Date.now()}`)]);
      const id = seedInbound({ bytes });
      const r = await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      assert.equal(r.ok, true);
      assert.equal(getInbound(id).scan_status, 'skipped');
    });

    testAsync('a clean scan is recorded on the row', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`c${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withClamd('stream: OK\x00', () =>
        withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      const row = getInbound(id);
      assert.equal(row.scan_status, 'clean');
      assert.ok(row.scan_at > 0);
      assert.ok(row.path);
    });

    testAsync('an infected file is refused and its bytes never touch disk', async () => {
      const bytes = Buffer.from(`${EICAR}`);
      const id = seedInbound({ bytes, mime: 'text/plain', type: 'document', filename: 'eicar.txt' });
      const r = await withClamd('stream: Eicar-Test-Signature FOUND\x00', () =>
        withToken(() => withMeta(metaOk(bytes, 'text/plain'), () => saveInbound(id))));
      assert.equal(r.ok, false);
      assert.match(r.error, /malware/i);
      assert.match(r.error, /Eicar-Test-Signature/);
      const row = getInbound(id);
      assert.equal(row.path, null, 'nothing must be written for a signature hit');
      assert.equal(row.scan_status, 'infected');
      assert.equal(row.scan_signature, 'Eicar-Test-Signature');
    });

    testAsync('an infected row is never re-fetched, however often Save is clicked', async () => {
      const bytes = Buffer.from(`${EICAR}-again`);
      const id = seedInbound({ bytes, mime: 'text/plain', type: 'document', filename: 'eicar2.txt' });
      await withClamd('stream: Eicar-Test-Signature FOUND\x00', () =>
        withToken(() => withMeta(metaOk(bytes, 'text/plain'), () => saveInbound(id))));

      // No fetch stub at all: if saveInbound tried to reach Meta this would
      // throw or hang rather than returning the recorded refusal.
      const again = await saveInbound(id);
      assert.equal(again.ok, false);
      assert.equal(again.scan, 'infected');
    });

    testAsync('a configured scanner that is down refuses the save — it never reads as clean', async () => {
      const savedAddr = CLAMAV.address;
      CLAMAV.address = '127.0.0.1:1';
      try {
        const bytes = Buffer.from(`u${Date.now()}`);
        const id = seedInbound({ bytes });
        const r = await withToken(() => withMeta(metaOk(bytes), () => saveInbound(id)));
        assert.equal(r.ok, false);
        assert.match(r.error, /scanner/i);
        assert.equal(getInbound(id).path, null);
      } finally { CLAMAV.address = savedAddr; }
    });

    testAsync('a file past clamd size limit still saves, marked oversize', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`o${Date.now()}`)]);
      const id = seedInbound({ bytes });
      const r = await withClamd('INSTREAM size limit exceeded. ERROR\x00', () =>
        withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      assert.equal(r.ok, true, 'a legitimate large video must not be unsavable');
      assert.equal(getInbound(id).scan_status, 'oversize');
    });

    testAsync('rescanIfNeeded scans a skipped row once a scanner appears', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`r${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      assert.equal(getInbound(id).scan_status, 'skipped');

      const after = await withClamd('stream: OK\x00', () => rescanIfNeeded(getInbound(id)));
      assert.equal(after.scan_status, 'clean');
      assert.equal(getInbound(id).scan_status, 'clean');
    });

    testAsync('rescanIfNeeded deletes the file when a late scan finds malware', async () => {
      const bytes = Buffer.from(`${EICAR}-late`);
      const id = seedInbound({ bytes, mime: 'text/plain', type: 'document', filename: 'late.txt' });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes, 'text/plain'), () => saveInbound(id))));
      const file = inboundPath(getInbound(id));
      assert.ok(fsm.existsSync(file));

      const after = await withClamd('stream: Eicar-Test-Signature FOUND\x00', () => rescanIfNeeded(getInbound(id)));
      assert.equal(after.scan_status, 'infected');
      assert.equal(after.path, null);
      assert.ok(!fsm.existsSync(file), 'a late signature hit must remove the bytes, not just relabel them');
    });

    testAsync('rescanIfNeeded refuses a row whose path escapes MEDIA_DIR, and never reads or unlinks it', async () => {
      const pathx = require('path');
      const { MEDIA_DIR } = require('./src/config');
      // A REAL file one level above MEDIA_DIR — if the containment guard were
      // missing, this is exactly what a crafted `path` would get read and
      // (on an infected verdict) unlinked.
      const name    = `wa-outside-${process.pid}-${Date.now()}.txt`;
      const outside = pathx.join(MEDIA_DIR, '..', name);
      fsm.mkdirSync(pathx.dirname(outside), { recursive: true });
      fsm.writeFileSync(outside, 'not actually inbound media');
      const id = seedInbound({ bytes: Buffer.from('irrelevant') });
      db.prepare("UPDATE media SET path = ?, scan_status = 'skipped' WHERE media_id = ?")
        .run(pathx.join('..', name), id);
      try {
        const after = await withClamd('stream: Eicar-Test-Signature FOUND\x00', () => rescanIfNeeded(getInbound(id)));
        assert.equal(after.scan_status, 'skipped', 'the row is returned unchanged, not scanned');
        assert.ok(fsm.existsSync(outside), 'a file outside MEDIA_DIR must never be touched, let alone unlinked');
      } finally { fsm.unlinkSync(outside); }
    });

    testAsync('a transient rescan failure leaves the row retryable', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`f${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));

      // The daemon is configured but refuses the connection this once.
      const savedAddr = CLAMAV.address; CLAMAV.address = '127.0.0.1:1';
      let after;
      try { after = await rescanIfNeeded(getInbound(id)); }
      finally { CLAMAV.address = savedAddr; }
      assert.equal(after.scan_status, 'skipped',
        'persisting the error would make one restarting daemon mark the file permanently unscannable');

      // And the retry this function exists to provide still fires.
      const retried = await withClamd('stream: OK\x00', () => rescanIfNeeded(getInbound(id)));
      assert.equal(retried.scan_status, 'clean');
    });

    testAsync('rescanIfNeeded leaves an already-clean row alone', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`q${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withClamd('stream: OK\x00', () =>
        withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      const before = getInbound(id).scan_at;

      // A daemon that would report malware — but the row is already clean, so
      // it must never be asked.
      const after = await withClamd('stream: Would-Have-Failed FOUND\x00', () => rescanIfNeeded(getInbound(id)));
      assert.equal(after.scan_status, 'clean');
      assert.equal(after.scan_at, before, 'a clean row is not rescanned on every request');
    });
  }

  // ── Serving: the verdict is what decides inline / attachment / refusal ───────
  console.log('\ninbound media — serving by risk');
  {
    // The section above already proved saveInbound stores the verdict. These
    // set it directly so each test names exactly the tier it is about, rather
    // than hiding it behind a magic-byte fixture.
    const setRisk = (id, risk, scan = 'clean') =>
      db.prepare('UPDATE media SET risk = ?, scan_status = ? WHERE media_id = ?').run(risk, scan, id);

    const savedFile = async (opts = {}) => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
                                   Buffer.from(`s${Date.now()}${Math.random()}`)]);
      const id = seedInbound({ bytes, ...opts });
      await withoutScanner(() => withToken(() =>
        withMeta(metaOk(bytes, opts.mime || 'image/jpeg'), () => saveInbound(id))));
      return id;
    };

    const get = async (id, qs = '') => {
      const s = await serve();
      try {
        return await fetch(`http://127.0.0.1:${s.address().port}/api/media/inbound/${id}${qs}`, asOperator);
      } finally { s.close(); }
    };

    testAsync('a safe file still renders inline', async () => {
      const id = await savedFile();
      setRisk(id, 'safe');
      const r = await get(id);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^inline/);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.match(r.headers.get('content-security-policy'), /sandbox/);
    });

    testAsync('an ok file downloads as an attachment', async () => {
      const id = await savedFile({ mime: 'text/plain', type: 'document', filename: 'notes.txt' });
      setRisk(id, 'ok');
      const r = await get(id);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^attachment/);
    });

    // PDF is the single exception to "only tier safe renders inline". It is
    // narrow by construction, and each of these asserts one edge of it.
    testAsync('a classified ok PDF previews inline, sandboxed', async () => {
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: 'invoice.pdf' });
      setRisk(id, 'ok');
      const r = await get(id);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^inline/,
        'an operator should not have to download an invoice to find out whether it is the invoice');
      assert.match(r.headers.get('content-type'), /application\/pdf/);
      assert.match(r.headers.get('content-security-policy'), /sandbox/,
        'the sandbox is the whole reason this exception is affordable');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    });

    testAsync('the PDF exception does not extend to an unclassified row', async () => {
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: 'legacy.pdf' });
      db.prepare('UPDATE media SET risk = NULL WHERE media_id = ?').run(id);
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'NULL reads as ok, but nothing ever looked at these bytes — that is a default, not evidence');
    });

    testAsync('an oversize scan takes the PDF preview away too', async () => {
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: 'big.pdf' });
      setRisk(id, 'ok', 'oversize');
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'a file too big for the scanner is a file nobody vouched for, PDF or not');
    });

    testAsync('the PDF exception is keyed on the mime, not on the tier alone', async () => {
      const id = await savedFile({ mime: 'application/msword', type: 'document', filename: 'memo.doc' });
      setRisk(id, 'ok');
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'opening tier ok for PDF must not open it for every other document format');
    });

    testAsync('a warn file is always opaque bytes, never its declared type', async () => {
      const id = await savedFile({ mime: 'image/jpeg', filename: 'archive.zip' });
      setRisk(id, 'warn');
      const r = await get(id);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^attachment/);
      assert.match(r.headers.get('content-type'), /application\/octet-stream/);
    });

    testAsync('a block file is refused, and the refusal says why', async () => {
      const id = await savedFile({ mime: 'text/html', type: 'document', filename: 'page.html' });
      setRisk(id, 'block');
      const r = await get(id);
      assert.equal(r.status, 403);
      const body = await r.json();
      assert.equal(body.risk, 'block');
      assert.ok(body.reason, 'the operator has to be told what they would be accepting');
    });

    testAsync('risk=accept releases a block file as an attachment, never inline', async () => {
      const id = await savedFile({ mime: 'text/html', type: 'document', filename: 'page.html' });
      setRisk(id, 'block');
      const r = await get(id, '?risk=accept');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^attachment/);
      assert.match(r.headers.get('content-type'), /application\/octet-stream/);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.match(r.headers.get('content-security-policy'), /sandbox/);
    });

    testAsync('risk=accept is not a general override — it cannot force inline', async () => {
      const id = await savedFile({ mime: 'image/jpeg' });
      setRisk(id, 'block');
      const r = await get(id, '?risk=accept');
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'an image mime on a blocked row must not buy back inline rendering');
      assert.match(r.headers.get('content-type'), /application\/octet-stream/);
    });

    testAsync('an oversize scan floors the tier at warn — a safe image stops rendering inline', async () => {
      const id = await savedFile();
      setRisk(id, 'safe', 'oversize');
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'a file too big for the scanner is a file nobody vouched for');
    });

    testAsync('?download=1 forces an attachment even for a safe file', async () => {
      const id = await savedFile();
      setRisk(id, 'safe');
      const r = await get(id, '?download=1');
      assert.match(r.headers.get('content-disposition'), /^attachment/);
    });

    testAsync('a row with no verdict at all is treated as ok, not safe', async () => {
      const id = await savedFile();
      db.prepare('UPDATE media SET risk = NULL WHERE media_id = ?').run(id);
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /^attachment/,
        'a row saved before this feature existed must not inherit inline rendering');
    });

    testAsync('an infected row is refused at serve time too', async () => {
      const id = await savedFile();
      db.prepare("UPDATE media SET scan_status = 'infected', scan_signature = 'Test-Sig' WHERE media_id = ?").run(id);
      const r = await get(id);
      assert.equal(r.status, 403);
      assert.equal((await r.json()).scan, 'infected');
    });

    testAsync('the filename is sent RFC5987-encoded so a unicode name survives', async () => {
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: 'फ़ाइल.pdf' });
      setRisk(id, 'ok');
      const r = await get(id);
      assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''/);
    });

    testAsync('a quote in a customer filename cannot break out of the header', async () => {
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: 'a";x=1;b="c.pdf' });
      setRisk(id, 'ok');
      const r = await get(id);
      const cd = r.headers.get('content-disposition');
      assert.ok(cd, 'the header must still be parseable at all');
      assert.equal((cd.match(/"/g) || []).length, 2, 'exactly one quoted filename, no injected parameters');
    });

    testAsync("an apostrophe cannot split the RFC5987 filename*", async () => {
      // The apostrophe is ext-value's own delimiter, and encodeURIComponent
      // leaves it alone — so an unencoded one turns filename*=UTF-8''x into a
      // header a parser reads differently than intended.
      const id = await savedFile({ mime: 'application/pdf', type: 'document', filename: "o'brien's (final)!.pdf" });
      setRisk(id, 'ok');
      const r = await get(id);
      const star = r.headers.get('content-disposition').split("filename*=")[1];
      assert.equal(star.split("'").length - 1, 2, "exactly the two delimiters of UTF-8''<value>");
      assert.equal(decodeURIComponent(star.split("''")[1]), "o'brien's (final)!.pdf",
        'and it must still round-trip to the real name');
    });
  }

  // ── Retention: our 90-day clock, not Meta's 30-day one ──────────────────────
  console.log('\ninbound media — retention');
  {
    const { MEDIA_LIMITS } = require('./src/config');
    const DAY = 24 * 60 * 60 * 1000;
    const age = (id, ms) => db.prepare('UPDATE media SET downloaded_at = ? WHERE media_id = ?')
      .run(Date.now() - ms, id);

    // The sweep runs on its own tick, not on demand, so how OFTEN it ticks is
    // what actually bounds the preview promise below — a daily tick could only
    // ever be as tight as the DAY, whatever previewHours said.
    test('the sweep ticks hourly, so a previewHours as low as 1 is never outlived by the tick itself', () => {
      assert.ok(SWEEP_EVERY_MS <= 60 * 60 * 1000,
        'previewHours can be configured down to 1; a coarser tick would let a preview sit unswept past its own promised hour before the sweep ever looks at it');
    });

    const saveOne = async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
                                   Buffer.from(`k${Date.now()}${Math.random()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      return id;
    };

    testAsync('a file older than the window is unlinked and the row keeps its history', async () => {
      const id = await saveOne();
      const file = inboundPath(getInbound(id));
      age(id, 91 * DAY);

      const r = sweepMedia();
      assert.ok(r.swept >= 1);
      assert.ok(!fsm.existsSync(file), 'the bytes must actually leave the disk');

      const row = getInbound(id);
      assert.equal(row.path, null, 'path clears so the bubble reverts to a Save button');
      assert.ok(row.media_id, 'the row itself survives — message history is not media');
      assert.equal(row.risk, 'safe', 'the verdict survives too, so a re-save need not re-derive it');
    });

    // The two stores have two lifetimes and must never be confused. `media` is
    // what customers sent us, lives in MEDIA_DIR and is on a 90-day clock;
    // `media_assets` is what the operator uploaded, lives in UPLOAD_DIR and is
    // never swept. This guards a property that already holds — it exists so a
    // later change to retention.js cannot quietly break it, because deleting an
    // operator's price list is silent and unrecoverable.
    testAsync('the sweep never touches an operator upload', async () => {
      const up = saveUpload({ buffer: Buffer.from(`%PDF-1.7 keep me ${Math.random()}`),
                              originalname: 'price-list.pdf', mimetype: 'application/pdf' });
      assert.equal(up.ok, true, up.error);
      const file = assetPath(up.asset);
      assert.ok(fsm.existsSync(file), 'the fixture has to exist before the sweep to prove anything');

      // An inbound file old enough to actually make the sweep do work, so this
      // is not passing merely because nothing was swept at all.
      const id = await saveOne();
      age(id, 400 * DAY);
      const r = sweepMedia();
      assert.ok(r.swept >= 1, 'the sweep must have run for real');

      assert.ok(fsm.existsSync(file),
        'UPLOAD_DIR holds files the operator owns and is still sending — only MEDIA_DIR is on a clock');
      assert.ok(getAsset(up.asset.id),
        'and the row survives too, or the library would lose a file whose bytes are still there');
    });

    testAsync('a file inside the window is left alone', async () => {
      const id = await saveOne();
      const file = inboundPath(getInbound(id));
      age(id, 89 * DAY);

      sweepMedia();
      assert.ok(fsm.existsSync(file));
      assert.ok(getInbound(id).path);
    });

    testAsync('the window is configurable', async () => {
      const saved = MEDIA_LIMITS.retentionDays;
      MEDIA_LIMITS.retentionDays = 1;
      try {
        const id = await saveOne();
        age(id, 2 * DAY);
        sweepMedia();
        assert.equal(getInbound(id).path, null);
      } finally { MEDIA_LIMITS.retentionDays = saved; }
    });

    // ── Preview: fetched to be looked at, not to be kept ──────────────────────
    // The whole point of the flag is that it changes the CLOCK and nothing else.
    // Each of these pins one half of that sentence.
    const HOUR = 60 * 60 * 1000;

    const previewOne = async (opts = {}) => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
                                   Buffer.from(`p${Date.now()}${Math.random()}`)]);
      const id = seedInbound({ bytes, ...opts });
      await withoutScanner(() => withToken(() =>
        withMeta(metaOk(bytes, opts.mime), () => saveInbound(id, { provisional: true }))));
      return id;
    };

    testAsync('a previewed file is still scanned and classified like any other', async () => {
      const id = await previewOne();
      const row = getInbound(id);
      assert.equal(row.provisional, 1, 'it is on the short clock');
      assert.equal(row.risk, 'safe', 'but it went through classify() all the same');
      assert.ok(row.risk_reason, 'and carries the sentence the UI renders');
      assert.ok(row.path, 'the bytes are genuinely here — a preview cannot render what was not fetched');
    });

    testAsync('a preview nobody keeps is swept in hours, not days', async () => {
      const id = await previewOne();
      const file = inboundPath(getInbound(id));
      age(id, MEDIA_LIMITS.previewHours * HOUR + HOUR);

      sweepMedia();
      assert.ok(!fsm.existsSync(file), 'browsing a thread must not quietly build a permanent archive');
      assert.equal(getInbound(id).path, null);
    });

    testAsync('a preview inside its window survives the 90-day sweep', async () => {
      const id = await previewOne();
      age(id, 1 * HOUR);
      sweepMedia();
      assert.ok(getInbound(id).path, 'an operator who looked an hour ago is still looking');
    });

    testAsync('Keep moves a preview onto the 90-day clock', async () => {
      const id = await previewOne();
      assert.equal(keepInbound(id).ok, true);
      assert.equal(getInbound(id).provisional, 0);

      age(id, MEDIA_LIMITS.previewHours * HOUR + HOUR);
      sweepMedia();
      assert.ok(getInbound(id).path, 'the short clock must not still apply to a file someone kept');
    });

    testAsync('Discard removes the bytes and reverts the bubble', async () => {
      const id = await previewOne();
      const file = inboundPath(getInbound(id));
      assert.equal(discardInbound(id).ok, true);
      assert.ok(!fsm.existsSync(file));

      const row = getInbound(id);
      assert.equal(row.path, null);
      assert.equal(row.provisional, 0, 'a row with no bytes is not "provisionally saved", it is unsaved');
    });

    testAsync('Discard refuses a file that was kept on purpose', async () => {
      const id = await previewOne();
      keepInbound(id);
      const file = inboundPath(getInbound(id));

      const r = discardInbound(id);
      assert.equal(r.ok, false);
      assert.match(r.error, /kept on purpose/);
      assert.ok(fsm.existsSync(file), 'the one thing this must never do is delete a kept file');
    });

    testAsync('Discard leaves bytes a second message still points at', async () => {
      // Same bytes, two media rows — a forwarded photo. Files are named for
      // their own sha256, so both rows are one file on disk.
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('shared-preview')]);
      const a = seedInbound({ bytes });
      const b = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(a))));
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () =>
        saveInbound(b, { provisional: true }))));

      const file = inboundPath(getInbound(a));
      assert.equal(discardInbound(b).ok, true);
      assert.equal(getInbound(b).path, null, 'the discarded row lets go');
      assert.ok(fsm.existsSync(file), 'but the kept row must not be left 404ing on click');
      assert.ok(getInbound(a).path, 'and must still claim the file');
    });

    testAsync('Preview on an already-kept file does not demote it', async () => {
      const id = await saveOne();
      const r = await withoutScanner(() => withToken(() =>
        withMeta(metaOk(Buffer.from('x')), () => saveInbound(id, { provisional: true }))));
      assert.equal(r.ok, true);
      assert.equal(getInbound(id).provisional, 0,
        'a Preview click must not put a 24-hour clock on something kept on purpose');
    });

    // The mirror of the test above: Save on an already-previewed row must not
    // re-fetch bytes already on disk, but it DOES have to drop the 24-hour
    // preview clock — Preview and Save are the same fetch on different clocks.
    testAsync('Save on an already-previewed row promotes it without re-fetching', async () => {
      const id = await previewOne();
      assert.equal(getInbound(id).provisional, 1, 'starts on the short preview clock');
      const r = await withMeta(() => { throw new Error('Save must not re-fetch bytes already on disk'); },
        () => saveInbound(id, { provisional: false }));
      assert.equal(r.ok, true, r.error);
      assert.equal(r.promoted, true, 'the route needs to know this was a promotion, not a fresh save');
      assert.equal(getInbound(id).provisional, 0, 'Save moves it onto the 90-day clock like any other kept file');
    });

    testAsync('Keep refuses a row with nothing on disk', () => {
      const id = seedInbound({ bytes: Buffer.from([0xff, 0xd8, 0xff, 0x01]) });
      const r = keepInbound(id);
      assert.equal(r.ok, false);
      assert.match(r.error, /preview or save it first/);
    });

    testAsync('a swept file can be saved again from Meta', async () => {
      // Same bytes on the second fetch, because the row still carries the
      // sha256 the webhook recorded — a sweep clears the file, never the
      // receipt, so a re-download that does not match is still refused.
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`again${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));

      age(id, 91 * DAY);
      sweepMedia();
      assert.equal(getInbound(id).path, null);

      // The message itself is recent here, so Meta still has it. The point is
      // that a swept row is savable at all rather than permanently blank.
      const again = await withoutScanner(() => withToken(() =>
        withMeta(metaOk(bytes), () => saveInbound(id))));
      assert.equal(again.ok, true);
      assert.ok(getInbound(id).path);
    });

    test('a row whose file is already gone is cleaned up without an error', () => {
      db.prepare(`INSERT OR REPLACE INTO media (media_id, wamid, mime_type, path, downloaded_at)
                  VALUES ('mid.ghost', 'wamid.ghost', 'image/jpeg', 'not-on-disk.jpg', 1)`).run();
      const r = sweepMedia();
      assert.equal(r.errors, 0, 'a missing file is the expected end state, not a failure');
      assert.equal(db.prepare("SELECT path FROM media WHERE media_id = 'mid.ghost'").get().path, null);
    });

    test('a path that escapes the media directory is refused, not unlinked', () => {
      db.prepare(`INSERT OR REPLACE INTO media (media_id, wamid, mime_type, path, downloaded_at)
                  VALUES ('mid.escape', 'wamid.escape', 'image/jpeg', '../../../etc/hosts', 1)`).run();
      const r = sweepMedia();
      assert.ok(r.errors >= 1, 'a tampered path must be reported, never followed');
      assert.equal(db.prepare("SELECT path FROM media WHERE media_id = 'mid.escape'").get().path,
        '../../../etc/hosts', 'and it must not be quietly cleared either');
      db.prepare("DELETE FROM media WHERE media_id = 'mid.escape'").run();
    });

    test('sweeping twice is a no-op the second time', () => {
      sweepMedia();
      const second = sweepMedia();
      assert.equal(second.swept, 0);
      assert.equal(second.errors, 0);
    });

    test('a never-downloaded row is not swept', () => {
      db.prepare(`INSERT OR REPLACE INTO media (media_id, wamid, mime_type, path, downloaded_at)
                  VALUES ('mid.neversaved', 'wamid.neversaved', 'image/jpeg', NULL, NULL)`).run();
      sweepMedia();
      assert.equal(db.prepare("SELECT path FROM media WHERE media_id = 'mid.neversaved'").get().path, null);
    });

    // Saved files are named for their own sha256, so identical bytes arriving
    // twice — a forwarded photo, one price list sent to two customers — are two
    // rows over one file with two independent 90-day clocks. The sweep used to
    // unlink on behalf of whichever row expired first, leaving the other one
    // still reporting `saved`, still rendering a preview, and 404ing on click.
    testAsync('an expiring row does not unlink a file another row still points at', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
                                   Buffer.from(`shared${Date.now()}`)]);
      const first  = seedInbound({ bytes });
      const second = seedInbound({ bytes });
      const save = id => withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      await save(first);
      await save(second);

      const file = inboundPath(getInbound(first));
      assert.equal(getInbound(second).path, getInbound(first).path,
        'identical bytes must dedupe onto one file — that is the premise of this test');

      age(first, 91 * DAY);
      sweepMedia();

      assert.equal(getInbound(first).path, null, 'the expired row still retires');
      assert.ok(getInbound(second).path, 'the row inside its own window keeps its claim');
      assert.ok(fsm.existsSync(file), 'and the bytes it claims are still there');

      // Last row out turns off the lights.
      age(second, 91 * DAY);
      sweepMedia();
      assert.equal(getInbound(second).path, null);
      assert.ok(!fsm.existsSync(file), 'once nobody points at it, the file goes');
    });

    testAsync('a later infection verdict condemns every row over the same bytes', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
                                   Buffer.from(`twins${Date.now()}`)]);
      const first  = seedInbound({ bytes });
      const second = seedInbound({ bytes });
      const save = id => withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      await save(first);
      await save(second);
      const file = inboundPath(getInbound(first));

      // Both rows are `skipped` — saved before a scanner existed. Installing one
      // and asking for the first row is what triggers the rescan.
      await withClamd('stream: Twin-Test-Signature FOUND\x00',
        () => rescanIfNeeded(getInbound(first)));

      assert.equal(getInbound(first).scan_status,  'infected');
      assert.equal(getInbound(second).scan_status, 'infected',
        'the sibling is the same malware — leaving it `skipped` over deleted bytes is a lie');
      assert.equal(getInbound(second).path, null);
      assert.ok(!fsm.existsSync(file));
    });
  }

  // ── Saved by itself, and kept for good ──────────────────────────────────────
  // Two settings of their own: WA_MEDIA_AUTOSAVE=on, and WA_MEDIA_RETENTION_DAYS=forever.
  console.log('\ninbound media — saved by itself as it arrives, and kept for good');
  {
    const { MEDIA_LIMITS } = require('./src/config');
    const { processEnvelope } = require('./src/services/ingest');
    const autosave = require('./src/services/autosave');
    const { setIO } = require('./src/state');
    const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, FROM = '910000000001';
    const photo = words => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`${words} ${Math.random()}`)]);
    const entryOf = id => inboxThread(FROM).messages.find(m => m.media?.mediaId === id).media;
    const listed = id => listStored().inbound.find(r => r.id === id);
    const agedBy = (id, ms) => db.prepare('UPDATE media SET downloaded_at = ? WHERE media_id = ?').run(Date.now() - ms, id);

    // The settings for one test, which starts with nothing left waiting by the tests before it. has: what Meta answers for a file, its bytes
    // or an error to throw. asked: the files Meta was asked for, in order.
    const keeping = (fn, { on = true, days = Infinity } = {}) => async () => {
      const was = { ...MEDIA_LIMITS }, has = {}, asked = [];
      db.exec('DELETE FROM media WHERE path IS NULL');
      Object.assign(MEDIA_LIMITS, { autosave: on, retentionDays: days });
      const meta = async url => {
        const id = decodeURIComponent(url.split('/').at(-1)), file = has[id];
        if (url.includes('graph.facebook.com')) asked.push(id);
        if (file instanceof Error) throw file;
        return url.includes('lookaside') ? { ok: true, status: 200, arrayBuffer: async () => file }
          : { ok: true, status: 200, json: async () => ({ url: `https://lookaside.fbsbx.com/whatsapp/${id}`, file_size: file.length, sha256: sha(file) }) };
      };
      // As production gets it: a webhook of Meta's, through the ingest path. `fails`: what Meta answers for now instead of the file.
      const arrives = (bytes, { fails, ageMs = 0, type = 'image', mime = 'image/jpeg', filename } = {}) => {
        const id = `mid.auto.${++n}`;
        has[id] = fails ?? bytes;
        processEnvelope({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
          messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: CFG.phoneNumberId }, contacts: [{ wa_id: FROM, profile: { name: 'Media Tester' } }],
          messages: [{ id, from: FROM, timestamp: String(Math.floor((Date.now() - ageMs) / 1000)), type,
            [type]: { id, mime_type: mime, sha256: crypto.createHash('sha256').update(bytes).digest('base64'), file_size: bytes.length, ...(filename && { filename }) } }] } }] }] });
        return id;
      };
      // The last look ends before Meta's stand-in is gone.
      const all = async () => { try { await fn({ arrives, has, asked }); } finally { await autosave.look(); } };
      try { await withoutScanner(() => withToken(() => withMeta(meta, all))); } finally { Object.assign(MEDIA_LIMITS, was); }
    };

    testAsync('switched off, as it ships, nothing is fetched until somebody asks', keeping(async ({ arrives, asked }) => {
      const id = arrives(photo('nobody asked'));
      await autosave.look();
      assert.deepEqual([asked, getInbound(id).path], [[], null]);
      assert.equal(entryOf(id).unsaved, null, 'and the chat does not promise it');
    }, { on: false }));

    testAsync('switched on, what arrives is saved at once, through every check, and an open chat is told', keeping(async ({ arrives, has }) => {
      const heard = [];
      const ids = [arrives(photo('one')), arrives(Buffer.from(`%PDF-1.7 ${Math.random()}`), { type: 'document', mime: 'application/pdf', filename: 'Invoice 12.pdf' })];
      setIO({ emit: event => heard.push(event) });
      try { await autosave.look(); } finally { setIO(require('./server').io); }
      for (const [i, id] of ids.entries()) {
        const row = getInbound(id);
        assert.deepEqual([row.provisional, row.risk, row.scan_status], [0, ['safe', 'ok'][i], 'skipped'], 'kept, and checked like any other');
        assert.ok(fsm.readFileSync(inboundPath(row)).equals(has[id]));
        assert.equal(entryOf(id).saved, true);
      }
      assert.deepEqual(heard.filter(e => e === 'inbox'), ['inbox'], 'once for all of them');
    }));

    testAsync('what cannot be saved is tried again by itself: said once, shown in the chat, and in nobody\'s way', keeping(async ({ arrives, has, asked }) => {
      const mark = logMark(), now = Date.now(), bytes = photo('the first');
      const a = arrives(bytes, { fails: new TypeError('fetch failed') }), b = arrives(photo('the second'));
      MEDIA_LIMITS.autosave = true;
      await autosave.look(now);
      assert.deepEqual(asked, [a], 'whatever is wrong would meet the next one too, so this look ends');
      assert.match(entryOf(a).unsaved, /fetch failed/);
      assert.equal(entryOf(b).unsaved, '', 'its turn is still to come');
      await autosave.look(now);
      assert.deepEqual([asked, !!getInbound(b).path], [[a, b], true], 'the one that failed waits, and the other goes');
      await autosave.look(now + 3 * MINUTE);
      await autosave.look(now + 4 * MINUTE);
      assert.deepEqual(asked, [a, b, a], 'each time it waits longer');
      assert.equal(logsAfter(mark).filter(l => /could not be saved/.test(l.msg)).length, 1, 'an outage of hours is one line in the log');
      has[a] = bytes;
      await autosave.look(now + 10 * MINUTE);
      assert.deepEqual([!!getInbound(a).path, entryOf(a).unsaved], [true, null]);
    }, { on: false }));

    testAsync('not asked for again: malware, what Meta has deleted, and what somebody deleted here', keeping(async ({ arrives, asked }) => {
      const virus = await withClamd('stream: Test-Signature FOUND\x00', async () => { const id = arrives(photo('a virus')); await autosave.look(); return id; });
      const old = arrives(photo('too old'), { ageMs: INBOUND_TTL_MS + MINUTE }), gone = arrives(photo('deleted by hand'));
      await autosave.look();
      assert.deepEqual([asked, getInbound(old).path], [[virus, gone], null]);
      assert.equal(removeMany([{ store: 'inbound', id: gone }]).removed, 1);
      await autosave.look(Date.now() + DAY);
      assert.equal(asked.length, 2, 'or a file nobody may keep would be back within the minute');
      assert.match(entryOf(virus).unsaved, /malware/);
      assert.ok(entryOf(gone).deletedAt, 'the chat says that it was deleted here, not that Meta lost it');
      assert.equal((await saveInbound(gone)).ok, true, 'deleted by mistake, Save brings it back for as long as Meta has it');
      assert.equal(entryOf(gone).deletedAt, null);
    }));

    testAsync('switching it on keeps what was only previewed, and fetches what Meta still has', keeping(async ({ arrives, asked }) => {
      const [previewed, swept, never] = ['previewed', 'previewed and swept', 'never opened'].map(w => arrives(photo(w)));
      for (const id of [previewed, swept]) await saveInbound(id, { provisional: true });
      agedBy(swept, MEDIA_LIMITS.previewHours * HOUR + HOUR);
      sweepMedia();
      assert.equal(getInbound(swept).path, null);
      MEDIA_LIMITS.autosave = true;
      const timer = autosave.start();
      try { await autosave.look(); } finally { clearInterval(timer); }
      for (const id of [previewed, swept, never]) assert.deepEqual([!!getInbound(id).path, getInbound(id).provisional], [true, 0]);
      assert.deepEqual(asked, [previewed, swept, swept, never], 'what is here already is not fetched again');
    }, { on: false }));

    testAsync('switched on, neither a Preview nor a forward takes a file away again', keeping(async ({ arrives }) => {
      MEDIA_LIMITS.autosave = false;
      const id = arrives(photo('asked for by a forward'));
      MEDIA_LIMITS.autosave = true;
      assert.equal((await saveInbound(id, { provisional: true })).ok, true);
      assert.equal(getInbound(id).provisional, 0);
      const r = discardInbound(id);                       // what a forward does once it has sent the file
      assert.deepEqual([r.ok, /kept on purpose/.test(r.error), !!getInbound(id).path], [false, true, true]);
    }));

    testAsync('deleted by hand, a file is not kept again because a forward still wanted it', keeping(async ({ arrives, asked }) => {
      const id = arrives(photo('deleted while its forward waits'));
      await autosave.look();
      removeMany([{ store: 'inbound', id }]);
      assert.equal((await saveInbound(id, { provisional: true })).ok, true);
      assert.equal(getInbound(id).provisional, 1, 'here for as long as the forward needs it');
      assert.equal(discardInbound(id).ok, true);
      await autosave.look();
      assert.deepEqual([getInbound(id).path, asked.length, !!entryOf(id).deletedAt], [null, 2, true]);
      await saveInbound(id, { provisional: true });
      assert.equal(keepInbound(id).ok, true);
      assert.equal(getInbound(id).deleted_at, null, 'Keep is a decision too, and the newer one');
    }));

    testAsync('the Storage page opens a file by the same verdict as its chat', keeping(async ({ arrives }) => {
      const id = arrives(photo('too large for the scanner'));
      await autosave.look();
      assert.equal(listed(id).risk, 'safe');
      db.prepare("UPDATE media SET scan_status = 'oversize' WHERE media_id = ?").run(id);
      assert.deepEqual([listed(id).risk, entryOf(id).risk], ['warn', 'warn']);
    }));

    testAsync('with a window shorter than Meta\'s week, a file that was swept stays away', keeping(async ({ arrives, asked }) => {
      const id = arrives(photo('kept for a day'));
      await autosave.look();
      agedBy(id, 2 * DAY);
      sweepMedia();
      await autosave.look(Date.now() + DAY);
      assert.deepEqual([asked, getInbound(id).path], [[id], null], 'fetched again it would be here for longer than the window says');
      assert.ok(entryOf(id).deletedAt);
    }, { days: 1 }));

    testAsync('kept for good, no sweep takes a file however old it is, and a preview still goes in hours', keeping(async ({ arrives }) => {
      const kept = arrives(photo('ten years old')), previewed = arrives(photo('only looked at'));
      await saveInbound(kept);
      await saveInbound(previewed, { provisional: true });
      for (const id of [kept, previewed]) agedBy(id, 3650 * DAY);
      const { retention, breakdown } = JSON.parse(JSON.stringify(overview()));
      assert.deepEqual([retention.days, retention.due.files], [null, 1], 'only the preview is due');
      assert.equal(breakdown.kept.deletable, true);
      sweepMedia();
      assert.deepEqual([!!getInbound(kept).path, getInbound(previewed).path], [true, null]);
    }, { on: false }));

    testAsync('kept for good, a file goes only by hand, on the Storage page', keeping(async ({ arrives }) => {
      const bytes = photo('sent twice'), one = arrives(bytes), two = arrives(bytes), file = () => inboundPath(getInbound(two));
      for (const id of [one, two]) await saveInbound(id);
      assert.deepEqual([listed(one).deletable, listed(one).expiresAt, /for good/.test(listed(one).why)], [true, null, true]);
      assert.match(discardInbound(one, { byHand: true }).error, /kept on purpose.*Storage page/, 'the button in a chat that is scrolled quickly cannot');
      assert.equal(removeMany([{ store: 'inbound', id: one }]).removed, 1);
      assert.deepEqual([getInbound(one).path, fsm.existsSync(file())], [null, true], 'the other message has the same file');
      const last = file(), r = removeMany([{ store: 'inbound', id: two }]);
      assert.deepEqual([r.removed, r.freed, fsm.existsSync(last)], [1, bytes.length, false]);
      assert.equal(entryOf(two).saved, false, 'the message itself stays');
    }, { on: false }));

    testAsync('Storage and Diagnostics count what is not saved yet, and say why', keeping(async ({ arrives }) => {
      assert.deepEqual(overview().retention.unsaved, { files: 0, why: null, until: null });
      for (const ageMs of [DAY, 0]) arrives(photo('waits'), { fails: new TypeError('fetch failed'), ageMs });
      await autosave.look();
      const { files, why, until } = overview().retention.unsaved;
      assert.deepEqual([files, /fetch failed/.test(why), Math.round((until - Date.now()) / DAY)], [2, true, 6], 'and until when it can be put right');
      assert.deepEqual(require('./src/services/diagnostics').snapshot().storage.unsaved, overview().retention.unsaved);
      MEDIA_LIMITS.autosave = false;
      assert.equal(overview().retention.unsaved, null, 'switched off, a file that is not here is nothing to report');
      MEDIA_LIMITS.autosave = true;
    }));
  }

  // ── What the thread hands the UI ────────────────────────────────────────────
  console.log('\ninbound media — what the thread hands the UI');
  {
    const entryFor = id => inboxThread('910000000001').messages
      .find(m => m.media && m.media.mediaId === id);

    testAsync('a thread entry carries the risk verdict the UI renders from', async () => {
      const bytes = Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.from(`w${Date.now()}`)]);
      const id = seedInbound({ bytes, mime: 'application/pdf', type: 'document', filename: 'invoice.pdf' });
      await withoutScanner(() => withToken(() =>
        withMeta(metaOk(bytes, 'application/pdf'), () => saveInbound(id))));

      const e = entryFor(id);
      assert.ok(e, 'the message with this media must be in the thread');
      assert.equal(e.media.risk, 'block');
      assert.equal(e.media.scanStatus, 'skipped');
      assert.ok(e.media.riskReason, 'the UI needs a sentence, not just a tier name');
    });

    testAsync('a scanned safe photo reports clean', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`g${Date.now()}`)]);
      const id = seedInbound({ bytes, filename: 'photo.jpg' });
      await withClamd('stream: OK\x00', () =>
        withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));

      const e = entryFor(id);
      assert.equal(e.media.risk, 'safe');
      assert.equal(e.media.scanStatus, 'clean');
    });

    test('an unsaved media entry reports no verdict rather than a wrong one', () => {
      const id = seedInbound({ bytes: Buffer.from(`v${Date.now()}`) });
      const e = entryFor(id);
      assert.equal(e.media.saved, false);
      assert.equal(e.media.risk, null, 'a red warning on a file nothing has looked at would be a lie');
      assert.equal(e.media.scanStatus, null);
    });

    // The bug this catches: the oversize floor lived only in the serve route,
    // so the UI still saw `safe`, rendered an <img>, and the server answered
    // with an attachment. The visible symptom is a broken image icon.
    testAsync('an oversize row reads as warn in the thread, matching what the route serves', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`z${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withClamd('INSTREAM size limit exceeded. ERROR\x00', () =>
        withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      assert.equal(getInbound(id).risk, 'safe', 'the stored tier is still what the bytes said');

      const e = entryFor(id);
      assert.equal(e.media.risk, 'warn', 'but the UI must see what the route will actually do');
      assert.equal(e.media.scanStatus, 'oversize');

      const s = await serve();
      try {
        const r = await fetch(`http://127.0.0.1:${s.address().port}/api/media/inbound/${id}`, asOperator);
        assert.match(r.headers.get('content-disposition'), /^attachment/,
          'route and thread must agree, or the inbox renders a broken image');
      } finally { s.close(); }
    });

    testAsync('a saved row from before this feature reads as ok, never safe', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`h${Date.now()}`)]);
      const id = seedInbound({ bytes });
      await withoutScanner(() => withToken(() => withMeta(metaOk(bytes), () => saveInbound(id))));
      db.prepare('UPDATE media SET risk = NULL, scan_status = NULL WHERE media_id = ?').run(id);

      const e = entryFor(id);
      assert.equal(e.media.risk, 'ok');
      assert.equal(e.media.scanStatus, 'skipped');
    });
  }
}

console.log('\nfile risk classification');
{
  const { classify, sniff, extOf, worst, TIERS } = require('./server');
  const TIERSET = new Set(TIERS);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
  const png  = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pdf  = Buffer.from('%PDF-1.7\n');
  const mz   = Buffer.from('MZ\x90\x00\x03\x00\x00\x00');
  const elf  = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]);
  const zip  = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const html = Buffer.from('<!DOCTYPE html><script>alert(1)</script>');
  const mp4  = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42')]);

  test('worst() orders the tiers by severity', () => {
    assert.equal(worst('safe', 'ok'), 'ok');
    assert.equal(worst('block', 'safe'), 'block');
    assert.equal(worst('warn', 'ok'), 'warn');
    assert.equal(worst('safe', 'safe'), 'safe');
  });

  test('sniff() recognises the formats the table claims to', () => {
    assert.equal(sniff(jpeg), 'jpeg');
    assert.equal(sniff(png),  'png');
    assert.equal(sniff(pdf),  'pdf');
    assert.equal(sniff(mz),   'exe');
    assert.equal(sniff(elf),  'elf');
    assert.equal(sniff(zip),  'zip');
    assert.equal(sniff(ole2), 'ole2');
    assert.equal(sniff(html), 'html');
    assert.equal(sniff(mp4),  'mp4');
    assert.equal(sniff(Buffer.from('OggS\x00\x02\x00\x00')), 'ogg');
    assert.equal(sniff(Buffer.from('#!AMR\n')), 'amr');
    assert.equal(sniff(Buffer.from('#!/bin/sh\nrm -rf /')), 'script');
    assert.equal(sniff(Buffer.from('nothing recognisable at all')), null);
    assert.equal(sniff(Buffer.alloc(0)), null);
    assert.equal(sniff(null), null);
  });

  test('extOf() strips anything that could reach a filesystem path', () => {
    assert.equal(extOf('holiday.JPG'), '.jpg');
    assert.equal(extOf('report.pdf'), '.pdf');
    assert.equal(extOf('no-extension'), '');
    assert.equal(extOf('../../../etc/passwd'), '');
    assert.equal(extOf('evil.'), '');
    assert.equal(extOf('evil..'), '');
    assert.equal(extOf('a.' + 'x'.repeat(50)), '');   // over 10 chars is not an extension
    assert.equal(extOf('shell.sh; rm -rf /'), '');
    assert.equal(extOf('x.tar/../../y'), '');
    assert.equal(extOf(null), '');
  });

  test('a genuine photo classifies safe', () => {
    const v = classify({ mime: 'image/jpeg', filename: 'holiday.jpg', bytes: jpeg });
    assert.equal(v.tier, 'safe');
    assert.equal(v.sniffed, 'jpeg');
  });

  test('a voice note with codec parameters still classifies safe', () => {
    const ogg = Buffer.from('OggS\x00\x02\x00\x00');
    assert.equal(classify({ mime: 'audio/ogg; codecs=opus', filename: undefined, bytes: ogg }).tier, 'safe');
  });

  // A video shared as a document keeps the container it was recorded in. Both
  // of these mimes were missing from the table, so they voted `ok` as
  // unrecognised — and a video that can never reach `safe` can never preview,
  // however clean its bytes are.
  test('a quicktime video from an iPhone classifies safe', () => {
    const mov = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ')]);
    const v = classify({ mime: 'video/quicktime', filename: 'IMG_4021.mov', bytes: mov });
    assert.equal(v.tier, 'safe', 'a .mov that sniffs as an ISO container has evidence from all three signals');
    assert.equal(v.sniffed, 'mp4');
  });

  test('a webm video classifies safe on its EBML header', () => {
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('\x01\x00\x00\x00')]);
    const v = classify({ mime: 'video/webm', filename: 'clip.webm', bytes: webm });
    assert.equal(v.tier, 'safe');
    assert.equal(v.sniffed, 'ebml');
  });

  test('a webm name over executable bytes is still blocked', () => {
    assert.equal(classify({ mime: 'video/webm', filename: 'clip.webm', bytes: mz }).tier, 'block',
      'adding a container to the safe list must not buy anything past the byte check');
  });

  test('safe needs all three signals — unrecognised bytes demote to ok', () => {
    const v = classify({ mime: 'image/png', filename: 'x.png', bytes: Buffer.from('not a png at all') });
    assert.equal(v.tier, 'ok', 'nothing renders inline on the strength of a declared mime alone');
    assert.match(v.reason, /bytes/i);
  });

  test('an executable wearing a pdf name and mime is blocked by its bytes', () => {
    const v = classify({ mime: 'application/pdf', filename: 'invoice.pdf', bytes: mz });
    assert.equal(v.tier, 'block');
    assert.equal(v.sniffed, 'exe');
  });

  test('classify — single-signal tiers: exe extension blocks, OLE2 and csv warn, plain pdf and empty input are ok', () => {
    // an executable extension blocks even with innocent bytes
    assert.equal(classify({ mime: 'application/octet-stream', filename: 'setup.exe', bytes: jpeg }).tier, 'block');
    assert.equal(classify({ mime: 'application/msword', filename: 'old.doc', bytes: ole2 }).tier, 'warn',
      'legacy OLE2 Office is warn — it can carry a macro');
    assert.equal(classify({ mime: 'text/csv', filename: 'contacts.csv', bytes: Buffer.from('=cmd|calc') }).tier, 'warn',
      'a csv is warn — spreadsheet formula injection is a real delivery route');
    assert.equal(classify({ mime: 'application/pdf', filename: 'invoice.pdf', bytes: pdf }).tier, 'ok',
      'a plain pdf is ok — downloads, never renders inline');
    assert.equal(classify({}).tier, 'ok', 'an unknown mime with no filename and no bytes is ok, not safe');
  });

  test('html and svg are blocked — they are the XSS vector this feature exists for', () => {
    assert.equal(classify({ mime: 'text/html', filename: 'a.html', bytes: html }).tier, 'block');
    assert.equal(classify({ mime: 'image/svg+xml', filename: 'logo.svg', bytes: Buffer.from('<svg onload=alert(1)>') }).tier, 'block');
    // The bytes alone are enough: a customer who declares image/png and names
    // it .png but sends markup must not slip through on two forged signals.
    assert.equal(classify({ mime: 'image/png', filename: 'logo.png', bytes: Buffer.from('  <svg onload=alert(1)>') }).tier, 'block');
  });

  // Google Docs and Notepad both export HTML/SVG with a UTF-8 BOM (EF BB BF)
  // prefix. Decoded as latin1 — which the MARKUP test does — those three bytes
  // become three unrelated Latin-1 characters, never U+FEFF, so a class that
  // tried to skip the BOM there matched nothing and the whole file voted `ok`
  // instead of `block`.
  test('a UTF-8 BOM before markup does not hide it from the block tier', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const htmlWithBom = Buffer.concat([bom, Buffer.from('<html><script>x</script>')]);
    assert.equal(classify({ mime: 'text/plain', filename: 'a.txt', bytes: htmlWithBom }).tier, 'block');

    const svgWithBom = Buffer.concat([bom, Buffer.from('<svg onload=alert(1)>')]);
    assert.equal(classify({ mime: 'text/plain', filename: 'a.txt', bytes: svgWithBom }).tier, 'block');
  });

  test('zip resolves by extension because the magic bytes cannot', () => {
    assert.equal(classify({ mime: 'application/zip', filename: 'app.apk',  bytes: zip }).tier, 'block');
    assert.equal(classify({ mime: 'application/zip', filename: 'lib.jar',  bytes: zip }).tier, 'block');
    assert.equal(classify({ mime: 'application/zip', filename: 'q3.docm',  bytes: zip }).tier, 'warn');
    assert.equal(classify({ mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: 'q3.docx', bytes: zip }).tier, 'ok');
    assert.equal(classify({ mime: 'application/zip', filename: 'stuff.zip', bytes: zip }).tier, 'warn');
    assert.equal(classify({ mime: 'application/zip', filename: undefined,   bytes: zip }).tier, 'warn');
  });

  test('effectiveRisk floors an unscannable file at warn', () => {
    const { effectiveRisk } = require('./server');
    assert.equal(effectiveRisk('safe', 'clean'), 'safe');
    assert.equal(effectiveRisk('safe', 'oversize'), 'warn', 'nobody vouched for a file the scanner could not read');
    assert.equal(effectiveRisk('block', 'oversize'), 'block', 'the floor raises, it never lowers');
    assert.equal(effectiveRisk(null, 'clean'), 'ok', 'a row from before classification is not safe');
    assert.equal(effectiveRisk('nonsense', 'clean'), 'ok', 'an unrecognised tier is not safe either');
  });

  test('classify() never throws on hostile input', () => {
    for (const bad of [undefined, null, {}, { mime: 123 }, { filename: {} }, { bytes: 'not a buffer' }]) {
      assert.ok(TIERSET.has(classify(bad).tier));
    }
  });
}

console.log('\nforwarding hardening — download links, the service-message count, races, the flood cap');
{
  const FW = require('./src/services/forward');
  const LK = require('./src/services/links');
  const SC = require('./src/services/servicecount');
  const DL = require('./src/routes/download');
  const { processEnvelope } = require('./src/services/ingest');
  const { parsePublicUrl, MEDIA_LIMITS: ML } = require('./src/config');
  const { sweepOnce } = require('./src/services/retention');
  const { istDateTime } = require('./src/lib/schedule');
  const fsh = require('fs');
  const MIRROR = '919000000097', DEALER = '919000000021', DEALER2 = '919000000022';
  let hseq = 0;
  const uid = p => `wamid.hard.${p}.${Date.now()}.${++hseq}`;
  const tsOf = at => String(Math.floor(at / 1000));
  const sha64 = b => crypto.createHash('sha256').update(b).digest('base64');
  const shaHex = b => crypto.createHash('sha256').update(b).digest('hex');
  const envOf = (messages, name = 'Rahul') => ({ object: 'whatsapp_business_account', entry: [{ changes: [{
    field: 'messages', value: { messages, contacts: messages.map(m => ({ wa_id: m.from, profile: { name } })) } }] }] });
  const txt = (from, body, at = Date.now()) => ({ id: uid('in'), from, timestamp: tsOf(at), type: 'text', text: { body } });
  const doc = (from, mid, bytes, mime, filename, caption) => ({ id: uid('in'), from, timestamp: tsOf(Date.now()), type: 'document',
    document: { id: mid, mime_type: mime, filename, sha256: sha64(bytes), ...(caption ? { caption } : {}) } });
  const img = (from, mid, bytes) => ({ id: uid('in'), from, timestamp: tsOf(Date.now()), type: 'image',
    image: { id: mid, mime_type: 'image/jpeg', sha256: sha64(bytes) } });
  const jpegOf = tag => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from(`JFIF-${tag}-${Date.now()}-${++hseq}`)]);
  const zipOf = tag => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`ZIP-${tag}-${Date.now()}-${++hseq}`)]);
  const rowOf = wamid => db.prepare('SELECT * FROM forwards WHERE wamid = ?').get(wamid);
  const linksFor = mid => db.prepare('SELECT * FROM forward_links WHERE media_id = ?').all(mid);
  const fresh = (cfg = {}) => {
    db.exec('DELETE FROM forwards; DELETE FROM forward_reminders; DELETE FROM forward_links; DELETE FROM forward_cap_notes;');
    db.prepare('DELETE FROM threads WHERE wa_id = ?').run(MIRROR);
    Object.assign(S.config, { forwardEnabled: true, forwardTo: MIRROR, forwardRemindMins: 0, forwardEnabledAt: 0 }, cfg);
    FW.settingsChanged();
    FW.PACE.gapMs = 0;
  };
  const off = () => Object.assign(S.config, { forwardEnabled: false, forwardTo: '', forwardRemindMins: 120 });
  const openWindow = (agoMs = 60 * 1000) => {
    const at = Date.now() - agoMs;
    db.prepare(`INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, 'Sarah', 0, ?, ?)
      ON CONFLICT(wa_id) DO UPDATE SET last_inbound_at = excluded.last_inbound_at`).run(MIRROR, at, at);
  };
  const bodyText = s => s.text?.body || s.image?.caption || s.document?.caption || '';

  // A fake Graph that serves each media id its own bytes, and can hold the first CDN download open.
  const graph = (opts = {}) => {
    const sent = [], uploads = [], downloads = [];
    const files = new Map();
    const real = global.fetch;
    global.fetch = async (url, o) => {
      url = String(url);
      if (url.startsWith('http://127.0.0.1')) return real(url, o);
      if (url.endsWith('/messages')) {
        const body = JSON.parse(o.body);
        sent.push(body);
        const r = opts.onSend?.(body, sent.length);
        if (r) return { ok: false, status: r.status ?? 400, json: async () => r.json };
        const id = uid('out');
        await opts.afterAccept?.(id, body);
        return { ok: true, status: 200, json: async () => ({ messages: [{ id }] }) };
      }
      if (url.endsWith('/media')) {
        uploads.push({ type: o.body.get('type') });
        const r = opts.onUpload?.(o.body.get('type'));
        if (r) return { ok: true, status: 200, json: async () => r };
        return { ok: true, status: 200, json: async () => ({ id: `up-${++hseq}` }) };
      }
      if (url.includes('lookaside')) {
        const mid = decodeURIComponent(url.split('/').pop());
        downloads.push(mid);
        if (downloads.length === 1 && opts.holdFirst) await opts.holdFirst;
        const f = files.get(mid) || opts;
        return { ok: true, status: 200, arrayBuffer: async () => f.bytes, headers: new Headers() };
      }
      const mid = decodeURIComponent(url.split('/').pop());
      const f = files.get(mid) || opts;
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({
        url: `https://lookaside.fbsbx.com/whatsapp/${encodeURIComponent(mid)}`, mime_type: f.mime, file_size: f.bytes.length }) };
    };
    return { sent, uploads, downloads, files, restore: () => { global.fetch = real; } };
  };
  const withPublicUrl = async (url, fn) => {
    const saved = CFG.publicUrl; CFG.publicUrl = url;
    try { return await fn(); } finally { CFG.publicUrl = saved; }
  };
  const linkRe = /Download \(expires ([^)]+)\): https:\/\/wa\.example\.test\/f\/([A-Za-z0-9_-]{43})(?:\n|$)/;

  test('PUBLIC_URL must be an https:// address with no credentials, query or fragment — anything else leaves links off', () => {
    assert.equal(parsePublicUrl('https://wa.example.test/'), 'https://wa.example.test');
    assert.equal(parsePublicUrl(' https://wa.example.test/app/ '), 'https://wa.example.test/app');
    for (const bad of ['', undefined, 'http://wa.example.test', 'wa.example.test', 'ftp://wa.example.test',
      'https://user:pw@wa.example.test', 'https://wa.example.test/?a=1', 'https://wa.example.test/#x', 'javascript:alert(1)']) {
      assert.equal(parsePublicUrl(bad), '', `a link sent to a phone must be https and nothing else: ${bad}`);
    }
  });

  testAsync('a zip is forwarded as a private download link — no upload, only the token\'s hash kept, the bytes kept for the link', async () => {
    fresh(); openWindow();
    const zip = zipOf('parts');
    const g = graph({ bytes: zip, mime: 'application/zip' });
    try {
      await withPublicUrl('https://wa.example.test', async () => {
        const mid = uid('media');
        const m = doc(DEALER, mid, zip, 'application/zip', 'parts list.zip', 'all the parts we need');
        processEnvelope(envOf([m]));
        await FW.kick();
        assert.equal(g.uploads.length, 0, 'Meta /media does not take archives — uploading one only fails, which is why every zip used to arrive as "skipped"');
        assert.equal(g.sent.length, 1);
        assert.equal(g.sent[0].type, 'text');
        const body = g.sent[0].text.body;
        assert.match(body, /^From Rahul \(\+919000000021\) · /, 'the usual header: who wrote and when');
        assert.match(body, /\[Document: parts list\.zip, \d+(\.\d)? (B|KB|MB)\]/, 'name and size, so the mirror knows what the link is');
        assert.match(body, /all the parts we need/, 'the dealer\'s caption still arrives');
        const lm = linkRe.exec(body);
        assert.ok(lm, `the link must be in the message: ${body}`);
        const token = lm[2];
        const rows = linksFor(mid);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].token_hash, shaHex(Buffer.from(token)), 'the row holds the token\'s SHA-256');
        assert.ok(!JSON.stringify(rows[0]).includes(token), 'and never the token itself — a copied database must not be a set of working links');
        assert.ok(Math.abs(rows[0].expires_at - (Date.now() + 24 * 3600 * 1000)) < 60 * 1000, 'expires 24 hours from now');
        assert.equal(lm[1], istDateTime(rows[0].expires_at), 'the expiry is named in IST, with its date');
        assert.equal(rows[0].filename, 'parts list.zip');
        assert.equal(rows[0].size, zip.length);
        const outBodies = db.prepare("SELECT body FROM messages WHERE wa_id = ? AND dir = 'out'").all(MIRROR).map(r => r.body);
        assert.ok(outBodies.length && outBodies.every(b => !b.includes(token)), 'the transcript copy of the forward must not carry the working token either');
        assert.ok(getInbound(mid).path, 'the bytes outlive the forward — they must be there when the link is opened');
        assert.ok(rowOf(m.id).sent_at, 'the forward is settled');
      });
    } finally { g.restore(); off(); }
  });

  testAsync('without PUBLIC_URL a zip arrives as a note naming the fix; a blocked file never gets a link', async () => {
    fresh(); openWindow();
    const zip = zipOf('nourl');
    const g = graph({ bytes: zip, mime: 'application/zip' });
    try {
      await withPublicUrl('', async () => {
        const mid = uid('media');
        processEnvelope(envOf([doc(DEALER, mid, zip, 'application/zip', 'catalogue.zip')]));
        await FW.kick();
        assert.equal(g.uploads.length, 0);
        assert.match(g.sent.at(-1).text.body, /catalogue\.zip.*not forwarded.*set PUBLIC_URL in \.env to enable download links/s,
          'the note names the one setting that turns links on');
        assert.equal(linksFor(mid).length, 0);
        assert.equal(getInbound(mid).path, null, 'with no link to serve, the bytes go as soon as the note does');
      });
      await withPublicUrl('https://wa.example.test', async () => {
        const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 2)]);
        const mid = uid('media');
        g.files.set(mid, { bytes: exe, mime: 'application/x-msdownload' });
        processEnvelope(envOf([doc(DEALER, mid, exe, 'application/x-msdownload', 'invoice.exe')]));
        await FW.kick();
        assert.equal(linksFor(mid).length, 0, 'a file this app blocks must never become a link on someone\'s phone');
        assert.match(g.sent.at(-1).text.body, /invoice\.exe\] not forwarded — /);
      });
    } finally { g.restore(); off(); }
  });

  testAsync('a supported document Meta refuses to take back (131053) goes as a link instead of a note', async () => {
    fresh(); openWindow();
    const docx = zipOf('docx');
    const g = graph({ bytes: docx, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      onUpload: () => ({ error: { code: 131053, message: 'Media upload error' } }) });
    try {
      await withPublicUrl('https://wa.example.test', async () => {
        const mid = uid('media');
        processEnvelope(envOf([doc(DEALER, mid, docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'quote.docx')]));
        await FW.kick();
        assert.equal(g.uploads.length, 1, 'a supported type is still tried as a file first');
        assert.ok(linkRe.test(g.sent.at(-1).text.body), 'an upload Meta refuses for the file itself is not worth retrying — the link is');
        assert.equal(linksFor(mid).length, 1);
      });
    } finally { g.restore(); off(); }
  });

  // Puts real bytes on disk for a media row and mints a link for it, the way a forward does.
  const seedLinked = async ({ filename = 'parts.zip', ownBytes = true, keep = false } = {}) => {
    const zip = zipOf('route');
    const mid = uid('media');
    const g = graph({ bytes: zip, mime: 'application/zip' });
    try {
      recordInbound(doc(DEALER, mid, zip, 'application/zip', filename), 'Rahul');
      const got = await saveInbound(mid, { provisional: !keep });
      assert.equal(got.ok, true, got.error);
    } finally { g.restore(); }
    const l = LK.createLink({ mediaId: mid, wamid: getInbound(mid).wamid, filename, size: zip.length, ownBytes });
    return { zip, mid, ...l };
  };
  const serve = async fn => {
    const savedPw = CFG.appPassword; CFG.appPassword = 'locked-for-the-test';
    const s = http.createServer(app);
    await new Promise(r => s.listen(0, r));
    DL._resetLimit();
    try { return await fn(`http://127.0.0.1:${s.address().port}`); }
    finally { s.close(); CFG.appPassword = savedPw; DL._resetLimit(); }
  };

  testAsync('GET /f/:token serves the file as a download-only attachment, outside the password, and counts it', async () => {
    const { zip, token, hash } = await seedLinked({ filename: 'parts "list"\r\n.zip' });
    await serve(async base => {
      const res = await fetch(`${base}/f/${token}`);
      assert.equal(res.status, 200, 'the link works without a session — the mirror\'s phone has none');
      assert.equal(res.headers.get('content-type'), 'application/octet-stream', 'never a type a browser would render');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'");
      assert.equal(res.headers.get('cache-control'), 'no-store', 'a capability link must not sit in a shared cache');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', 'the token must not leak to the next site as a Referer');
      const cd = res.headers.get('content-disposition');
      assert.match(cd, /^attachment; filename="[^"\r\n]*"; filename\*=UTF-8''/, `a customer's filename cannot break the header: ${cd}`);
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(zip), 'the exact bytes the dealer sent');
      assert.equal(db.prepare('SELECT downloads FROM forward_links WHERE token_hash = ?').get(hash).downloads, 1);
      assert.equal((await fetch(`${base}/api/state`)).status, 401, 'and the rest of the app is still behind the password');
    });
  });

  testAsync('an unknown, a malformed and an expired token all get the same 404; a stored path outside MEDIA_DIR is refused', async () => {
    const { token, hash, mid } = await seedLinked();
    await serve(async base => {
      const answers = [];
      for (const t of ['A'.repeat(43), 'short', `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`]) {
        const r = await fetch(`${base}/f/${encodeURIComponent(t)}`);
        answers.push([r.status, await r.text(), r.headers.get('cache-control')]);
      }
      db.prepare('UPDATE forward_links SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1, hash);
      const exp = await fetch(`${base}/f/${token}`);
      answers.push([exp.status, await exp.text(), exp.headers.get('cache-control')]);
      for (const a of answers) {
        assert.deepEqual(a, answers[0], 'expired and unknown must be indistinguishable, or the 404 confirms a token once existed');
      }
      assert.equal(answers[0][0], 404);

      db.prepare('UPDATE forward_links SET expires_at = ? WHERE token_hash = ?').run(Date.now() + 3600 * 1000, hash);
      const savedPath = getInbound(mid).path;
      db.prepare('UPDATE media SET path = ? WHERE media_id = ?').run('../../escape.zip', mid);
      const esc = await fetch(`${base}/f/${token}`);
      assert.equal(esc.status, 404, 'a path column that escapes MEDIA_DIR must never be streamed');
      db.prepare('UPDATE media SET path = ? WHERE media_id = ?').run(savedPath, mid);
    });
  });

  testAsync('the link route is rate-limited per caller, before any lookup', async () => {
    const { token } = await seedLinked();
    const saved = DL.LINK_RATE.max;
    DL.LINK_RATE.max = 3;
    try {
      await serve(async base => {
        const codes = [];
        for (let i = 0; i < 5; i++) codes.push((await fetch(`${base}/f/${i < 2 ? token : 'B'.repeat(43)}`)).status);
        assert.deepEqual(codes, [200, 200, 404, 429, 429], 'a caller guessing tokens is cut off after a handful of tries');
      });
    } finally { DL.LINK_RATE.max = saved; }
  });

  testAsync('the hourly sweep keeps a linked file past the preview window, then removes link and bytes together — never a kept file', async () => {
    const own = await seedLinked();
    const kept = await seedLinked({ keep: true });
    const age = mid => db.prepare('UPDATE media SET downloaded_at = ? WHERE media_id = ?')
      .run(Date.now() - (ML.previewHours + 2) * 3600 * 1000, mid);
    age(own.mid);
    sweepOnce();
    assert.ok(getInbound(own.mid).path, 'a live link outranks the preview clock: the bytes must outlive the link');
    db.prepare('UPDATE forward_links SET expires_at = ? WHERE media_id IN (?, ?)').run(Date.now() - 1, own.mid, kept.mid);
    sweepOnce();
    assert.equal(linksFor(own.mid).length, 0, 'an expired link row is removed');
    assert.equal(getInbound(own.mid).path, null, 'and the bytes the forward fetched for it go with it');
    assert.equal(linksFor(kept.mid).length, 0);
    assert.ok(getInbound(kept.mid).path, 'a file an operator kept is never deleted by a forward\'s link expiring');
    assert.ok(fsh.existsSync(inboundPath(getInbound(kept.mid))));
  });

  // ── The monthly service-message count ──────────────────────────────────────
  const IST = 5.5 * 3600 * 1000;
  const istAt = (y, mo, d, h = 12) => Date.UTC(y, mo - 1, d, h) - IST;
  const seedDelivered = (start, n, { type = 'text', pricing = i => ['free_customer_service', 'service'], dir = 'out', status = 'delivered' } = {}) => {
    const ins = db.prepare(`INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, status_at, delivered_at, pricing_type, pricing_category)
      VALUES (?, ?, ?, ?, 'x', ?, ?, ?, ?, ?, ?)`);
    db.exec('BEGIN');
    try {
      for (let i = 0; i < n; i++) {
        const at = start + i * 1000;
        const [pt, pc] = pricing(i) || [null, null];
        ins.run(uid('svc'), DEALER, dir, type, at, status, at, status === 'delivered' || status === 'read' ? at : null, pt, pc);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  test('a status\'s pricing is written to its message the first time it appears, and a redelivery or a later status never rewrites it', () => {
    const id = uid('price');
    recordOutbound({ wamid: id, waId: DEALER, name: 'Rahul', type: 'text', body: 'thanks' });
    const t0 = Date.now();
    applyStatus({ id, status: 'sent', timestamp: tsOf(t0),
      pricing: { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service', subtype: 'free_tier' } });
    applyStatus({ id, status: 'delivered', timestamp: tsOf(t0 + 2000),
      pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'service' } });
    applyStatus({ id, status: 'read', timestamp: tsOf(t0 + 9000) });
    applyStatus({ id, status: 'delivered', timestamp: tsOf(t0 + 20000) });   // a replay
    const r = db.prepare('SELECT pricing_type, pricing_category, billable, delivered_at, status FROM messages WHERE wamid = ?').get(id);
    assert.equal(r.pricing_type, 'free_customer_service', 'first written wins — a replay must not reprice history');
    assert.equal(r.pricing_category, 'service');
    assert.equal(r.billable, 0);
    assert.equal(r.status, 'read');
    assert.equal(r.delivered_at, Math.floor((t0 + 2000) / 1000) * 1000,
      'delivered_at is when it was DELIVERED — a later read must not move it into another month');
  });

  test('the month\'s service count is derived from delivered non-template rows only, with Meta\'s own paid/free split and the crossing times', () => {
    const start = istAt(2025, 3, 1, 0) + 60 * 1000;
    seedDelivered(start, 1010, { pricing: i => (i < 1000 ? ['free_customer_service', 'service'] : ['regular', 'service']) });
    seedDelivered(start, 3, { type: 'template', pricing: () => ['regular', 'marketing'] });
    seedDelivered(start, 2, { dir: 'in', pricing: () => null });
    seedDelivered(start, 2, { status: 'sent', pricing: () => null });
    seedDelivered(istAt(2025, 4, 1, 0) + 1000, 4);   // next month
    seedDelivered(istAt(2025, 3, 1, 0) - 1000, 1);   // the last second of February, IST
    const m = SC.serviceMonth(istAt(2025, 3, 20));
    assert.equal(m.key, '2025-03');
    assert.equal(m.delivered, 1010, 'templates, inbound rows, undelivered rows and other months are not service messages delivered this month');
    assert.equal(m.free, 1000);
    assert.equal(m.paid, 10, 'Meta\'s own word on what it charged — type regular, category service');
    assert.equal(m.unpriced, 0);
    assert.equal(m.freeLeft, 0);
    assert.equal(m.estimate, 1.15, '10 past the free 1,000 at ₹0.115');
    assert.equal(m.crossed.warnAt, start + 799 * 1000, 'the 800th delivery is when the warning became true');
    assert.equal(m.crossed.freeUsedAt, start + 999 * 1000, 'the 1,000th delivery is when the free tier ran out');
    const h = SC.serviceHistory(istAt(2025, 4, 10), 12);
    assert.equal(h.length, 12, 'a record for every month, empty ones included');
    assert.equal(h[0].key, '2025-04');
    assert.equal(h[0].delivered, 4);
    assert.equal(h[1].key, '2025-03');
    assert.equal(h[1].delivered, 1010);
    assert.equal(h[2].key, '2025-02');
    assert.equal(h[2].delivered, 1, 'IST month boundaries, not the server\'s zone');
    db.exec("DELETE FROM messages WHERE wamid LIKE 'wamid.hard.svc.%'");
  });

  test('the month\'s count is a range seek on idx_messages_service, not a scan of all history', () => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${SC.SERVICE_MONTH_SQL}`).all(0, 1).map(r => r.detail).join(' | ');
    assert.match(plan, /SEARCH messages USING COVERING INDEX idx_messages_service/,
      `buildState asks this on every broadcast, so it must be a covering range seek — plan: ${plan}`);
  });

  test('each threshold is noted once per month — a second check, or a reboot, says nothing new', () => {
    const before = logMark();
    seedDelivered(istAt(2025, 5, 2), 799);
    const id = uid('cross');
    recordOutbound({ wamid: id, waId: DEALER, name: 'Rahul', type: 'text', body: 'ok', at: istAt(2025, 5, 3) });
    applyStatus({ id, status: 'delivered', timestamp: tsOf(istAt(2025, 5, 3, 13)) });
    const said = logsAfter(before).filter(l => /Service messages/.test(l.msg));
    assert.equal(said.length, 1, 'the delivery that makes it 800 says so, in the log the operator reads');
    assert.equal(said[0].level, 'warn');
    assert.match(said[0].msg, /800 of the 1,000 free .*May 2025/);
    assert.match(said[0].msg, /Nothing is held back/i, 'count and warn only — owner decision');
    assert.deepEqual(SC.noteServiceThresholds(istAt(2025, 5, 3, 14)), [], 'claimed already: a reboot must not repeat it');
    seedDelivered(istAt(2025, 5, 10), 200, { pricing: () => ['regular', 'service'] });
    assert.deepEqual(SC.noteServiceThresholds(istAt(2025, 5, 10, 14)), [1000]);
    assert.match(S.logs.at(-1).msg, /1,000 free .*May 2025.* used up/);
    assert.deepEqual(SC.noteServiceThresholds(istAt(2025, 5, 11)), []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM service_notices WHERE month = '2025-05'").get().n, 2,
      'one claim row per threshold per month — the record of when each was noted');
    db.exec("DELETE FROM messages WHERE wamid LIKE 'wamid.hard.svc.%'");
  });

  test('buildState publishes this month\'s service count for the dashboard tile', () => {
    const s = buildState();
    assert.ok(s.service, 'the dashboard tile reads it from the state snapshot');
    for (const k of ['key', 'label', 'delivered', 'paid', 'free', 'freeTier', 'freeLeft', 'estimate', 'rate', 'currency']) {
      assert.ok(k in s.service, `service.${k}`);
    }
    assert.equal(s.service.freeTier, 1000);
    assert.equal(s.service.rate, PRICES.SERVICE);
    assert.equal(PRICES.SERVICE, 0.115, 'India\'s service rate in INR');
  });

  // ── B4: a Save landing while a forward is still fetching the same file ──────
  testAsync('a Save landing while a forward is still fetching keeps the file — one download, never demoted, never deleted', async () => {
    fresh(); openWindow();
    let release;
    const hold = new Promise(r => { release = r; });
    const jpeg = jpegOf('race');
    const g = graph({ bytes: jpeg, mime: 'image/jpeg', holdFirst: hold });
    try {
      const mid = uid('media');
      processEnvelope(envOf([img(DEALER, mid, jpeg)]));
      const fwd = FW.kick();
      for (let i = 0; i < 50 && g.downloads.length === 0; i++) await new Promise(r => setImmediate(r));
      assert.equal(g.downloads.length, 1, 'the forward is mid-download');
      const save = saveInbound(mid);              // the operator presses Save now
      await new Promise(r => setImmediate(r));
      release();
      const saved = await save;
      await fwd;
      assert.equal(saved.ok, true, saved.error);
      assert.equal(g.downloads.length, 1, 'one fetch per media id at a time — the Save waits for the forward\'s download');
      const row = getInbound(mid);
      assert.ok(row.path, 'a file an operator kept must never be deleted by a forward');
      assert.equal(row.provisional, 0, 'and never demoted back to a 24-hour preview');
      assert.ok(fsh.existsSync(inboundPath(row)));
      assert.equal(g.sent.at(-1).type, 'image', 'the forward still went');
    } finally { g.restore(); off(); }
  });

  // ── B11: an inbox send refused before its own bookkeeping ran ───────────────
  testAsync('an inbox reply Meta refuses before it is recorded is stored as refused and reported — not "sent" forever', async () => {
    const MARCO = '919000000023';
    const now = Date.now();
    db.prepare('INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, ?, 0, ?, ?)').run(MARCO, 'Marco', now, now);
    let wamid;
    const g = graph({ afterAccept: id => {
      wamid = id;
      applyStatus({ id, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MARCO,
        errors: [{ code: 131000, title: 'Something went wrong' }] });
    } });
    try {
      const r = await sendReply(MARCO, 'it is in stock');
      const row = db.prepare('SELECT status, error_code FROM messages WHERE wamid = ?').get(wamid);
      assert.equal(row.status, 'failed', 'the held refusal is claimed by the reply\'s own bookkeeping');
      assert.equal(row.error_code, 131000);
      assert.equal(r.ok, false, 'the operator must learn the reply never arrived, and keep the text they typed');
      assert.match(r.error, /refused/i);
      assert.ok(!inboxThread(MARCO).messages.some(m => m.id === wamid), 'and the transcript does not show words the customer never got');
    } finally { g.restore(); }
  });

  // ── C12: one sender cannot flood the mirror with files ─────────────────────
  testAsync('a sender\'s files are capped per hour — the rest become one note; texts and other senders are never held', async () => {
    fresh(); openWindow();
    const saved = FW.MEDIA_CAP.perHour;
    FW.MEDIA_CAP.perHour = 3;
    const g = graph();
    try {
      const msgs = [];
      for (let i = 0; i < 5; i++) {
        const mid = uid('flood'), bytes = jpegOf(`flood${i}`);
        g.files.set(mid, { bytes, mime: 'image/jpeg' });
        msgs.push(img(DEALER, mid, bytes));
        if (i === 1) msgs.push(txt(DEALER, 'did you get them?'));
      }
      const other = uid('other'), ob = jpegOf('other');
      g.files.set(other, { bytes: ob, mime: 'image/jpeg' });
      for (const m of msgs) processEnvelope(envOf([m]));
      processEnvelope(envOf([img(DEALER2, other, ob)], 'Asha'));
      await FW.kick();
      const images = g.sent.filter(s => s.type === 'image');
      assert.equal(images.length, 4, '3 from the flooding sender (the cap) and 1 from someone else');
      assert.equal(g.downloads.length, 4, 'files over the cap are never downloaded — that is the memory the cap protects');
      const texts = g.sent.filter(s => s.type === 'text').map(s => s.text.body);
      assert.ok(texts.some(t => /did you get them\?/.test(t)), 'text is never capped');
      const notes = texts.filter(t => /more file/.test(t));
      assert.equal(notes.length, 1, 'one note for the overflow, not one per file');
      assert.match(notes[0], /\(\+919000000021\) sent 2 more files — see the inbox/, 'the note names who and how many');
      assert.equal(FW.status().pending, 0, 'nothing left queued');

      const late = uid('late'), lb = jpegOf('late');
      g.files.set(late, { bytes: lb, mime: 'image/jpeg' });
      processEnvelope(envOf([img(DEALER, late, lb)]));
      await FW.kick();
      assert.equal(g.sent.filter(s => /more file/.test(bodyText(s))).length, 1, 'at most one note per sender per hour');

      db.exec(`UPDATE forward_cap_notes SET noted_at = noted_at - ${3600 * 1000 + 1}`);
      db.exec(`UPDATE forwards SET sent_at = sent_at - ${3600 * 1000 + 1} WHERE capped_at IS NULL`);
      await FW.kick();
      const after = g.sent.filter(s => /more file/.test(bodyText(s)));
      assert.equal(after.length, 2, 'the hour over, what was held back since is announced too — nothing is lost in silence');
      assert.match(bodyText(after[1]), /sent 1 more file — see the inbox/);
    } finally { FW.MEDIA_CAP.perHour = saved; g.restore(); off(); }
  });

  testAsync('a forward that got no answer is not sent again at once; Meta\'s report of it settles the row instead', async () => {
    fresh(); openWindow();
    const real = global.fetch;
    const sent = [];
    global.fetch = async (url, o) => {
      url = String(url);
      if (!url.endsWith('/messages')) return real(url, o);
      sent.push(JSON.parse(o.body));
      // A timeout after the request left: Meta may have the message.
      if (sent.length === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: uid('out') }] }) };
    };
    try {
      const m = txt(DEALER, 'is the order ready?');
      processEnvelope(envOf([m]));
      await FW.kick();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].biz_opaque_callback_data, `fwd:${m.id}`, 'tagged, so the try\'s own status can name it later');
      const row = rowOf(m.id);
      assert.equal(row.sent_at, null);
      assert.equal(row.attempts, 1, 'charged and backed off, not a stop retried within the minute — which sent it twice');
      assert.ok(row.next_try_at > Date.now());
      processEnvelope({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [
        { id: 'wamid.fwd.landed.1', status: 'delivered', recipient_id: MIRROR, timestamp: tsOf(Date.now()), biz_opaque_callback_data: `fwd:${m.id}` }] } }] }] });
      db.prepare('UPDATE forwards SET next_try_at = ? WHERE wamid = ?').run(Date.now() - 1, m.id);
      // The no-answer pause (a minute, the first time) has to pass first.
      const realNow = Date.now;
      Date.now = () => realNow() + 61 * 1000;
      try { await FW.kick(); } finally { Date.now = realNow; }
      assert.equal(sent.length, 1, 'Meta\'s report says the first try arrived, so the owner does not get it twice');
      const after = rowOf(m.id);
      assert.equal(after.sent_wamid, 'wamid.fwd.landed.1');
      assert.ok(after.sent_at, 'settled as sent');
      assert.equal(db.prepare('SELECT status FROM messages WHERE wamid = ?').get('wamid.fwd.landed.1')?.status, 'delivered',
        'its message row exists, so the service count and the transcript see it');
      assert.equal(FW.status().blocked, null, 'the pause is over and nothing failed since: a card naming a past time as "paused until" reads as stuck');
    } finally { global.fetch = real; off(); }
  });

  testAsync('no answer from Meta ends the pass and pauses the queue, longer each time; an answer clears it', async () => {
    fresh(); openWindow();
    const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    let silent = true;
    const g = graph({ onSend: () => { if (silent) throw timeout(); } });
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
      const a = txt(DEALER, 'first'), b = txt(DEALER, 'second');
      processEnvelope(envOf([a, b]));
      await FW.kick();
      assert.equal(g.sent.length, 1, 'the second row is not sent into the same silence — every row would be charged a try for one outage');
      assert.equal(rowOf(a.id).attempts, 1, 'the unanswered row is charged, as before');
      assert.equal(rowOf(b.id).attempts, 0, 'the row behind it is untouched');
      const st = FW.status();
      assert.ok(st.pausedUntil > Date.now() && st.pausedUntil <= Date.now() + 60 * 1000, 'the first pause is a minute');
      assert.match(st.blocked || '', /No answer from Meta.*forwarding paused until/s, 'the card says why nothing is going');
      await FW.kick();
      assert.equal(g.sent.length, 1, 'nothing goes while paused');

      shift += 61 * 1000;
      await FW.kick();
      assert.equal(g.sent.length, 2, 'the pause over, the next due row is tried — the first is still backing off');
      assert.equal(g.sent[1].biz_opaque_callback_data, `fwd:${b.id}`);
      const second = FW.status().pausedUntil - Date.now();
      assert.ok(second > 60 * 1000 && second <= 2 * 60 * 1000, `a second silence in a row pauses longer (${second} ms)`);

      silent = false;
      shift += 2 * 60 * 1000 + 1000;
      db.prepare('UPDATE forwards SET next_try_at = ?').run(Date.now() - 1);
      await FW.kick();
      assert.equal(rowOf(a.id).sent_at > 0 && rowOf(b.id).sent_at > 0, true, 'Meta answering again sends both');
      assert.equal(FW.status().blocked, null, 'and clears the line on the card');
      assert.equal(FW.status().pausedUntil, null);
    } finally { Date.now = realNow; g.restore(); off(); }
  });

  testAsync('a no-answer never shortens a longer pause a late refusal set, and the card keeps that refusal\'s reason', async () => {
    fresh(); openWindow();
    const g = graph({ onSend: () => {
      // A late account-level refusal lands while this send is on the wire, then the send itself gets no answer.
      FW.onDeliveryFailure({ wamid: 'wamid.fwd.other', waId: MIRROR, code: 131031 });
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    } });
    try {
      processEnvelope(envOf([txt(DEALER, 'anyone there?')]));
      await FW.kick();
      const st = FW.status();
      assert.ok(st.pausedUntil - Date.now() > 14 * 60 * 1000, 'the 15-minute account pause stands — a 1-minute one would send into the fault');
      assert.match(st.blocked || '', /refused a forward after accepting it \[131031\]/);
    } finally { g.restore(); off(); }
  });

  testAsync('a reminder that got no answer is not sent again every minute: it may have arrived, so the claim is kept', async () => {
    fresh({ forwardRemindMins: 120 }); openWindow(23 * 3600 * 1000);
    const g = graph({ onSend: () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); } });
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
      await FW.kick();
      const reminders = () => g.sent.filter(b => /Reply anything/.test(bodyText(b))).length;
      assert.equal(reminders(), 1);
      assert.ok(FW.status().pausedUntil, 'and the queue pauses, as for any send that got no answer');
      shift += 61 * 1000;
      await FW.kick();
      assert.equal(reminders(), 1, 'one reminder a window — releasing the claim sent one a minute into the silence');
    } finally { Date.now = realNow; g.restore(); off(); }
  });

  testAsync('a download link whose text got no answer stays live: the message may be on the owner\'s phone already', async () => {
    fresh(); openWindow();
    const zip = zipOf('noanswer');
    let silent = true;
    const g = graph({ bytes: zip, mime: 'application/zip',
      onSend: () => { if (silent) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); } });
    try {
      await withPublicUrl('https://wa.example.test', async () => {
        const mid = uid('media');
        processEnvelope(envOf([doc(DEALER, mid, zip, 'application/zip', 'rates.zip')]));
        await FW.kick();
        assert.equal(g.sent.length, 1);
        const rows = linksFor(mid);
        assert.equal(rows.length, 1, 'a dropped link would be a dead one in the owner\'s chat if the text did arrive');
        assert.equal(rows[0].own_bytes, 1, 'and it owns the bytes, so they are kept until it expires');
        assert.ok(getInbound(mid).path, 'the bytes are still on disk');
      });
    } finally { g.restore(); off(); }
  });

  testAsync('a note about held-back files that Meta refuses after accepting it hands those files back, so the mirror is still told', async () => {
    fresh(); openWindow();
    const saved = FW.MEDIA_CAP.perHour;
    FW.MEDIA_CAP.perHour = 1;
    const g = graph();
    try {
      for (let i = 0; i < 3; i++) {
        const mid = uid('capn'), bytes = jpegOf(`capn${i}`);
        g.files.set(mid, { bytes, mime: 'image/jpeg' });
        processEnvelope(envOf([img(DEALER, mid, bytes)]));
      }
      await FW.kick();
      const noteRow = db.prepare('SELECT * FROM forward_cap_notes WHERE wa_id = ?').get(DEALER);
      assert.ok(noteRow?.note_wamid, 'the note\'s own wamid is kept, or a late refusal of it has nothing to match');
      const announced = () => db.prepare('SELECT count(*) AS n FROM forwards WHERE capped_at IS NOT NULL AND noted_at IS NOT NULL').get().n;
      assert.equal(announced(), 2);
      FW.onDeliveryFailure({ wamid: noteRow.note_wamid, waId: MIRROR, code: 131000 });
      assert.equal(announced(), 0, 'refused, so the two files are unannounced again');
      db.exec(`UPDATE forward_cap_notes SET noted_at = noted_at - ${3600 * 1000 + 1}`);
      await FW.kick();
      const notes = g.sent.filter(s => /more file/.test(bodyText(s)));
      assert.equal(notes.length, 2, 'the next hour\'s note says it again');
      assert.match(bodyText(notes[1]), /sent 2 more files/);
    } finally { FW.MEDIA_CAP.perHour = saved; g.restore(); off(); }
  });

  testAsync('files behind download links have a disk budget; past it a file goes as a note — and an unscanned link says so', async () => {
    fresh(); openWindow();
    const savedBudget = LK.LINK_BUDGET.bytes;
    const g = graph();
    try {
      await withPublicUrl('https://wa.example.test', async () => {
        const a = uid('budget'), za = zipOf('budget-a');
        g.files.set(a, { bytes: za, mime: 'application/zip' });
        processEnvelope(envOf([doc(DEALER, a, za, 'application/zip', 'a.zip')]));
        await FW.kick();
        const first = bodyText(g.sent.at(-1));
        assert.ok(linkRe.test(first), 'under the budget: a link');
        assert.match(first, /Not virus-scanned — open it only if you expected it/, 'no scanner read it, and the owner is told before opening it');
        LK.LINK_BUDGET.bytes = LK.linkBytesHeld() + 1;
        const b = uid('budget'), zb = zipOf('budget-b');
        g.files.set(b, { bytes: zb, mime: 'application/zip' });
        processEnvelope(envOf([doc(DEALER, b, zb, 'application/zip', 'b.zip')]));
        await FW.kick();
        const second = bodyText(g.sent.at(-1));
        assert.ok(!linkRe.test(second), 'past the budget no link is made');
        assert.match(second, /download links already hold/, 'the note says why');
        assert.equal(linksFor(b).length, 0);
      });
    } finally { LK.LINK_BUDGET.bytes = savedBudget; g.restore(); off(); }
  });

  test('the forwarding reminder names the business\'s own clock, not India\'s', () => {
    const src = fsh.readFileSync(require('node:path').join(__dirname, 'src', 'services', 'forward.js'), 'utf8');
    assert.ok(!/India time/.test(src), 'TZ_OFFSET moved the clock; the sentence must move with it');
    assert.match(src, /LOCALE\.tzLabel/);
  });

  test('nothing still tells the operator that replies and forwards are free', () => {
    for (const f of ['public/views/settings.jsx', 'src/services/forward.js', 'README.md']) {
      const src = fsh.readFileSync(require('path').join(__dirname, f), 'utf8');
      assert.doesNotMatch(src, /Free: nothing here|free by design|so it is free|FREE ONLY|nothing here ever costs money/i,
        `${f}: service messages past 1,000 a month are charged — saying "free" is how an owner gets an invoice they did not expect`);
    }
    const readme = fsh.readFileSync(require('path').join(__dirname, 'README.md'), 'utf8');
    assert.doesNotMatch(readme, /charges per conversation/i, 'pricing has been per message since 1 July 2025');
  });
}

console.log('\nclamav scanning');
{
  const net = require('node:net');
  const { scanBuffer, parseReply, scannerConfigured, EICAR } = require('./server');
  const { CLAMAV } = require('./src/config');

  test('parseReply reads the answers clamd actually gives', () => {
    assert.deepEqual(parseReply('stream: OK\x00'), { status: 'clean', signature: null });
    assert.deepEqual(parseReply('stream: Eicar-Test-Signature FOUND\x00'),
      { status: 'infected', signature: 'Eicar-Test-Signature' });
    assert.equal(parseReply('INSTREAM size limit exceeded. ERROR\x00').status, 'oversize');
    assert.equal(parseReply('stream: Broken pipe ERROR\x00').status, 'error');
    assert.equal(parseReply('').status, 'error');
    assert.equal(parseReply('something clamd has never said').status, 'error');
  });

  test('no CLAMAV_ADDRESS means no scanner', () => {
    const saved = CLAMAV.address;
    CLAMAV.address = '';
    try { assert.equal(scannerConfigured(), false); }
    finally { CLAMAV.address = saved; }
  });

  testAsync('a clean file comes back clean', async () => {
    await withClamd('stream: OK\x00', async () => {
      assert.deepEqual(await scanBuffer(Buffer.from('harmless')), { status: 'clean', signature: null });
    });
  });

  testAsync('the bytes actually reach the daemon', async () => {
    await withClamd('stream: OK\x00', async chunks => {
      await scanBuffer(Buffer.from('the payload'));
      assert.equal(Buffer.concat(chunks).toString(), 'the payload');
    });
  });

  testAsync('a file bigger than one chunk is framed correctly', async () => {
    const big = Buffer.alloc(200_000, 0x41);
    await withClamd('stream: OK\x00', async chunks => {
      await scanBuffer(big);
      assert.equal(Buffer.concat(chunks).length, big.length,
        'a 100 MB video must not lose bytes to the 64 KiB chunk loop');
    });
  });

  testAsync('a signature hit comes back infected, with the signature name', async () => {
    await withClamd('stream: Eicar-Test-Signature FOUND\x00', async () => {
      const r = await scanBuffer(Buffer.from(EICAR));
      assert.equal(r.status, 'infected');
      assert.equal(r.signature, 'Eicar-Test-Signature');
    });
  });

  testAsync('a file past clamd StreamMaxLength comes back oversize, not clean', async () => {
    await withClamd('INSTREAM size limit exceeded. ERROR\x00', async () => {
      assert.equal((await scanBuffer(Buffer.from('big'))).status, 'oversize');
    });
  });

  testAsync('a configured but unreachable daemon is an error, never a clean', async () => {
    const saved = CLAMAV.address;
    CLAMAV.address = '127.0.0.1:1';   // nothing listens on port 1
    try {
      const r = await scanBuffer(Buffer.from('x'));
      assert.equal(r.status, 'error', 'a broken scanner must never read as clean');
      assert.ok(r.signature, 'the failure text is what the operator gets shown');
    } finally { CLAMAV.address = saved; }
  });

  testAsync('a daemon that hangs up mid-scan is an error', async () => {
    await withClamd('', async () => {
      assert.equal((await scanBuffer(Buffer.from('x'))).status, 'error');
    }, { drop: true });
  });

  testAsync('no scanner configured means skipped, not error', async () => {
    const saved = CLAMAV.address;
    CLAMAV.address = '';
    try { assert.deepEqual(await scanBuffer(Buffer.from('x')), { status: 'skipped', signature: null }); }
    finally { CLAMAV.address = saved; }
  });

  testAsync('a daemon that never answers times out as an error', async () => {
    const saved = CLAMAV.timeoutMs; CLAMAV.timeoutMs = 150;
    try {
      await withClamd(null, async () => {
        const r = await scanBuffer(Buffer.from('x'));
        assert.equal(r.status, 'error');
        assert.match(r.signature, /timed out/i);
      });
    } finally { CLAMAV.timeoutMs = saved; }
  });
}

// ── The contact directory: search, paging, and an opt-out that outlives the row ─
// The suppression table exists because "delete this contact" and "forget they
// opted out" used to be the same action, and the next CSV upload then re-created
// them as enabled and messaged them again. Every test here is about that gap.
console.log('\ncontacts — directory paging, rename, delete, suppression');
{
  const seed = (phone, name) => contacts.upsertFromCsv([{ dialStr: phone, name }]);
  let n = 0;
  const nextPhone = () => `9199000${String(++n).padStart(5, '0')}`;

  test('an opt-out survives deleting the contact, and a later CSV brings them back disabled', () => {
    const p = nextPhone();
    seed(p, 'Asha');
    contacts.disable(p, 'opt_out');
    assert.equal(contacts.remove(p).ok, true);
    assert.equal(contacts.getRow(p), undefined, 'the customer-list row really is gone');
    assert.equal(contacts.isDisabled(p), true,
      'the compliance record is not the customer list — deleting one must not clear the other');

    seed(p, 'Asha');
    const back = contacts.getRow(p);
    assert.equal(back.enabled, 0,
      're-uploading a CSV must never message someone who opted out, row or no row');
    assert.equal(back.disabled_reason, 'opt_out', 'and it says why, not just that');
  });

  test('an explicit re-enable is not undone by the next CSV upload', () => {
    const p = nextPhone();
    seed(p, 'Rahul');
    contacts.disable(p, 'manual');
    assert.equal(contacts.enable(p), true);
    seed(p, 'Rahul');
    assert.equal(contacts.isDisabled(p), false,
      'an operator who deliberately re-enabled someone must not be overruled by an upload');
  });

  test('a number suppressed with no contacts row at all is still disabled', () => {
    const p = nextPhone();
    contacts.disable(p, 'opt_out');       // creates the row
    contacts.remove(p);                    // operator deletes it
    assert.equal(contacts.isEnabled(p), false,
      'the campaign gate reads both tables, and fails closed when either says stop');
  });

  test('search escapes LIKE wildcards instead of matching everything', () => {
    const p = nextPhone();
    seed(p, '50% off shop');
    seed(nextPhone(), 'Somebody Else');
    const hit = contacts.page({ q: '50%' });
    assert.equal(hit.total, 1, 'unescaped, "50%" is a wildcard and matches the whole table');
    assert.equal(hit.rows[0].name, '50% off shop');
    assert.equal(contacts.page({ q: '_' }).total, 0, 'and _ is a single-character wildcard');
  });

  test('paging returns a window and the total it came from', () => {
    const marker = `Pager${Date.now()}`;
    for (let i = 0; i < 5; i++) seed(nextPhone(), `${marker} ${i}`);
    const first = contacts.page({ q: marker, limit: 2, offset: 0 });
    const last  = contacts.page({ q: marker, limit: 2, offset: 4 });
    assert.equal(first.total, 5, 'the pager needs the count, not the size of the page it got');
    assert.equal(first.rows.length, 2);
    assert.equal(last.rows.length, 1, 'the final page is short, not empty');
    assert.equal(contacts.page({ q: marker, limit: 2, offset: 99 }).rows.length, 0,
      'and paging past the end is empty rather than an error');
  });

  test('page 1 of "all" leads with enabled rows, the same rationale as the CSV export', () => {
    const marker = `Order${Date.now()}`;
    const pDisabled = nextPhone(), pEnabled = nextPhone();
    seed(pDisabled, `${marker} disabled`);
    contacts.disable(pDisabled, 'manual');
    seed(pEnabled, `${marker} enabled`);
    const first = contacts.page({ q: marker, limit: 10, offset: 0 });
    assert.equal(first.rows[0].enabled, 1,
      'an operator opening the directory should see who a campaign will reach first, not who it will skip');
  });

  test('a hand-edited limit cannot ask for the whole table', () => {
    assert.equal(contacts.page({ limit: 1000000 }).limit, 200, 'the ceiling is the server\'s, not the query string\'s');
    assert.equal(contacts.page({ limit: 0 }).limit, 50);
  });

  test('the status filter is a whitelist', () => {
    assert.equal(contacts.page({ status: 'nonsense' }).status, 'all',
      'an unknown filter shows everything rather than silently hiding rows');
    const off = contacts.page({ status: 'disabled' });
    assert.ok(off.rows.every(r => r.enabled === 0));
  });

  test('renaming a contact touches the name and nothing else', () => {
    const p = nextPhone();
    seed(p, 'Typo Naem');
    const r = contacts.rename(p, 'Priya Nair');
    assert.equal(r.ok, true, r.error);
    assert.equal(contacts.getRow(p).name, 'Priya Nair');
    assert.equal(contacts.getRow(p).phone, p, 'the phone number is the key every message joins on');
  });

  test('a blank or control-character name is refused', () => {
    const p = nextPhone();
    seed(p, 'Fine');
    assert.equal(contacts.rename(p, '   ').ok, false);
    assert.equal(contacts.rename(p, 'bad\u0000name').ok, false,
      'this string is interpolated into a template and sent to Meta');
    assert.equal(contacts.rename(p, 'x'.repeat(200)).ok, false);
    assert.equal(contacts.getRow(p).name, 'Fine', 'and a refusal changes nothing');
  });

  test('editing someone who is not there is a sentence, not a crash', () => {
    assert.match(contacts.rename('919999999999', 'Ghost').error, /No contact/);
    assert.match(contacts.remove('919999999999').error, /No contact/);
    assert.equal(contacts.rename('not a number', 'x').ok, false);
  });
}

// ── Force delete and the tombstone ────────────────────────────────────────────
// SQLite does not enforce the REFERENCES on messages.asset_id or
// templates.header_asset — foreign_keys is off — so deleting a referenced asset
// row would silently orphan history. The tombstone is the answer: bytes gone,
// row kept, history can still say what it sent.
console.log('\nstorage — force delete keeps the record, re-upload restores the file');
{
  const fsy = require('fs');
  const upload = name => saveUpload({
    buffer: Buffer.from(`%PDF-1.7 tombstone ${name}`),
    originalname: name, mimetype: 'application/pdf' });

  const reference = assetId => db
    .prepare('INSERT INTO campaign_runs (started_at, label, header_asset) VALUES (?,?,?)')
    .run(Date.now(), 'tombstone-ref', assetId);

  test('a referenced asset is still refused without an explicit force', () => {
    const a = upload('kes-series.pdf');
    reference(a.asset.id);
    const r = deleteAsset(a.asset.id);
    assert.equal(r.ok, false, 'a plain delete must never be able to break history');
    assert.ok(fsy.existsSync(assetPath(a.asset)), 'and the bytes are untouched');
  });

  test('force delete removes the bytes and keeps the record', () => {
    const a = upload('force-me.pdf');
    reference(a.asset.id);
    const r = deleteAsset(a.asset.id, { force: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.tombstoned, true);
    assert.equal(fsy.existsSync(assetPath(a.asset)), false, 'the file really is gone');

    const row = getAsset(a.asset.id);
    assert.ok(row, 'the row stays, or the campaign that sent it can no longer name it');
    assert.ok(row.deleted_at > 0);
    assert.equal(row.filename, 'force-me.pdf', 'and it still says what was sent');
  });

  test('a tombstoned file is not offered in the library or counted as disk', () => {
    const a = upload('hidden-after-delete.pdf');
    reference(a.asset.id);
    const bytes = overview().breakdown.uploads.bytes;
    deleteAsset(a.asset.id, { force: true });

    assert.equal(listAssets().some(x => x.id === a.asset.id), false,
      'picking it would build a send that fails at Meta instead of failing here');
    assert.equal(overview().breakdown.uploads.bytes, bytes - a.asset.file_size,
      'a record with no bytes is not disk usage');

    const listed = listStored().uploads.find(x => x.id === String(a.asset.id));
    assert.ok(listed, 'it stays visible on the page that explains where files went');
    assert.ok(listed.deletedAt > 0);
    assert.equal(listed.deletable, false, 'there is nothing left to delete');
    assert.match(listed.why, /deleted/);
  });

  test('deleting an already-deleted file, or renaming one, is refused', () => {
    const a = upload('twice.pdf');
    reference(a.asset.id);
    deleteAsset(a.asset.id, { force: true });
    assert.equal(deleteAsset(a.asset.id, { force: true }).ok, false);
    assert.equal(renameAsset(a.asset.id, 'new-name.pdf').ok, false,
      'the record is what history reads — renaming it would make it say something that never went out');
  });

  test('re-uploading the same bytes restores the tombstoned row rather than making a second one', () => {
    const bytes = Buffer.from('%PDF-1.7 revive me');
    const first  = saveUpload({ buffer: bytes, originalname: 'revive.pdf', mimetype: 'application/pdf' });
    reference(first.asset.id);
    deleteAsset(first.asset.id, { force: true });

    const again = saveUpload({ buffer: bytes, originalname: 'revive-renamed.pdf', mimetype: 'application/pdf' });
    assert.equal(again.ok, true, again.error);
    assert.equal(again.revived, true);
    assert.equal(again.asset.id, first.asset.id,
      'sha256 is UNIQUE and the tombstone is what history points at — a second row would orphan it');
    assert.equal(again.asset.deleted_at, null);
    assert.equal(again.asset.filename, 'revive.pdf',
      'the stored name stays: history already reported sending that name');
    assert.ok(fsy.existsSync(assetPath(again.asset)), 'and the bytes are back on disk');
  });

  test('the root reserve is its own line, not part of "everything else"', () => {
    const v = overview().volume;
    if (v.total === null) return;             // a filesystem that cannot answer
    assert.ok(v.reserved === null || v.reserved >= 0);
    const ours = overview().ours;
    assert.equal(v.other, Math.max(0, v.total - v.free - (v.reserved || 0) - ours),
      'ext4 keeps 5% for root — counting it as OS usage overstated the OS by about a gigabyte');
  });
}

// ── Nothing is deleted while it is in use ─────────────────────────────────────
// "Referenced by" is about the past. This is about right now: bytes on their way
// to Meta, or a live campaign that still has this file to send. Deleting in that
// window does not fail cleanly — the run records an ENOENT against a dealer's
// row, which is indistinguishable from a genuine Meta refusal.
console.log('\nstorage — a file in use is never deleted');
{
  const fsz = require('fs');
  const { holdAsset, flags: liveFlags } = require('./server');

  const upload = name => saveUpload({
    buffer: Buffer.from(`%PDF-1.7 busy ${name} ${Math.random()}`),
    originalname: name, mimetype: 'application/pdf' }).asset;

  // Restores every piece of campaign state these tests move. S is the real
  // module-level object the loop reads, so leaking a phase here would make an
  // unrelated later test think a campaign was running.
  const withCampaign = (runId, phase, fn) => {
    const saved = { phase: S.phase, run: S.currentRunId, header: S.config.headerAssetId,
                    running: liveFlags.running };
    S.phase = phase; S.currentRunId = runId; S.config.headerAssetId = null;
    try { return fn(); }
    finally {
      S.phase = saved.phase; S.currentRunId = saved.run;
      S.config.headerAssetId = saved.header; liveFlags.running = saved.running;
    }
  };

  const runWithHeader = assetId => Number(db
    .prepare('INSERT INTO campaign_runs (started_at, label, header_asset) VALUES (?,?,?)')
    .run(Date.now(), 'busy-test', assetId).lastInsertRowid);

  test('a file being sent right now cannot be deleted, and force does not override it', () => {
    const a = upload('in-flight.pdf');
    const release = holdAsset(a.id);
    try {
      const plain = deleteAsset(a.id);
      assert.equal(plain.ok, false, 'the bytes are on their way to Meta');
      assert.match(plain.error, /being sent right now/);

      const forced = deleteAsset(a.id, { force: true });
      assert.equal(forced.ok, false,
        'force overrules "history points at it" — a judgement about the past. Nobody can overrule a send already in flight');
      assert.ok(fsz.existsSync(assetPath(a)), 'and the file is still on disk');
    } finally { release(); }

    assert.equal(deleteAsset(a.id).ok, true, 'once the send is done it deletes normally');
  });

  test('two concurrent sends need two releases', () => {
    const a = upload('two-holds.pdf');
    const first = holdAsset(a.id);
    const second = holdAsset(a.id);
    first();
    assert.equal(deleteAsset(a.id).ok, false,
      'a campaign send and an inbox send can hold the same file — the first to finish must not clear the second');
    second();
    assert.equal(deleteAsset(a.id).ok, true);
  });

  test('releasing twice cannot clear somebody else\'s hold', () => {
    const a = upload('double-release.pdf');
    const first = holdAsset(a.id);
    const second = holdAsset(a.id);
    first(); first(); first();
    assert.equal(deleteAsset(a.id).ok, false, 'the second send is still running');
    second();
    assert.equal(deleteAsset(a.id).ok, true);
  });

  test('the live campaign\'s own header file cannot be deleted while it runs', () => {
    const a = upload('live-header.pdf');
    const runId = runWithHeader(a.id);
    withCampaign(runId, 'running', () => {
      const r = deleteAsset(a.id, { force: true });
      assert.equal(r.ok, false, 'the run still has contacts to send this header to');
      assert.match(r.error, /campaign is running/);
      assert.ok(fsz.existsSync(assetPath(a)));
    });
    // force, because the run row that made it "live" is also a reference to it:
    // the campaign it belonged to is over, but its history still names the file.
    assert.equal(deleteAsset(a.id, { force: true }).ok, true,
      'and it deletes once the campaign is not running');
  });

  test('the retry phase counts as running — that is what the ladder is', () => {
    const a = upload('waiting-header.pdf');
    const runId = runWithHeader(a.id);
    withCampaign(runId, 'waiting', () => {
      assert.equal(deleteAsset(a.id).ok, false,
        '"waiting" is contacts still owed a message, not a finished campaign');
    });
    deleteAsset(a.id, { force: true });
  });

  test('a campaign that has nothing to do with the file does not protect it', () => {
    const header = upload('other-header.pdf');
    const spare  = upload('unrelated.pdf');
    const runId  = runWithHeader(header.id);
    withCampaign(runId, 'running', () => {
      assert.equal(deleteAsset(spare.id).ok, true,
        'a running campaign is a reason to refuse THIS file, not every file');
    });
    deleteAsset(header.id, { force: true });
  });

  test('the header the operator has just picked is protected too', () => {
    const a = upload('picked-header.pdf');
    // No run row points at it yet — this is the file the campaign about to send
    // is configured to use, which is the window between Start and the first send.
    const saved = { phase: S.phase, header: S.config.headerAssetId };
    S.phase = 'running'; S.config.headerAssetId = a.id;
    try {
      assert.equal(deleteAsset(a.id, { force: true }).ok, false,
        'the loop reads S.config.headerAssetId on its very next send');
    } finally { S.phase = saved.phase; S.config.headerAssetId = saved.header; }
    assert.equal(deleteAsset(a.id).ok, true);
  });

  test('bulk removal reports the refusal per item and leaves the bytes alone', () => {
    const busy = upload('bulk-busy.pdf');
    const free = upload('bulk-free.pdf');
    const release = holdAsset(busy.id);
    try {
      const r = removeMany([
        { store: 'upload', id: busy.id, force: true },
        { store: 'upload', id: free.id },
      ]);
      assert.equal(r.removed, 1, 'the idle file goes');
      assert.equal(r.failed, 1, 'the one being sent does not');
      assert.match(r.results.find(x => String(x.id) === String(busy.id)).error, /being sent right now/);
      assert.ok(fsz.existsSync(assetPath(busy)), 'and its bytes are untouched');
    } finally { release(); }
  });

  // The whole point of the hold: the window it covers is an await, and an
  // operator on the Storage page is a different request that can land inside it.
  testAsync('a delete landing mid-send is refused, and works once the send returns', async () => {
    const CFGx = require('./src/config').CFG;
    const savedToken = CFGx.accessToken, savedPhone = CFGx.phoneNumberId;
    CFGx.accessToken = 'test-token'; CFGx.phoneNumberId = '1234567890';

    const asset = upload('mid-send.pdf');
    db.prepare('UPDATE media_assets SET media_id = ?, media_id_at = ? WHERE id = ?')
      .run(`mid-${asset.id}`, Date.now(), asset.id);
    const now = Date.now();
    db.prepare('INSERT OR REPLACE INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?,?,0,?,?)')
      .run('919700000099', 'Busy Tester', now, now);

    let duringSend = null;
    const restore = stubGraph(async () => {
      // Meta has the request; the message is not accepted yet. This is exactly
      // the moment the file must not disappear.
      duringSend = deleteAsset(asset.id, { force: true });
      return { ok: true, headers: new Map(), json: async () => ({ messages: [{ id: 'busy-out-1' }] }) };
    });

    try {
      const sent = await sendMedia('919700000099', asset.id, 'price list');
      assert.equal(sent.ok, true, sent.error);
      assert.equal(duringSend.ok, false, 'the delete arrived while the send was in flight');
      assert.match(duringSend.error, /being sent right now/);
      assert.ok(fsz.existsSync(assetPath(asset)), 'so the bytes survived the send');
      assert.equal(deleteAsset(asset.id, { force: true }).ok, true,
        'and the hold is released when the send returns, not left behind');
    } finally {
      restore();
      CFGx.accessToken = savedToken; CFGx.phoneNumberId = savedPhone;
    }
  });
}

// ── Driving the real loop, and calling a campaign route, from a test ──────────
// Function declarations, so they are hoisted and any section can use them.
//
// Every test that lets the loop run needs the same scaffolding and, above all,
// the same teardown: the loop is Stopped and waited out BEFORE fetch is put
// back, because a loop still inside an await when the stub comes off would
// carry on against the real Graph API. campaign.json and warmup.json live at
// the repo root and the loop writes both, so they are snapshotted and restored.
async function withLoop(stubFetch, body, { exitMs = 5000 } = {}) {
  const M = require('./server');
  const { CFG: cfg, FILES: files } = require('./src/config');
  const fs = require('node:fs');
  const saved = {
    cfg: { ...cfg }, fetch: global.fetch, config: { ...M.S.config },
    days: [...M.W.days], enabled: M.W.enabled, quality: M.S.quality,
    run: M.S.currentRunId, phase: M.S.phase, reason: M.S.pauseReason,
  };
  const snap = [files.campaign, files.warmup].map(f => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]);
  Object.assign(M.S.config, { delaySec: 0, dailyCap: 0, headerAssetId: null });
  M.W.enabled = false;
  // Already a sending day, so markWarmupDay() is a no-op and writes nothing.
  if (!M.W.days.includes(todayKey())) M.W.days.push(todayKey());
  M.flags.stopFlag = false; M.flags.pauseFlag = false;
  global.fetch = stubFetch;
  const h = {
    M,
    // What an upload does: open a run, stage its queue, make it current.
    stage(contacts, label) { const id = M.startRun(label); M.buildRun(id, contacts); return id; },
    // What /start does once its checks pass.
    start() { M.S.phase = 'running'; M.S.pauseReason = null; M.startLoop(); },
    async until(pred, ms = 3000) {
      const end = Date.now() + ms;
      while (!pred() && Date.now() < end) await new Promise(r => setTimeout(r, 10));
      return pred();
    },
    row: (run, phone) => M.db.prepare('SELECT * FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, phone),
  };
  try {
    await body(h);
  } finally {
    M.flags.stopFlag = true;
    const exited = await h.until(() => !M.flags.running, exitMs);
    // Only a loop that has exited gets the real fetch back. One still inside an
    // await would carry on against the real Graph API, and walk whichever run
    // is current once the state below is put back — so the stub and the Stop
    // stay in place and the test fails, rather than carrying on as if it had.
    if (exited) { M.flags.stopFlag = false; global.fetch = saved.fetch; }
    M.flags.pauseFlag = false;
    Object.assign(cfg, saved.cfg);
    for (const k of Object.keys(M.S.config)) if (!(k in saved.config)) delete M.S.config[k];
    Object.assign(M.S.config, saved.config);
    M.W.days = saved.days; M.W.enabled = saved.enabled; M.S.quality = saved.quality;
    Object.assign(M.S, { currentRunId: saved.run, phase: saved.phase, pauseReason: saved.reason });
    for (const [f, prev] of snap) if (prev) fs.writeFileSync(f, prev); else fs.rmSync(f, { force: true });
    assert.ok(exited, `the loop did not exit within ${exitMs} ms of Stop — the fetch stub and the Stop are left in place`);
  }
}

// withLoop's own teardown. If the loop has not exited after its Stop, putting
// the real fetch back would let a live loop carry on against Meta — so the
// teardown must fail loudly, leaving the stub and the Stop in place. Here the
// send never answers until the test releases it; afterwards the loop's own
// writes are undone, because they land after withLoop has restored everything.
testAsync('withLoop fails, stub still in place, when the loop outlives its Stop', async () => {
  const M = require('./server');
  const { FILES: files } = require('./src/config');
  const fsw = require('node:fs');
  const snap = [files.campaign, files.warmup].map(f => [f, fsw.existsSync(f) ? fsw.readFileSync(f) : null]);
  const saved = { fetch: global.fetch, phase: M.S.phase, reason: M.S.pauseReason, days: [...M.W.days] };
  let release = null;
  const stuck = () => new Promise(r => { release = () => r(graphOk('wamid.stuck.1')); });
  try {
    await assert.rejects(withLoop(stuck, async h => {
      h.stage([{ dialStr: '919000033301', name: 'Asha' }], 'stuck-loop');
      h.start();
    }, { exitMs: 100 }), /did not exit/);
    assert.equal(global.fetch, stuck, 'the stub stays in place while a loop is alive');
  } finally {
    release?.();                                   // the send answers; the loop sees the Stop and exits
    const end = Date.now() + 3000;
    while (M.flags.running && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    M.flags.stopFlag = false;
    global.fetch = saved.fetch;
    Object.assign(M.S, { phase: saved.phase, pauseReason: saved.reason });
    M.W.days = saved.days;
    for (const [f, prev] of snap) if (prev) fsw.writeFileSync(f, prev); else fsw.rmSync(f, { force: true });
  }
});

// Graph's two answers to a send, as the stubbed fetch returns them.
function graphOk(id) {
  return { ok: true, headers: new Map(), json: async () => ({ messages: [{ id }] }) };
}
function graphErr(error) {
  return { ok: false, headers: new Map(), json: async () => ({ error }) };
}

// A campaign route called the way Express calls it, minus the socket: the
// handlers are thin, and HTTP would only add a port to close and a stubbed
// fetch that has to wave localhost through.
function callRoute(method, path, body = {}, routerPath = './src/routes/campaign') {
  const router = require(routerPath);
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${path} on the campaign router`);
  return new Promise((resolve, reject) => {
    const res = { status() { return this; }, json(o) { resolve(o); return this; } };
    Promise.resolve(layer.route.stack[0].handle({ body, query: {}, params: {} }, res, reject)).catch(reject);
  });
}

// ── Tests that drive the real loop ─────────────────────────────────────────────
// Most of this file tests the loop's pieces from outside it. The tests in this
// block — and the others that call withLoop() — cannot: their bugs are races
// between a route or a webhook and an `await` inside the loop, and there is no
// way to observe those from outside. `fetch` is stubbed so the interruption
// lands at exactly the wrong moment every run, rather than sometimes; the first
// one below is the Reset that lands mid-send.
console.log('\na Reset that lands mid-send');
{
  const M = require('./server');
  const { startLoop, flags, buildRun, startRun } = M;
  const { CFG: CFGr } = require('./src/config');
  const { FILES: FILESr } = require('./src/config');
  const fsr = require('node:fs');

  testAsync('a Reset during the send cannot mis-file the message or lose the stamp', async () => {
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, fetch: global.fetch,
                    days: [...W.days], enabled: W.enabled, delay: S.config.delaySec,
                    cap: S.config.dailyCap, run: S.currentRunId, phase: S.phase };
    // These two files live at the repo root and the loop writes both. Snapshot
    // them, exactly like the warm-up reconciliation test does.
    const hadC = fsr.existsSync(FILESr.campaign);
    const prevC = hadC ? fsr.readFileSync(FILESr.campaign) : null;
    const hadW = fsr.existsSync(FILESr.warmup);
    const prevW = hadW ? fsr.readFileSync(FILESr.warmup) : null;

    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p';
    S.config.delaySec = 1; S.config.dailyCap = 0; S.config.headerAssetId = null;
    W.enabled = false;
    // Already a sending day, so markWarmupDay is a no-op and writes nothing.
    if (!W.days.includes(todayKey())) W.days.push(todayKey());

    const runId = startRun('reset-mid-send');
    buildRun(runId, [{ dialStr: '919300000001', name: 'Mid' }]);
    S.currentRunId = runId;
    S.phase = 'running';
    flags.stopFlag = false; flags.pauseFlag = false;

    // Meta accepts the send — and the operator presses Reset while we are still
    // inside this await. That is the whole race, made deterministic.
    global.fetch = async () => {
      S.currentRunId = null;                       // what POST /api/reset does
      return { ok: true, headers: new Map(),
               json: async () => ({ messages: [{ id: 'wamid.midreset' }] }) };
    };

    try {
      startLoop();
      const until = Date.now() + 8000;
      while (flags.running && Date.now() < until) await new Promise(r => setTimeout(r, 25));
      assert.equal(flags.running, false, 'the loop must have finished');

      const row = db.prepare('SELECT wamid, skipped_reason FROM run_recipients WHERE run_id = ? AND phone = ?')
        .get(runId, '919300000001');
      assert.equal(row.wamid, 'wamid.midreset',
        'the queue row must carry the stamp — an unstamped row is a contact the resume would message a second time');

      const msg = db.prepare("SELECT run_id, type FROM messages WHERE wamid = 'wamid.midreset'").get();
      assert.equal(msg.run_id, runId,
        'and the message belongs to the run that sent it — run_id NULL is the inbox-reply bucket, '
        + 'so a template landing there is counted as a customer conversation for ever');
      assert.equal(countsForRun(runId).accepted, 1, 'which is what makes it countable at all');
    } finally {
      global.fetch = saved.fetch;
      CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone;
      S.config.delaySec = saved.delay; S.config.dailyCap = saved.cap;
      W.days = saved.days; W.enabled = saved.enabled;
      S.currentRunId = saved.run; S.phase = saved.phase;
      flags.stopFlag = false; flags.pauseFlag = false;
      if (hadC) fsr.writeFileSync(FILESr.campaign, prevC); else fsr.rmSync(FILESr.campaign, { force: true });
      if (hadW) fsr.writeFileSync(FILESr.warmup, prevW);   else fsr.rmSync(FILESr.warmup, { force: true });
    }
  });

  // ── A failure webhook that beats the send's own response ────────────────────
  // The other mid-send race. Meta's status webhook can arrive while the send API
  // has still not answered, and the message row that status is about only
  // exists once the loop records the send. It used to be logged and dropped,
  // with the envelope stamped processed — and a dropped `failed` is a contact
  // the retry ladder never sees: the run closed "1 of 1 sent", nobody owed.
  const failedEnvelope = (wamid, to, code, title) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { statuses: [{
      id: wamid, status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)),
      recipient_id: to, errors: [{ code, title }] }] } }] }],
  });

  testAsync('a failure webhook that beats its own send response still reaches the retry ladder', async () => {
    const { processEnvelope } = require('./src/services/ingest');
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, fetch: global.fetch,
                    days: [...W.days], enabled: W.enabled, delay: S.config.delaySec,
                    cap: S.config.dailyCap, header: S.config.headerAssetId,
                    run: S.currentRunId, phase: S.phase };
    const hadC = fsr.existsSync(FILESr.campaign);
    const prevC = hadC ? fsr.readFileSync(FILESr.campaign) : null;
    const hadW = fsr.existsSync(FILESr.warmup);
    const prevW = hadW ? fsr.readFileSync(FILESr.warmup) : null;

    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p';
    S.config.delaySec = 0; S.config.dailyCap = 0; S.config.headerAssetId = null;
    W.enabled = false;
    if (!W.days.includes(todayKey())) W.days.push(todayKey());

    const runId = startRun('status-before-send');
    buildRun(runId, [{ dialStr: '919300000555', name: 'Early' }]);
    S.currentRunId = runId;
    S.phase = 'running';
    flags.stopFlag = false; flags.pauseFlag = false;

    // Meta refuses the message — and says so over the webhook — while the send
    // itself is still inside this await. The whole race, made deterministic.
    global.fetch = async () => {
      processEnvelope(failedEnvelope('wamid.beaten', '919300000555', 131049, 'Not delivered'));
      return { ok: true, headers: new Map(),
               json: async () => ({ messages: [{ id: 'wamid.beaten' }] }) };
    };

    const rowQ = db.prepare(
      'SELECT wamid, skipped_reason, error_code, attempts FROM run_recipients WHERE run_id = ? AND phone = ?');
    let row;
    try {
      startLoop();
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        row = rowQ.get(runId, '919300000555');
        if (row.skipped_reason === 'retry' || !flags.running) break;
        await new Promise(r => setTimeout(r, 25));
      }
      // Parked a day out on the 131049 ladder, which is where it belongs. Stop
      // it so the suite does not wait with it.
      flags.stopFlag = true;
      const gone = Date.now() + 4000;
      while (flags.running && Date.now() < gone) await new Promise(r => setTimeout(r, 25));

      assert.equal(db.prepare("SELECT status FROM messages WHERE wamid = 'wamid.beaten'").get().status, 'failed',
        'the held status is applied the moment the send is recorded');
      assert.equal(row.skipped_reason, 'retry',
        'and the ladder saw it — a failure it never sees is a contact never retried');
      assert.equal(row.wamid, null, 'un-stamped, so the queue knows another attempt is owed');
      assert.equal(row.error_code, 131049, 'stamped with what Meta actually said');
      assert.equal(row.attempts, 1, 'one rung, exactly as if the webhook had come second');
    } finally {
      global.fetch = saved.fetch;
      CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone;
      S.config.delaySec = saved.delay; S.config.dailyCap = saved.cap; S.config.headerAssetId = saved.header;
      W.days = saved.days; W.enabled = saved.enabled;
      S.currentRunId = saved.run; S.phase = saved.phase;
      flags.stopFlag = false; flags.pauseFlag = false;
      if (hadC) fsr.writeFileSync(FILESr.campaign, prevC); else fsr.rmSync(FILESr.campaign, { force: true });
      if (hadW) fsr.writeFileSync(FILESr.warmup, prevW);   else fsr.rmSync(FILESr.warmup, { force: true });
    }
  });

  // /test-send records through the same recordOutbound, so the same race lands
  // there. A test send is the cheapest place to learn a number is not on
  // WhatsApp, and that must not depend on which arrived first.
  testAsync('a test send whose failure beats its response still switches the dead number off', async () => {
    const { processEnvelope } = require('./src/services/ingest');
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, waba: CFGr.wabaId,
                    fetch: global.fetch, config: { ...S.config }, days: [...W.days], phase: S.phase, warm: W.enabled };
    const hadW = fsr.existsSync(FILESr.warmup);
    const prevW = hadW ? fsr.readFileSync(FILESr.warmup) : null;

    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p'; CFGr.wabaId = 'waba-test';
    // No cap in force: a test send counts toward one now, and this test is about the race, not the cap.
    Object.assign(S.config, { templateName: 'race_check', headerAssetId: null, mmLite: false, dailyCap: 0 });
    W.enabled = false;
    S.phase = 'idle';
    // Already a sending day, so a successful send stamps nothing into warmup.json.
    if (!W.days.includes(todayKey())) W.days.push(todayKey());

    const dialStr = '919300000556';
    const real = saved.fetch;
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1')) return real(url, opts);
      if (u.includes('/message_templates')) {
        return { ok: true, json: async () => ({ data: [{
          name: 'race_check', status: 'APPROVED', category: 'MARKETING', language: S.config.templateLanguage,
          components: [{ type: 'BODY', text: 'Hello from the race test' }] }] }) };
      }
      processEnvelope(failedEnvelope('wamid.ts-beaten', dialStr, 131026, 'Message undeliverable'));
      return { ok: true, headers: new Map(),
               json: async () => ({ messages: [{ id: 'wamid.ts-beaten' }] }) };
    };

    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/campaign'));
    const server = http.createServer(a);
    await new Promise(r => server.listen(0, r));
    try {
      const r = await (await real(`http://127.0.0.1:${server.address().port}/api/test-send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ numbers: [dialStr] }),
      })).json();
      assert.equal(r.ok, true, `the send itself was accepted: ${JSON.stringify(r)}`);
      assert.equal(db.prepare("SELECT status FROM messages WHERE wamid = 'wamid.ts-beaten'").get().status, 'failed',
        'the held status is applied to the test send too');
      assert.equal(contacts.isDisabled(dialStr), true,
        'and an undeliverable number is switched off whichever arrived first — the webhook or the response');
    } finally {
      server.close();
      global.fetch = saved.fetch;
      CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone; CFGr.wabaId = saved.waba;
      Object.assign(S.config, saved.config);
      W.days = saved.days; S.phase = saved.phase; W.enabled = saved.warm;
      if (hadW) fsr.writeFileSync(FILESr.warmup, prevW); else fsr.rmSync(FILESr.warmup, { force: true });
    }
  });

  // ── A rate limit that does not clear must not own the campaign ──────────────
  // 4 / 80007 / 130429 are limits on the ACCOUNT, so walking on to the next contact only meets them again,
  // and handing this contact to the ladder punished one person for the account's pace. The loop parks instead.
  testAsync('a wait whose time has already passed still gives the event loop a turn', async () => {
    const { sleepUntil } = require('./src/services/campaign');
    let ran = false;
    setTimeout(() => { ran = true; }, 0);
    await sleepUntil(Date.now() - 1);
    assert.ok(ran, 'a stubbed send never yields, so a wait that returns on a microtask spins the loop and starves every timer, Stop included');
  });
  testAsync('a rate limit that never clears parks the campaign, never the contact', async () => {
    const savedFloor = M.BACKOFF.rateFloorMs;
    M.BACKOFF.rateFloorMs = 0;   // the deadline has passed before the loop waits: the case that used to spin without yielding
    const to = [];
    try {
      await withLoop(async (u, o) => {
        to.push(JSON.parse(o.body).to);
        return { ok: false, headers: new Map([['retry-after', '0']]),
                 json: async () => ({ error: { code: 130429, message: 'Throughput rate limit reached' } }) };
      }, async h => {
        const run = h.stage([{ dialStr: '919300000777', name: 'Asha' }, { dialStr: '919300000778', name: 'Rahul' }], 'rate-limited');
        h.start();
        assert.ok(await h.until(() => to.length >= 6), 'the loop keeps probing the same contact while the limit lasts');
        const row = h.row(run, '919300000777');
        assert.equal(row.skipped_reason, null, 'still pending: nothing about this contact failed');
        assert.equal(row.attempts, 0, 'and no ladder rung was spent on the account\'s limit');
        assert.ok(to.every(p => p === '919300000777'), 'nobody else is tried into the same limit');
        assert.match(h.M.S.pauseReason || '', /rate limit.*\[130429\].*resumes at/i, 'the pause names the limit and when it lifts');
        assert.equal(h.M.flags.pauseFlag, false, 'the loop\'s own pause: it lifts by itself, and Resume is refused');
      });
    } finally { M.BACKOFF.rateFloorMs = savedFloor; }
  });
  // A rate limit answering a send that was in flight when the campaign was
  // parked under the flag must not repaint the park. Over the operator's Pause
  // it wrote "auto-resuming" — and a reason that is not USER_PAUSE makes the
  // next boot resume on its own; over a halt it promised an auto-resume that
  // never comes, and hid the code the operator has to fix.
  testAsync('a rate limit does not repaint a pause that was set while the send was in flight', async () => {
    let sends = 0;
    const limited = () => ({ ok: false, headers: new Map([['retry-after', '0']]),
      json: async () => ({ error: { code: 130429, message: 'Throughput rate limit reached' } }) });
    await withLoop(async () => {
      sends++;
      if (sends === 1) { callRoute('post', '/pause'); return limited(); }        // the operator pauses mid-send
      if (sends === 3) {                                                        // a halt lands mid-send
        M.handleDeliveryFailure(M.applyStatus({ id: 'wamid.m2.2', status: 'failed',
          errors: [{ code: 131042, title: 'Business eligibility payment issue' }] }));
        return limited();
      }
      return graphOk(`wamid.m2.${sends}`);
    }, async h => {
      const { S, flags } = h.M;
      h.stage([{ dialStr: '919000033201', name: 'Asha' }, { dialStr: '919000033202', name: 'Rahul' }], 'rate-limit-paint');
      h.start();
      await h.until(() => sends === 1 && S.phase === 'paused');
      await new Promise(r => setTimeout(r, 50));
      assert.equal(S.pauseReason, h.M.USER_PAUSE, 'the operator\'s pause stays theirs, so a reboot does not resume it');

      assert.equal((await callRoute('post', '/resume')).ok, true);
      await h.until(() => sends === 3 && flags.pauseFlag);
      await new Promise(r => setTimeout(r, 50));
      assert.match(S.pauseReason || '', /^Campaign paused — .+ \[131042\]$/,
        'the halt names the code to fix — "auto-resuming" would promise a resume that never comes');
    });
  });

  // The SEND-TIME halt branch (haltsCampaign, right after sendTemplate) had no
  // guard at all against a Stop or a Pause landing in the same window — unlike
  // the rate-limit branch just above (B3's M2 fix). A Stop already writes
  // S.phase='idle'/S.pauseReason=null synchronously in the route, before this
  // send even resolves; overwriting that with 'paused' and a halt reason, then
  // persisting it with saveCampaignNow(), leaves a crash in the gap before the
  // loop's own stopFlag check runs again free to resurrect a campaign the
  // operator stopped. The loop's own flag check owns what happens next — Stop
  // exits idle on its very next iteration — so this branch must defer to it
  // rather than writing an answer of its own.
  testAsync('a Stop landing during a halting send is not painted over as a resumable pause', async () => {
    let sends = 0;
    await withLoop(async () => {
      sends++;
      await callRoute('post', '/stop');                    // lands while this send is still in flight
      return graphErr({ code: 190, message: 'Error validating access token' });
    }, async h => {
      const { S: s, flags } = h.M;
      h.stage([{ dialStr: '919000034101', name: 'Asha' }], 'halt-during-stop');
      h.start();
      await h.until(() => !flags.running);
      assert.equal(s.phase, 'idle', 'a Stop is final — a halt landing after it must not repaint it as paused');
      assert.equal(s.pauseReason, null, 'nothing here may leave a stale halt reason behind an already-stopped run');
      assert.equal(flags.pauseFlag, false, 'the halt branch must not turn a stopped run into one Resume could lift');
      assert.equal(sends, 1, 'the loop must not keep sending after a Stop landed mid-send');
      assert.ok(!s.logs.some(l => /190/.test(l.msg) && /paused, nobody was skipped/.test(l.msg)),
        'the halt must not be announced as a fresh park once the campaign is already stopping');
    });
  });

  // Same race, the operator's own Pause instead of a Stop. USER_PAUSE is what
  // tells resumeIfInterrupted this pause is the operator's to lift, not one the
  // loop gave itself — overwriting it with the halt reason silently turned an
  // operator Pause into one the next boot auto-resumes on its own.
  testAsync('a Pause landing during a halting send keeps USER_PAUSE, not the halt reason', async () => {
    let sends = 0;
    await withLoop(async () => {
      sends++;
      await callRoute('post', '/pause');                   // lands while this send is still in flight
      return graphErr({ code: 190, message: 'Error validating access token' });
    }, async h => {
      const { S: s, flags, USER_PAUSE: up } = h.M;
      h.stage([{ dialStr: '919000034111', name: 'Rahul' }], 'halt-during-pause');
      h.start();
      await h.until(() => sends === 1 && s.logs.some(l => /190/.test(l.msg)));
      assert.equal(s.pauseReason, up, 'the operator\'s own Pause must not be overwritten by the halt reason');
      assert.equal(s.phase, 'paused');
      assert.equal(flags.pauseFlag, true, 'still set, so Resume is theirs to press');
      assert.equal(sends, 1, 'the fault must not be probed again while the operator\'s pause holds');
      assert.ok(s.logs.some(l => /190/.test(l.msg) && /already paused, so nothing else changes/.test(l.msg)),
        'the fault is still said out loud in one line, even though the pause stays the operator\'s');
    });
  });

  // Same race again, but the pause already there is the loop's OWN — an
  // earlier halt (a previous contact here, or handleDeliveryFailure on the
  // webhook thread) rather than the operator's. Gating on
  // S.pauseReason === USER_PAUSE alone left an earlier halt's reason just as
  // overwritable as no pause at all: a second, unrelated fault replaced the
  // FIRST one's reason with its own, and the operator lost the fact that
  // actually parked the campaign. flags.pauseFlag is the signal both cases
  // share, and mirrors handleDeliveryFailure's own webhook entrance exactly.
  testAsync('a halt landing on an already halt-paused loop keeps the first reason', async () => {
    let sends = 0;
    await withLoop(async () => {
      sends++;
      // An earlier halt already parked the run under its own reason. Set
      // directly rather than via a second send: the loop offers a paused
      // run no further attempts, so a real second send could never race here.
      const M = require('./server');
      M.flags.pauseFlag = true;
      M.S.phase = 'paused';
      M.S.pauseReason = 'Campaign paused — first fault [131042]';
      return graphErr({ code: 190, message: 'Error validating access token' });
    }, async h => {
      const { S: s, flags } = h.M;
      h.stage([{ dialStr: '919000034121', name: 'Marco' }], 'halt-during-halt');
      h.start();
      await h.until(() => sends === 1 && s.logs.some(l => /190/.test(l.msg)));
      assert.equal(s.pauseReason, 'Campaign paused — first fault [131042]',
        'the first halt\'s reason is kept, not overwritten by the second fault');
      assert.equal(s.phase, 'paused');
      assert.equal(flags.pauseFlag, true);
      assert.equal(sends, 1, 'the loop must not probe the fault again while the campaign is already paused');
      assert.ok(s.logs.some(l => /190/.test(l.msg) && /already paused, so nothing else changes/.test(l.msg)),
        'the second fault is still said out loud in one line, even though the first reason stays on screen');
    });
  });

  // ── An account-level fault must pause the campaign, not burn the list ───────
  // Every send after an expired token / paused template / billing hold fails
  // identically. The loop used to write that identical failure once per contact
  // at delaySec intervals — a 1000-row list became a 1000-line report of one
  // fact. Now the first such failure parks the campaign with the contact still
  // PENDING, and Resume (allowed, because pauseFlag is set) retries them first.
  testAsync('an account-level failure pauses the campaign instead of failing the list', async () => {
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, fetch: global.fetch,
                    days: [...W.days], enabled: W.enabled, delay: S.config.delaySec,
                    cap: S.config.dailyCap, run: S.currentRunId, phase: S.phase, reason: S.pauseReason };
    const hadC = fsr.existsSync(FILESr.campaign);
    const prevC = hadC ? fsr.readFileSync(FILESr.campaign) : null;
    const hadW = fsr.existsSync(FILESr.warmup);
    const prevW = hadW ? fsr.readFileSync(FILESr.warmup) : null;

    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p';
    S.config.delaySec = 0; S.config.dailyCap = 0; S.config.headerAssetId = null;
    W.enabled = false;
    if (!W.days.includes(todayKey())) W.days.push(todayKey());

    const runId = startRun('halted');
    buildRun(runId, [{ dialStr: '919300000801', name: 'A' }, { dialStr: '919300000802', name: 'B' }]);
    S.currentRunId = runId; S.phase = 'running';
    flags.stopFlag = false; flags.pauseFlag = false;

    let sends = 0;
    global.fetch = async () => {
      sends++;
      return { ok: false, headers: new Map(),
               json: async () => ({ error: { code: 132001, message: 'Template not found' } }) };
    };

    try {
      startLoop();
      const until = Date.now() + 4000;
      while (S.phase !== 'paused' && Date.now() < until) await new Promise(r => setTimeout(r, 25));

      assert.equal(S.phase, 'paused', 'a template-level fault parks the campaign');
      assert.equal(flags.pauseFlag, true, 'via pauseFlag, so the loop stays awake and /api/resume is allowed');
      assert.match(S.pauseReason || '', /132001/, 'and the reason names the code the operator has to fix');
      assert.equal(sends, 1, 'one probe, not one failure per contact');
      const rows = db.prepare('SELECT skipped_reason, wamid FROM run_recipients WHERE run_id = ?').all(runId);
      assert.ok(rows.every(r => r.skipped_reason === null && r.wamid === null),
        'nobody was skipped and nobody was consumed — a Resume after the fix loses no one');

      flags.stopFlag = true;
      const gone = Date.now() + 3000;
      while (flags.running && Date.now() < gone) await new Promise(r => setTimeout(r, 25));
      assert.equal(flags.running, false);
    } finally {
      global.fetch = saved.fetch;
      CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone;
      S.config.delaySec = saved.delay; S.config.dailyCap = saved.cap;
      W.days = saved.days; W.enabled = saved.enabled;
      S.currentRunId = saved.run; S.phase = saved.phase; S.pauseReason = saved.reason;
      flags.stopFlag = false; flags.pauseFlag = false;
      if (hadC) fsr.writeFileSync(FILESr.campaign, prevC); else fsr.rmSync(FILESr.campaign, { force: true });
      if (hadW) fsr.writeFileSync(FILESr.warmup, prevW);   else fsr.rmSync(FILESr.warmup, { force: true });
    }
  });

  // The same halt arriving the way it mostly does: Meta accepted the send and
  // refuses it over the status webhook while the loop is already on to the next
  // contact. The send in flight cannot be recalled; nobody after it is sent into
  // the fault, and Resume carries on from the next contact.
  testAsync('an account-level failure that arrives by webhook stops the loop before the next contact', async () => {
    let sends = 0, halted = null;
    await withLoop(async () => {
      if (++sends === 2) {
        // Meta refuses the FIRST send while the loop is sending the second.
        const failure = M.applyStatus({ id: 'wamid.haltw.1', status: 'failed',
                                        errors: [{ code: 131042, title: 'Business eligibility payment issue' }] });
        halted = failure && M.handleDeliveryFailure(failure);
      }
      return graphOk(`wamid.haltw.${sends}`);
    }, async h => {
      const { S } = h.M;
      const p = ['919000035101', '919000035102', '919000035103'];
      const run = h.stage(p.map((dialStr, i) => ({ dialStr, name: ['Asha', 'Rahul', 'Marco'][i] })), 'halt-webhook');
      h.start();
      await h.until(() => h.row(run, p[1]).wamid !== null);        // the send in flight has landed
      await new Promise(r => setTimeout(r, 100));                   // room for a third, were the loop still walking

      assert.equal(halted, 'halted', 'the billing hold parked the campaign from the webhook');
      assert.equal(S.phase, 'paused');
      assert.match(S.pauseReason || '', /131042/, 'and the reason names the code the operator has to fix');
      assert.equal(sends, 2, 'the send already in flight completes; nobody after it is sent into the fault');
      assert.equal(h.row(run, p[2]).attempted_at, null, 'the third contact is untouched');

      const resumed = await callRoute('post', '/resume');
      assert.equal(resumed.ok, true, 'Resume is how the operator says "fixed it" — the flag makes it theirs to press');
      await h.until(() => h.row(run, p[2]).wamid !== null);
      assert.equal(sends, 3, 'and the loop carries on from the next contact, skipping nobody');
    });
  });

  // A Stop is final, and a burst of halt webhooks must not undo it. /stop clears
  // pauseFlag and says idle, but the loop takes up to half a second to notice. A
  // second refusal landing in that window re-parked the campaign, the loop's
  // exit then promoted the repainted phase to 'done' — the one phase a failure
  // webhook reopens — and a later 131049 restarted the run and sent to the next
  // contact on a list the operator had stopped.
  testAsync('a Stop during a burst of halt webhooks stays a Stop', async () => {
    let sends = 0;
    const refused = (wamid, code) => M.handleDeliveryFailure(
      M.applyStatus({ id: wamid, status: 'failed', errors: [{ code, title: 'refused' }] }));
    await withLoop(async () => {
      if (++sends === 3) refused('wamid.stopburst.1', 131042);   // the first refusal lands during the third send
      return graphOk(`wamid.stopburst.${sends}`);
    }, async h => {
      const { S, flags } = h.M;
      const p = ['919000037101', '919000037102', '919000037103', '919000037104'];
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Sarah' })), 'stop-burst');
      h.start();
      await h.until(() => h.row(run, p[2]).wamid !== null && S.phase === 'paused');
      assert.equal(flags.pauseFlag, true, 'precondition: the first refusal parked the campaign');

      const stopped = callRoute('post', '/stop');     // the handler runs now; the loop is still in its idle sleep
      assert.notEqual(refused('wamid.stopburst.2', 131042), 'halted', 'a Stop in flight is final — the next refusal must not re-park it');
      assert.equal((await stopped).ok, true);
      await h.until(() => !flags.running);
      assert.equal(S.phase, 'idle', 'a Stop leaves the campaign idle, never "done" — done is what a failure webhook reopens');
      assert.equal(flags.pauseFlag, false, 'and no pause is left behind for the next Start to trip over');

      assert.equal(refused('wamid.stopburst.3', 131049), 'stopped',
        'Stop is final: the failure is on the message row, and nobody is put back on a ladder for a campaign that ended');
      await new Promise(r => setTimeout(r, 200));
      assert.equal(flags.running, false, 'but a webhook must not restart a campaign the operator stopped');
      assert.equal(sends, 3, 'nobody after the Stop is sent to');
      assert.equal(h.row(run, p[3]).attempted_at, null, 'the fourth contact is untouched');
    });
  });

  // The loop's own half of the same rule: only /stop and /reset set stopFlag,
  // and both mean idle, so whatever repaints the phase between the Stop and the
  // loop's exit, the exit says idle — never 'done', which a webhook reopens.
  testAsync('a Stop always exits idle, whatever was painted after it', async () => {
    await withLoop(async () => graphOk('wamid.stopidle.1'), async h => {
      const { S, flags } = h.M;
      h.stage([{ dialStr: '919000037111', name: 'Marco' }, { dialStr: '919000037112', name: 'Asha' }], 'stop-idle');
      h.start();
      await callRoute('post', '/pause');               // lands during the first send; the loop then idles
      await callRoute('post', '/stop');
      S.phase = 'paused'; S.pauseReason = 'painted late'; // any writer landing before the loop notices
      await h.until(() => !flags.running);
      assert.equal(S.phase, 'idle', 'a stopped run must not end "done"');
      assert.equal(S.pauseReason, null);
      assert.equal(flags.pauseFlag, false);
    });
  });

  // ── A throttle on the NUMBER parks the whole loop ───────────────────────────
  // 131048 is Meta limiting the sending number over spam signals: while it is in
  // force every send fails. The loop used to park only the contact who met it and
  // walk straight on — on a long list, hundreds of guaranteed failures at full
  // tempo, each burning a rung and feeding the signal that raised the throttle.
  // Now it parks until the latest live 131048 rung on the queue, and the next
  // contact after that is a single probe.
  testAsync('131048 at send time parks the loop — the rest of the list is not walked into it', async () => {
    let sends = 0;
    await withLoop(async () => (++sends === 1
      ? graphErr({ code: 131048, message: 'Spam rate limit hit' })
      : graphOk(`wamid.t48s.${sends}`)), async h => {
      const { S, flags } = h.M;
      const p = ['919000032101', '919000032102', '919000032103'];
      const run = h.stage(p.map((dialStr, i) => ({ dialStr, name: ['Asha', 'Rahul', 'Marco'][i] })), 'throttle-send');
      h.start();
      await h.until(() => S.phase === 'paused' && /131048/.test(S.pauseReason || ''));

      assert.match(S.pauseReason || '',
        /^Meta is limiting this number over spam signals \[131048\] — sending pauses until .+\. Contacts already reached are unaffected\.$/,
        'the operator is told which limit stopped the run');
      const until = h.M.senderThrottleUntil(run);
      assert.ok(until > Date.now(), 'the deadline is the queue\'s own 131048 rung');
      assert.ok(S.pauseReason.includes(h.M.istDateTime(until)), 'and until when, in IST, with its date');
      assert.equal(sends, 1, 'a sender-level throttle fails every send — the next contacts must not be burned');
      assert.equal(h.row(run, p[1]).attempted_at, null, 'the next contact has not been touched');

      const resume = await callRoute('post', '/resume');
      assert.equal(resume.ok, false, 'Resume cannot beat a throttle on the number — the loop is asleep until it lifts');
      assert.match(resume.error, /131048/, 'and the refusal is the sentence that explains why');

      flags.stopFlag = true;
      const t0 = Date.now();
      await h.until(() => !flags.running);
      assert.equal(flags.running, false);
      // sleepUntil polls in slices of up to ONE SECOND (campaign.js) — Stop can
      // land right after a slice starts, so the true worst case is close to
      // 1000ms before flags.stopFlag is even read again, before any of the
      // Stop branch's own work (saveCampaignNow, broadcast). 1500ms left under
      // 500ms of margin over that documented granularity and failed for real
      // (not just here — under load) about 1 run in 20: flaky on the WAIT, not
      // on the behaviour. 2500ms keeps this nowhere near "waited for the
      // throttle" (4h away) while giving the poll loop room to answer.
      assert.ok(Date.now() - t0 < 2500, 'Stop is answered within a couple of seconds, not when the throttle lifts');
    });
  });

  // The busy entrance. Meta usually accepts the send and refuses it later over
  // the status webhook, so this is how 131048 mostly arrives — with the loop
  // already on to the next contact. The requeue writes the same kind of rung the
  // send-time path writes, which is why the park needs no state of its own.
  testAsync('a 131048 that arrives over the webhook parks the loop at its next iteration', async () => {
    let sends = 0, requeued = null;
    await withLoop(async () => {
      if (++sends === 2) {
        // Meta refuses the FIRST send while the loop is sending the second.
        const failure = M.applyStatus({ id: 'wamid.t48w.1', status: 'failed',
                                        errors: [{ code: 131048, title: 'Spam rate limit hit' }] });
        requeued = failure && M.handleDeliveryFailure(failure);
      }
      return graphOk(`wamid.t48w.${sends}`);
    }, async h => {
      const { S } = h.M;
      const p = ['919000032111', '919000032112', '919000032113'];
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Sarah' })), 'throttle-webhook');
      h.start();
      await h.until(() => S.phase === 'paused' && /131048/.test(S.pauseReason || ''));

      assert.equal(requeued, 'retrying', 'the refused contact is back on its 131048 rung');
      assert.match(S.pauseReason || '', /131048/, 'the busy entrance parks the loop, not only the send-time one');
      assert.equal(sends, 2, 'the send already in flight completes; the one after it is never made');
      assert.equal(h.row(run, p[2]).attempted_at, null, 'the third contact is untouched');
    });
  });

  // Nothing about the park lives in memory. A restart mid-throttle re-derives it
  // from the rung the queue already carries, so the loop that auto-resumes parks
  // again instead of spending a probe the moment the process comes back.
  testAsync('the 131048 park survives a restart — derived from the queue, not remembered', async () => {
    let sends = 0;
    // Only sends are counted: the boot's quality re-read is not a probe.
    await withLoop(async u => (String(u).endsWith('/messages') ? graphOk(`wamid.t48r.${++sends}`)
                                                               : { ok: true, headers: new Map(), json: async () => ({}) }), async h => {
      const { S, flags } = h.M;
      const p = ['919000032121', '919000032122'];
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Rahul' })), 'throttle-restart');
      // What the send-time entrance wrote before the process died…
      M.recordRecipientRetry(run, p[0], 131048, Date.now() + 4 * 3600000);
      // …and the campaign.json the park itself saved.
      Object.assign(S, { currentRunId: run, phase: 'paused',
        pauseReason: 'Meta is limiting this number over spam signals [131048] — sending pauses until 14:00. Contacts already reached are unaffected.' });
      h.M.saveCampaignNow();
      Object.assign(S, { currentRunId: null, phase: 'idle', pauseReason: null });   // a fresh boot

      h.M.resumeIfInterrupted({ graceMs: 20 });
      await h.until(() => flags.running && /131048/.test(S.pauseReason || ''));
      assert.match(S.pauseReason || '', /131048/,
        'the loop that auto-resumed found the throttle on the queue by itself — a pause the loop gave itself resumes, and re-parks');
      assert.equal(sends, 0, 'and the next contact was not sent early: a restart must not cost a probe');
      assert.equal(h.row(run, p[1]).attempted_at, null);
    });
  });

  // ── A loop that crashes has to say so ───────────────────────────────────────
  // startLoop's catch used to clear `running` and nothing else: the phase went on
  // saying "running" with no loop behind it, campaignBlocker() answered every
  // Start and upload with "still sending", and the only trace was one line in a
  // 500-entry log. The queue is durable, so Resume can carry on from the same
  // contact — the screen only has to say so.
  testAsync('a loop that crashes parks with a sentence, and Resume carries on from the same contact', async () => {
    let sends = 0;
    await withLoop(async () => graphOk(`wamid.crash.${++sends}`), async h => {
      const { S, flags, db: d } = h.M;
      const phone = '919000033101';
      const run = h.stage([{ dialStr: phone, name: 'Sarah' }], 'crash-parks');
      // The loop's first query meets a missing table and throws — the same
      // escape a disk-full or an SQL error takes. The table is back before the
      // catch runs (a microtask later), so only the loop saw it gone.
      d.exec('ALTER TABLE run_recipients RENAME TO run_recipients_away');
      try { h.start(); } finally { d.exec('ALTER TABLE run_recipients_away RENAME TO run_recipients'); }
      await h.until(() => !flags.running);

      assert.equal(flags.running, false, 'the loop is gone');
      assert.equal(S.phase, 'paused', 'so the phase must stop claiming a campaign is sending');
      assert.match(S.pauseReason || '',
        /^The send loop stopped on an error — .+\. Press Resume to carry on from the same contact\.$/,
        'the operator is told what happened and which button fixes it');
      assert.equal(flags.pauseFlag, true, 'set, so /api/resume treats the pause as the operator\'s to lift');
      assert.match(h.M.campaignBlocker() || '', /paused part-way/, 'a Start or an upload is told the run is paused…');
      assert.doesNotMatch(h.M.campaignBlocker() || '', /still sending/, '…never that it is still sending, when nothing is');

      const resumed = await callRoute('post', '/resume');
      assert.equal(resumed.ok, true, 'Resume is allowed');
      await h.until(() => !flags.running && S.phase === 'done');
      assert.equal(h.row(run, phone).wamid, 'wamid.crash.1', 'and it carried on from the same contact — nobody skipped');
      assert.equal(sends, 1, 'and nobody messaged twice');
    });
  });

  // The crash park must not overrule what the operator already said. A Stop is
  // final — parking it as a resumable pause would bring back a campaign they
  // stopped, one Resume or reboot later — and their own Pause must stay theirs:
  // any other reason makes it auto-resume on the next boot. Both land in the
  // microtask before the crash handler runs, exactly as a click would.
  const crashWith = (h, operatorSays) => {
    h.M.db.exec('ALTER TABLE run_recipients RENAME TO run_recipients_away');
    try { h.start(); } finally { h.M.db.exec('ALTER TABLE run_recipients_away RENAME TO run_recipients'); }
    return callRoute('post', operatorSays);
  };

  testAsync('a loop that crashes after a Stop stays stopped', async () => {
    await withLoop(async () => graphOk('wamid.crashstop.1'), async h => {
      const { S, flags } = h.M;
      h.stage([{ dialStr: '919000033111', name: 'Rahul' }], 'crash-after-stop');
      await crashWith(h, '/stop');
      await h.until(() => !flags.running);
      assert.equal(S.phase, 'idle', 'a Stop is final — not a pause that Resume or a reboot would lift');
      assert.equal(flags.pauseFlag, false);
      assert.equal(S.pauseReason, null);
    });
  });

  testAsync('a loop that crashes during the operator\'s Pause keeps it theirs', async () => {
    let sends = 0;
    await withLoop(async () => graphOk(`wamid.crashpause.${++sends}`), async h => {
      const { S, flags } = h.M;
      const run = h.stage([{ dialStr: '919000033121', name: 'Sarah' }], 'crash-in-user-pause');
      await crashWith(h, '/pause');
      await h.until(() => !flags.running);
      assert.equal(S.pauseReason, h.M.USER_PAUSE,
        'any other reason turns their pause into one the next boot resumes on its own');
      assert.equal(S.phase, 'paused');
      assert.equal(flags.pauseFlag, true, 'still set, so Resume is theirs to press');
      assert.equal((await callRoute('post', '/resume')).ok, true);
      await h.until(() => h.row(run, '919000033121').wamid !== null);
      assert.equal(sends, 1, 'and Resume carries on from the same contact');
    });
  });

  // A fetch that provably never left (DNS here) is a moment, not three hours: it goes through
  // the in-loop backoff, and only lands on the ladder after RATE_LIMIT_RETRIES straight misses.
  testAsync('a thrown fetch is transient — in-loop backoff first, the ladder only after', async () => {
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, fetch: global.fetch,
                    header: S.config.headerAssetId };
    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p'; S.config.headerAssetId = null;
    global.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    try {
      const r = await M.sendTemplate({ name: 'X', dialStr: '919300000901' });
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, -1);
      assert.equal(r.transient, true, 'the loop retries the SAME contact in seconds, like a rate limit');
      assert.ok(r.retryAfter >= 1000, 'with a real pause, not a tight loop');
    } finally {
      global.fetch = saved.fetch; CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone;
      S.config.headerAssetId = saved.header;
    }
  });

  // A connection that never answers is the other half of "fetch threw". With no
  // signal, fetch waits on undici's own ~5-minute timers, and the loop is single
  // — so one wedged socket held every remaining send, and Stop, for minutes per
  // contact. The stub hangs forever unless it is handed a signal, and only the
  // signal's abort ends it; the race is here so a regression fails rather than
  // hanging the suite.
  const hungFetch = (u, o = {}) => new Promise((_, rej) =>
    o.signal?.addEventListener('abort', () => rej(o.signal.reason)));
  const orHang = (p, ms = 1000) => Promise.race([p, new Promise(r => setTimeout(() => r('still waiting'), ms))]);

  testAsync('a campaign send that never answers times out into the unknown path', async () => {
    const { TIMEOUTS } = require('./src/config');
    const saved = { fetch: global.fetch, sendMs: TIMEOUTS.sendMs, header: S.config.headerAssetId };
    TIMEOUTS.sendMs = 20; S.config.headerAssetId = null;
    global.fetch = hungFetch;
    try {
      const t0 = Date.now();
      const r = await orHang(M.sendTemplate({ name: 'X', dialStr: '919300000905' }));
      assert.notEqual(r, 'still waiting', 'the send must carry a timeout — without one a wedged socket holds the whole loop');
      assert.equal(r.errorCode, -2, 'an abort after the request went out is an outcome nobody knows…');
      assert.equal(r.unknown, true, '…so the loop parks it for Meta\'s delivery report instead of re-sending in seconds');
      assert.ok(Date.now() - t0 < 500, 'and it is the send timeout that ended it, not a five-minute one');
    } finally {
      global.fetch = saved.fetch; TIMEOUTS.sendMs = saved.sendMs; S.config.headerAssetId = saved.header;
    }
  });

  testAsync('every Graph helper call carries the timeout too', async () => {
    const { TIMEOUTS } = require('./src/config');
    const saved = { fetch: global.fetch, graphMs: TIMEOUTS.graphMs };
    TIMEOUTS.graphMs = 20;
    global.fetch = hungFetch;
    try {
      // /start awaits this with the loop not yet running; hung, Start never answered.
      const info = await orHang(M.fetchAccountInfo().catch(e => e));
      assert.notEqual(info, 'still waiting', 'fetchAccountInfo must give up rather than hang /start and /account-info');
      assert.match(String(info?.name || info), /TimeoutError|AbortError/, 'it gives up with the abort, which every caller already catches');
      const sent = await orHang(M.graphSend('POST', 'test-phone/messages', { x: 1 }).catch(e => e));
      assert.notEqual(sent, 'still waiting', 'graphSend carries the inbox replies — a hung one held the operator\'s request open');
    } finally {
      global.fetch = saved.fetch; TIMEOUTS.graphMs = saved.graphMs;
    }
  });

  // MM Lite: same payload, sibling endpoint, marketing templates only. A WABA
  // that has not signed the MM Lite ToS is routed back through the Cloud API by
  // Meta itself, which is why the flag is safe to expose.
  testAsync('mmLite routes MARKETING sends to /marketing_messages and nothing else', async () => {
    const saved = { token: CFGr.accessToken, phone: CFGr.phoneNumberId, fetch: global.fetch,
                    mm: S.config.mmLite, cat: S.config.templateCategory, header: S.config.headerAssetId };
    CFGr.accessToken = 't'; CFGr.phoneNumberId = 'p'; S.config.headerAssetId = null;
    const urls = [];
    global.fetch = async url => {
      urls.push(String(url));
      return { ok: true, headers: new Map(),
               json: async () => ({ messages: [{ id: 'wamid.mm' + urls.length }] }) };
    };
    try {
      S.config.mmLite = true; S.config.templateCategory = 'MARKETING';
      await M.sendTemplate({ name: 'X', dialStr: '919300000902' });
      assert.match(urls[0], /\/marketing_messages$/, 'MM Lite on + MARKETING template → the optimised endpoint');

      S.config.templateCategory = 'UTILITY';
      await M.sendTemplate({ name: 'X', dialStr: '919300000903' });
      assert.match(urls[1], /\/messages$/, '/marketing_messages rejects every other category, so they stay put');

      S.config.mmLite = false; S.config.templateCategory = 'MARKETING';
      await M.sendTemplate({ name: 'X', dialStr: '919300000904' });
      assert.match(urls[2], /\/messages$/, 'off means off');
    } finally {
      global.fetch = saved.fetch; CFGr.accessToken = saved.token; CFGr.phoneNumberId = saved.phone;
      S.config.mmLite = saved.mm; S.config.templateCategory = saved.cat; S.config.headerAssetId = saved.header;
    }
  });

  // ── The campaign routes, across their own awaits ────────────────────────────
  // Meta's answers for /start's two Graph calls: the template list, and the
  // phone number's account info.
  const templateList = (name, text = 'Hello') => ({ ok: true, json: async () => ({ data: [{
    name, status: 'APPROVED', category: 'MARKETING', language: 'en',
    components: [{ type: 'BODY', text }] }] }) });
  const accountInfo = () => ({ ok: true, json: async () => ({ quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K' }) });

  // /start checks the staged run, then awaits two Graph calls with no loop
  // running and the phase still idle — so a CSV uploaded in another tab passes
  // its own blocker in that window and stages a NEW run. /start then started
  // that one: a list nobody had pressed Start for, validated against nothing.
  testAsync('/start refuses when a CSV upload swaps the staged list during its awaits', async () => {
    let swapped = null;
    await withLoop(async url => {
      if (!String(url).includes('/message_templates')) return accountInfo();
      // The upload lands while /start is waiting on Meta.
      swapped = M.stageRun([{ dialStr: '919000033002', name: 'Rahul' }], 'uploaded-in-another-tab');
      return templateList('swap_check');
    }, async h => {
      const { S, flags } = h.M;
      CFGr.wabaId = 'test-waba';
      S.config.templateName = 'swap_check';
      const checked = h.stage([{ dialStr: '919000033001', name: 'Asha' }], 'the-list-that-was-checked');
      S.phase = 'idle';

      const r = await callRoute('post', '/start');
      assert.ok(swapped && swapped !== checked, 'the swap really happened, inside the await');
      assert.deepEqual(r, { ok: false, error: 'The staged list changed while starting — check it and press Start again.' },
        'a list uploaded in another tab must never be sent without its own Start');
      assert.equal(flags.running, false, 'no loop was started');
      assert.notEqual(S.phase, 'running', 'and nothing on screen claims one was');
      assert.equal(h.row(swapped, '919000033002').attempted_at, null, 'the uploaded list is untouched');
    });
  });

  // /start reads the rating fresh, and an answer without one must not lift a
  // held rung any more than the loop's own re-read may.
  testAsync('/start keeps a RED hold when Meta\'s answer has no rating', async () => {
    await withLoop(async url => {
      if (String(url).includes('/message_templates')) return templateList('quality_hold');
      if (String(url).endsWith('/messages')) return graphOk('wamid.qualityhold.1');
      return { ok: true, json: async () => ({ messaging_limit_tier: 'TIER_1K' }) };
    }, async h => {
      const { S } = h.M;
      CFGr.wabaId = 'test-waba';
      S.config.templateName = 'quality_hold';
      S.quality = 'RED';
      h.stage([{ dialStr: '919000033031', name: 'Marco' }], 'quality-hold-start');
      S.phase = 'idle';
      const r = await callRoute('post', '/start');
      assert.equal(r.ok, true, r.error);
      assert.equal(S.quality, 'RED', 'the rung stays held — "UNKNOWN" is no evidence the number recovered');
    });
  });

  // The same window lets a second Start through: another tab's Start passes the
  // same blocker, launches the loop, and the operator pauses it — then this one
  // resumed, wiped the log, cleared pauseFlag and painted 'running' over their
  // pause, and the first loop walked on. Refused with the blocker's sentence.
  testAsync('/start refuses when another Start launched the campaign during its awaits', async () => {
    let sends = 0, raced = false;
    await withLoop(async url => {
      if (String(url).endsWith('/messages')) return graphOk(`wamid.secondstart.${++sends}`);
      if (!String(url).includes('/message_templates')) return accountInfo();
      if (!raced) {                                   // the other tab: Start, then Pause
        raced = true;
        M.S.phase = 'running'; M.S.pauseReason = null; M.startLoop();
        callRoute('post', '/pause');
      }
      return templateList('second_start');
    }, async h => {
      const { S, flags } = h.M;
      CFGr.wabaId = 'test-waba';
      S.config.templateName = 'second_start';
      h.stage([{ dialStr: '919000033041', name: 'Asha' }, { dialStr: '919000033042', name: 'Rahul' }], 'second-start');
      S.phase = 'idle';

      const r = await callRoute('post', '/start');
      assert.ok(raced, 'the other Start really landed inside the await');
      assert.equal(r.ok, false, 'a campaign already under way must not be started over');
      assert.match(r.error || '', /paused part-way through/, 'with the sentence the blocker gives');
      assert.equal(flags.pauseFlag, true, 'the operator\'s pause stays in force');
      assert.equal(S.pauseReason, h.M.USER_PAUSE);
      assert.ok(S.logs.some(l => l.msg === 'Paused'), 'and the log is not wiped');
      await new Promise(res => setTimeout(res, 100));
      assert.equal(sends, 1, 'the paused loop does not walk on');
    });
  });

  // A template this app cannot fill — named {{first_name}} variables — is marked
  // in S.config.templateUnsupported by adoptTemplate (contract C6), and the two
  // send doors are where that has to bite: every contact would fail at Meta on a
  // slot nobody can fill. Set directly here, because adoptTemplate is not this
  // file's to fake; what matters is that both doors refuse with the sentence.
  testAsync('/start and /test-send refuse a template the app cannot fill, with its own sentence', async () => {
    let sends = 0;
    await withLoop(async url => {
      if (String(url).includes('/message_templates')) return templateList('named_vars', 'Hi {{first_name}}');
      if (String(url).endsWith('/messages')) { sends++; return graphOk(`wamid.named.${sends}`); }
      return accountInfo();
    }, async h => {
      const { S, flags } = h.M;
      CFGr.wabaId = 'test-waba';
      S.config.templateName = 'named_vars';
      S.config.templateUnsupported =
        'This template uses named variables ({{first_name}}), which this app cannot fill yet — pick one that uses {{1}}, {{2}}…';
      h.stage([{ dialStr: '919000033011', name: 'Marco' }], 'named-vars');
      S.phase = 'idle';

      const start = await callRoute('post', '/start');
      assert.deepEqual(start, { ok: false, error: S.config.templateUnsupported },
        'refused with the sentence that names the fix — not a campaign of identical failures');
      assert.equal(flags.running, false, 'and no loop was started');

      const tried = await callRoute('post', '/test-send', { numbers: ['+919000033012'] });
      assert.deepEqual(tried, { ok: false, error: S.config.templateUnsupported },
        'a test send goes through the same door, so it is refused the same way');
      assert.equal(sends, 0, 'nothing reached Meta\'s /messages');
    });
  });

  // A9: a test send proves nothing about sending steadily to a list, so a day of test
  // sends alone is not a warm-up day — neither live nor when the next boot reconciles.
  testAsync('a day of test sends alone is not a warm-up sending day, live or after a reboot', async () => {
    await withLoop(async url => {
      if (String(url).includes('/message_templates')) return templateList('warm_day');
      if (String(url).endsWith('/messages')) return graphOk('wamid.warmday.1');
      return accountInfo();
    }, async h => {
      const { S, W } = h.M;
      CFGr.wabaId = 'test-waba';
      S.config.templateName = 'warm_day';
      W.days = W.days.filter(d => d !== todayKey());      // nothing has gone out today
      const r = await callRoute('post', '/test-send', { numbers: ['+919000033021'] });
      assert.equal(r.ok, true, 'the stubbed send was accepted');
      assert.ok(!W.days.includes(todayKey()), 'testing the template on your own phone must not climb the ladder');
      const ids = ['wamid.a9.test', 'wamid.a9.real'];
      try {
        h.M.recordOutbound({ wamid: ids[0], waId: '919000033022', at: Date.UTC(2001, 0, 1, 6), test: true });
        h.M.recordOutbound({ wamid: ids[1], waId: '919000033022', at: Date.UTC(2001, 0, 2, 6) });
        const days = h.M.sendingDays();
        assert.ok(days.includes('2001-01-02') && !days.includes('2001-01-01'), 'and the boot-time reconcile does not count it either');
      } finally { h.M.db.prepare('DELETE FROM messages WHERE wamid IN (?, ?)').run(...ids); }
    });
  });
}

// ── The send queue's order, and the plan that makes it affordable ─────────────
test('a contact nobody has tried yet comes before a retry that is due', () => {
  const runId = startRun('queue-order');
  buildRun(runId, [
    { dialStr: '919000000501', name: 'Early' },   // seq 0 — will be put on the ladder
    { dialStr: '919000000502', name: 'Later' },   // seq 1 — never attempted
  ]);
  // Seq 0 failed and its deadline passed an hour ago. Under the old single
  // query — one WHERE, ORDER BY seq — this row won, because a retry keeps the
  // seq it was staged with. On a real run that meant a failure at seq 12 coming
  // due jumped ahead of six hundred people the campaign had never tried once,
  // spending the day's cap on second attempts while first attempts waited.
  recordRecipientRetry(runId, '919000000501', 131049, Date.now() - 3600000);

  assert.equal(nextPending(runId).phone, '919000000502',
    'reaching everyone once is what a campaign is for — the ladder is what happens afterwards');

  // With the untried one out of the way the due retry is next, and not before.
  db.prepare('UPDATE run_recipients SET wamid = ? WHERE run_id = ? AND phone = ?')
    .run('wamid.q502', runId, '919000000502');
  assert.equal(nextPending(runId).phone, '919000000501',
    'and the ladder still runs — it just runs second');
});

test('a retry whose deadline has not arrived is not pending', () => {
  const runId = startRun('queue-deadline');
  buildRun(runId, [{ dialStr: '919000000503', name: 'Parked' }]);
  recordRecipientRetry(runId, '919000000503', 131049, Date.now() + 3600000);
  assert.equal(nextPending(runId), null, 'a deadline in the future is the whole point of the column');
  // `now` is a parameter so this does not need an hour to pass.
  assert.equal(nextPending(runId, Date.now() + 3700000).phone, '919000000503',
    'and it becomes pending on its own, with nothing having to remember it');
});

// ── Quiet hours are a fact about the clock, not about the deadline ────────────
// scheduleRetry defers what it WRITES, which is right and already covered. This
// is the other half: the loop asks the same question of `now` before every send,
// because a deadline is a promise about when a contact becomes sendable and not
// about when the loop gets to them. A rung due at 21:30 that a backlog only
// reaches at 00:02 sends at 00:02 — production did exactly that, 113 marketing
// templates between midnight and 01:00 IST on a run whose every retry_after had
// been correctly deferred.
test('the send gate closes at night and reopens at 05:00, whatever the deadline said', () => {
  const IST = 5.5 * 3600000;
  const istAt = (h, m = 0) => Date.UTC(2026, 7, 16, h, m) - IST;   // 2026-08-16 h:m IST

  const at0002 = istAt(0, 2);
  assert.ok(deferPastQuietHours(at0002) > at0002,
    '00:02 is inside quiet hours, so a send attempted then must be held');
  assert.equal(new Date(deferPastQuietHours(at0002) + IST).getUTCHours(), 5,
    'and held until 05:00 IST, where the owner\'s sending window opens');

  const at1030 = istAt(10, 30);
  assert.equal(deferPastQuietHours(at1030), at1030,
    'daytime passes through untouched, or the gate would park a working campaign');
  const at2200 = istAt(22, 0);
  assert.equal(deferPastQuietHours(at2200), at2200, '22:00 is still evening, not night');
  const at2330 = istAt(23, 30);
  assert.ok(deferPastQuietHours(at2330) > at2330 + 5 * 3600000,
    '23:30 rolls to the NEXT morning — the pre-midnight half of the window is the one that rolls over');
});

// ── A crash inside a pause the loop gave itself ───────────────────────────────
// Every pause except the operator's re-derives its own condition on the next
// iteration, so resuming costs nothing. Not resuming was a trap: the run sat at
// 'paused' with no loop behind it, and 'paused' is in ACTIVE_PHASES, so
// campaignBlocker() then refused every Start and every CSV upload with "a
// campaign is paused part-way through" until someone found the Stop button.
test('a restart resumes the loop\'s own pause and respects the operator\'s', () => {
  const fs2 = require('node:fs');
  const FILES2 = require('./src/config').FILES;
  const had = fs2.existsSync(FILES2.campaign);
  const prev = had ? fs2.readFileSync(FILES2.campaign) : null;
  const saved = { run: S.currentRunId, phase: S.phase, reason: S.pauseReason };
  try {
    const runId = startRun('crash-in-pause');
    buildRun(runId, [{ dialStr: '919000000504', name: 'Owed a message' }]);
    assert.equal(progressForRun(runId).pending, 1, 'the queue has someone left, or this proves nothing');

    S.currentRunId = runId;
    S.phase = 'paused';
    S.pauseReason = 'Daily cap reached (1000/day). Resumes in 6h 12m.';
    saveCampaignNow();
    S.phase = 'idle'; S.pauseReason = null;      // as a fresh boot starts

    resumeIfInterrupted();
    assert.match(S.pauseReason || '', /Server restarted/,
      'a cap or quiet-hours pause must pick itself back up — nothing else ever will');

    S.phase = 'paused'; S.pauseReason = USER_PAUSE; saveCampaignNow();
    S.phase = 'idle'; S.pauseReason = null;
    resumeIfInterrupted();
    assert.equal(S.pauseReason, USER_PAUSE,
      'but a campaign the operator paused stays paused — restarting it is not the server\'s call');

    // The breaker's pause is about the account or this server: a restart resuming it spends five more contacts on the same fault.
    const flagsB = require('./server').flags;
    const breaker = 'Campaign paused — 5 contacts in a row failed the same way [131000] (Something went wrong). That points at the account or this server, not at them: check it, then press Resume.';
    S.phase = 'paused'; S.pauseReason = breaker; saveCampaignNow();
    S.phase = 'idle'; S.pauseReason = null; flagsB.pauseFlag = false;
    resumeIfInterrupted();
    assert.equal(S.pauseReason, breaker, 'the breaker\'s pause survives a restart untouched');
    assert.equal(flagsB.pauseFlag, true, 'with the flag set, so Resume still lifts it');
    flagsB.pauseFlag = false;

    // A campaign.json from before pauseReason was persisted cannot say who
    // paused it, and the first boot after an upgrade must not guess "the loop"
    // and restart a campaign someone stopped on purpose.
    const fileNow = JSON.parse(fs2.readFileSync(FILES2.campaign, 'utf8'));
    delete fileNow.pauseReason;
    fs2.writeFileSync(FILES2.campaign, JSON.stringify(fileNow));
    S.phase = 'idle'; S.pauseReason = null;
    resumeIfInterrupted();
    assert.equal(S.pauseReason, null,
      'an upgrade with no pauseReason recorded fails closed — it stays paused rather than resuming');
  } finally {
    S.currentRunId = saved.run; S.phase = saved.phase; S.pauseReason = saved.reason;
    if (had) fs2.writeFileSync(FILES2.campaign, prev);
    else fs2.rmSync(FILES2.campaign, { force: true });
  }
});

// The grace period is announced on screen — "resuming N contacts in 10s" — and
// an operator who answers it with Stop, Pause or Reset meant it. The timer used
// to resume regardless: it set the phase to running, startLoop() cleared both
// flags, and the campaign the operator had just ended sent anyway. The grace is
// injected so the suite never waits the real ten seconds.
testAsync('Stop, Pause or Reset inside the restart grace window is honoured; left alone, it resumes', async () => {
  let sends = 0;
  // Only sends are counted: the boot now asks Meta for the quality rating first, and that read is not a message.
  await withLoop(async u => (String(u).endsWith('/messages') ? graphOk(`wamid.grace.${++sends}`)
                                                             : { ok: true, headers: new Map(), json: async () => ({}) }), async h => {
    const { S, flags } = h.M;
    // A fresh run per action: Stop and Reset now close the queue they end
    // (Stop is final), so the next boot over the same run would find nobody
    // owed a message and — correctly — announce nothing.
    let n = 0, phone, run;
    // What a boot finds: campaign.json saying a run was sending, and a queue
    // with someone still owed a message.
    const boot = () => {
      phone = `91900003200${++n}`;
      run = h.stage([{ dialStr: phone, name: 'Asha' }], `restart-grace-${n}`);
      Object.assign(S, { currentRunId: run, phase: 'running', pauseReason: null });
      h.M.saveCampaignNow();
      Object.assign(S, { currentRunId: null, phase: 'idle', pauseReason: null });
      flags.stopFlag = false; flags.pauseFlag = false;
      h.M.resumeIfInterrupted({ graceMs: 20 });
      assert.match(S.pauseReason || '', /Server restarted — resuming 1 remaining contacts in 0.02s/,
        'the window is announced first, with the grace actually in force');
    };

    for (const [action, phase] of [['/stop', 'idle'], ['/pause', 'paused'], ['/reset', 'idle']]) {
      boot();
      await callRoute('post', action);                    // the operator answers the banner
      await new Promise(r => setTimeout(r, 80));          // well past the 20 ms grace
      assert.equal(flags.running, false,
        `${action} inside the announced window must not be erased by the timer — nothing may resurrect a campaign the operator ended`);
      assert.equal(sends, 0, `and after ${action} nobody is messaged`);
      assert.equal(S.phase, phase, `the phase ${action} left behind is still the operator's`);
    }

    boot();
    await h.until(() => h.row(run, phone).wamid);
    assert.equal(h.row(run, phone).wamid, 'wamid.grace.1',
      'left alone, the grace period ends in a resume — the half that must keep working');
  });
});

// ── People an older campaign still owes a message to ─────────────────────────
test('contacts left on a superseded run are counted, and the current run is not', () => {
  const saved = S.currentRunId;
  try {
    const oldRun = startRun('superseded');
    buildRun(oldRun, [
      { dialStr: '919000000601', name: 'Parked' },
      { dialStr: '919000000602', name: 'Never tried' },
      { dialStr: '919000000603', name: 'Reached' },
    ]);
    recordRecipientRetry(oldRun, '919000000601', 131049, Date.now() + 3600000);
    recordRecipientSent(oldRun, '919000000603', 'wamid.stranded.603');

    // A new upload opens a new run and makes it current — which is exactly the
    // moment the old run's unresolved rows stop being anybody's job.
    const newRun = startRun('the-one-that-is-live');
    buildRun(newRun, [{ dialStr: '919000000604', name: 'In the live run' }]);
    S.currentRunId = newRun;

    // Scoped to the runs this test made: earlier tests in the suite leave
    // unresolved rows of their own, and asserting on the global total would make
    // this test fail whenever an unrelated one is added.
    const s = strandedWork(newRun);
    const row = s.runs.find(r => r.id === oldRun);
    assert.equal(row.contacts, 2,
      'one parked on the ladder and one never attempted — a person owed a message is owed it either way');
    assert.equal(row.retrying, 1, 'and the mid-retry half is named, because it is the one that looks finished');
    assert.equal(row.label, 'superseded', 'named by the campaign it belonged to, not by a bare id');
    assert.ok(!s.runs.some(r => r.id === newRun),
      'the CURRENT run is excluded — a loop is walking it, so its pending rows are progress, not a leak');
    assert.ok(s.contacts >= row.contacts,
      'the headline counts every stranded run, not only the ones the banner has room to list');

    // After a Reset there is no current run at all, and `<> NULL` is NULL —
    // which a WHERE treats as not-true, so an unguarded query would drop every
    // stranded row from this answer at precisely the moment the operator has no
    // campaign open and is most likely to be looking for them.
    S.currentRunId = null;
    const afterReset = strandedWork(null);
    assert.equal(afterReset.runs.find(r => r.id === newRun)?.contacts, 1,
      'with no campaign open, even the last run\'s own unresolved rows are stranded');
    assert.ok(afterReset.contacts > s.contacts,
      'so the total can only grow when the current run stops being current');
  } finally { S.currentRunId = saved; }
});

// Staging twice before Start — click "Reuse the server list", then upload a
// corrected CSV instead — used to leave the first staging behind as a run
// nothing points at, and the banner above reported its contacts as "never
// reached" about people who were never in a campaign at all.
test('re-staging before Start discards the superseded staging instead of stranding it', () => {
  const { stageRun } = require('./server');
  const saved = { run: S.currentRunId, phase: S.phase };
  try {
    S.phase = 'idle';
    const first = stageRun([{ dialStr: '919000000611', name: 'Staged once' }], 'staged-then-replaced');
    const second = stageRun([
      { dialStr: '919000000612', name: 'Reached' },
      { dialStr: '919000000616', name: 'Never reached' },
    ], 'the-real-one');
    assert.ok(second > first, 'the run id is NOT recycled — deleting the row would hand its id to the next run, and a stale bookmark would silently render a different campaign');
    assert.ok(!strandedWork(second).runs.some(r => r.id === first),
      'a run that was only ever staged leaves nothing behind when it is replaced');
    assert.ok(!require('./server').listRuns().some(r => r.id === first),
      'and History does not list it — staged-and-never-started is noise, not history');

    // But a run the loop TOUCHED is history and must survive re-staging.
    recordRecipientSent(second, '919000000612', 'wamid.restaged.612');
    const third = stageRun([{ dialStr: '919000000613', name: 'Third' }], 'third');
    assert.ok(require('./server').listRuns().some(r => r.id === second),
      'a walked run is kept — its rows are the record of what was sent');
    assert.ok(strandedWork(third).runs.some(r => r.id === second),
      'and its unresolved contacts are reported as stranded, because they are');
  } finally { S.currentRunId = saved.run; S.phase = saved.phase; }
});

// ── Raw envelopes have a lifetime; the replay queue does not ─────────────────
test('the sweep removes old processed envelopes and never the unprocessed ones', () => {
  const old = Date.now() - (WEBHOOK_RETENTION_DAYS + 1) * 86400000;
  const keptId    = recordEnvelope('{"recent":true}');
  const sweptId   = recordEnvelope('{"old":true}');
  const replayId  = recordEnvelope('{"old":true,"unparseable":true}');
  markEnvelopeProcessed(keptId);
  markEnvelopeProcessed(sweptId);
  // Age both old rows past the cutoff. The third stays unprocessed on purpose.
  db.prepare('UPDATE webhook_events SET received_at = ? WHERE id IN (?, ?)').run(old, sweptId, replayId);

  const before = unprocessedWebhookCount();
  sweepWebhookEvents();
  const seen = id => db.prepare('SELECT count(*) AS n FROM webhook_events WHERE id = ?').get(id).n;

  assert.equal(seen(sweptId), 0, 'a processed envelope past the window is an audit trail nobody reads');
  assert.equal(seen(keptId), 1, 'and one inside the window stays');
  assert.equal(seen(replayId), 1,
    'but an UNPROCESSED envelope is the only copy of something the parser could not read — '
    + 'Meta\'s API is push-only, so sweeping one deletes it for good');
  assert.equal(unprocessedWebhookCount(), before, 'the replay queue is untouched, whatever its age');
});

// ── A repeated number is merged, and the operator is told ────────────────────
test('a CSV that lists the same number twice reports the merge rather than hiding it', () => {
  const csv = Buffer.from(
    'Name,Phone\n'
    + 'Asha,+919000000701\n'
    + 'Rahul,+919000000702\n'
    + 'Asha again,919000000701\n'      // same number, different formatting
    + 'Marco,not a phone number\n');
  const { contacts, skipped, duplicates } = parseCSV(csv);

  assert.equal(contacts.length, 2, 'the merge itself is right — messaging one person twice is the worst outcome here');
  assert.equal(duplicates.length, 1, 'but it is reported, or a 25-row loss looks the same as a clean file');
  assert.equal(duplicates[0].row, 4, 'named by the row an operator can go and look at');
  assert.equal(duplicates[0].firstRow, 2, 'and by the row it collided with, which is the one they have to compare it to');
  assert.equal(skipped.length, 1, 'a row with no usable number is still a different problem, counted separately');
});

// ── Deployment files ────────────────────────────────────────────────────────
console.log('\ndeployment files');
test('.dockerignore keeps secrets and customer data out of image layers', () => {
  const lines = fsx.readFileSync(pathx.join(__dirname, '.dockerignore'), 'utf8')
    .split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  // "**/" because a bare pattern only matches the build root: a nested .env or worktree was copied in (C13).
  for (const must of ['**/.env*', '**/*.db', '**/*.db-wal', '**/.git', '**/*.csv', '**/campaign.json', '**/warmup.json', '**/Thumbs.db'])
    assert.ok(lines.includes(must), `${must} must stay out of the image at any depth — COPY . . ignores .gitignore`);
  for (const must of ['media/', 'uploads/', 'docs/', '.worktrees/'])
    assert.ok(lines.includes(must), `${must} must stay out of the image — COPY . . ignores .gitignore`);
});
test('the image runs as a non-root user and binds all interfaces inside the container', () => {
  const df = fsx.readFileSync(pathx.join(__dirname, 'Dockerfile'), 'utf8');
  assert.match(df, /^USER node$/m, 'a process that holds a money-spending token should not be root');
  assert.match(df, /BIND_HOST=0\.0\.0\.0/, 'loopback inside a container is unreachable through a published port');
  assert.match(df, /process\.env\.PORT/, 'the healthcheck must follow PORT, not assume 3000');
});
test('docker-compose.yml publishes the port on loopback only, with state on a named volume', () => {
  const dc = fsx.readFileSync(pathx.join(__dirname, 'docker-compose.yml'), 'utf8');
  assert.match(dc, /build:\s*\.\s*$/m, 'must build from this repo\'s own Dockerfile, not run an image nobody can audit');
  assert.match(dc, /env_file:\s*\.env/, 'credentials come from the operator\'s own .env, never baked into the image');
  assert.match(dc, /"127\.0\.0\.1:3000:3000"/, 'binding 0.0.0.0 on the host exposes the app to the internet with no tunnel or proxy in front of it');
  assert.match(dc, /restart:\s*unless-stopped/, 'a crash on a box nobody is watching must not need a manual restart');
  assert.match(dc, /wa-data:\/data/, 'state must live on the named volume, or a rebuild silently deletes the database');
});
test('the repo carries an MIT license, so a self-hoster has a right to run it', () => {
  assert.match(fsx.readFileSync(pathx.join(__dirname, 'LICENSE'), 'utf8'), /MIT License/,
    'without a license the repo is all-rights-reserved and self-hosters have no right to run it');
  assert.equal(require('./package.json').license, 'MIT',
    'package.json is the machine-readable half — tools that read it should see the same answer as a human reading LICENSE');
  assert.match(fsx.readFileSync(pathx.join(__dirname, 'README.md'), 'utf8'), /## License\s*\n+MIT/,
    'the README is where a human actually looks, not just the LICENSE file');
});
test('CI runs the real suite on both supported Node lines, and a high advisory in a production dependency fails the build', () => {
  const wf = fsx.readFileSync(pathx.join(__dirname, '.github', 'workflows', 'test.yml'), 'utf8');
  assert.match(wf, /^on:\s*\[push, *pull_request\]/m, 'a fork PR that never runs the suite is how a regression reaches main unseen');
  assert.match(wf, /actions\/checkout@v\d+\s/, 'pin the action major version, or the next major changes behaviour under everyone at once');
  assert.match(wf, /actions\/setup-node@v\d+\s/, 'pin the action major version, or the next major changes behaviour under everyone at once');
  assert.match(wf, /node:\s*\['22',\s*'24'\]/, 'node:sqlite needs 22.5+, and 24 is the line production moves to next');
  assert.match(wf, /run:\s*npm ci/, 'ci must install from the lockfile exactly, not npm install\'s "close enough"');
  assert.match(wf, /run:\s*npm test/, 'the whole point of the workflow');
  const auditLine = wf.split('\n').findIndex(l => /npm audit --omit=dev --audit-level=high/.test(l));
  assert.ok(auditLine >= 0, 'production dependencies are audited at high severity');
  assert.doesNotMatch(wf.split('\n').slice(auditLine, auditLine + 2).join('\n'), /continue-on-error/,
    'owner decision 2026-12: a high advisory in a dependency served on the public URL blocks the build (C6)');
});
test('.gitignore keeps local assistant settings out of the public repo', () => {
  const lines = fsx.readFileSync(pathx.join(__dirname, '.gitignore'), 'utf8').split('\n').map(s => s.trim());
  assert.ok(lines.includes('.claude/'), 'a contributor\'s local Claude Code settings are not this project\'s to publish');
  // A root-level rule is cheap protection even though a nested .gitignore under
  // .superpowers/sdd/ already covers most of it: this repo's planning workspace
  // has quoted the real hosting username in its working files before.
  assert.ok(lines.includes('.superpowers/'), 'the planning workspace can quote real infrastructure details and must never reach a public commit');
});
test('README documents only a deployment the session cookie can actually authenticate on', () => {
  const md = fsx.readFileSync(pathx.join(__dirname, 'README.md'), 'utf8');
  assert.doesNotMatch(md, /Cloudflare Pages \(frontend\) \+ Render \(backend\)/,
    'a split frontend/backend deploy cannot log in — the session cookie is sameSite: strict and never rides cross-site');
  assert.doesNotMatch(md, /setup screen asking for your .*backend URL/,
    'that screen does not exist in the code; the README must not promise a feature that was never built');
  assert.match(md, /\bBIND_HOST\b/, 'the bind-host env var must be documented now that Docker and Render both set it differently than the 127.0.0.1 default');
  assert.match(md, /\bWA_DATA_DIR\b/, 'the data directory env var must be documented for anyone running this outside the repo root, e.g. the Docker volume');
  assert.match(md, /docker compose up/, 'the Docker deployment path needs its own instructions now that the Dockerfile and compose file exist');
});
test('the DigitalOcean droplet option publishes on loopback only, same as the Docker option above it', () => {
  const md = fsx.readFileSync(pathx.join(__dirname, 'README.md'), 'utf8');
  const start = md.indexOf('### Option C: DigitalOcean Droplet');
  const section = md.slice(start, md.indexOf('### Option D', start));
  assert.doesNotMatch(section, /-p 3002:3000/,
    'publishing on every interface with no proxy or tunnel in front is exactly what the loopback default (Docker, BIND_HOST) exists to close');
  assert.doesNotMatch(section, /ufw allow 3002/,
    'a firewall rule for a port bound to loopback only exposes it to nothing and just contradicts the line above it');
  assert.match(section, /-p 127\.0\.0\.1:3002:3000/, 'bound to loopback, same as docker-compose.yml');
  assert.match(section, /reverse proxy|Cloudflare Tunnel/i,
    'a loopback-only port needs something in front of it for a public URL, or the droplet is unreachable and the option is useless');
});
test('the tracked backup scripts and the README that documents them carry no hosting username', () => {
  const read = f => fsx.readFileSync(pathx.join(__dirname, f), 'utf8');
  // README.md's own backup table once spelled out a real deploy's /home/<user>
  // path as the "default" for WA_APP_DIR / WA_BACKUP_DIR — this repo is public,
  // and the scripts themselves were already scrubbed to @APP_USER@ for exactly
  // this reason; the docs describing them must match.
  assert.doesNotMatch(read('scripts/backup.sh') + read('scripts/wa-backup.service') + read('README.md'), /\/home\/[a-z]/,
    'a real hosting username in a public repo is exactly what docs/ is gitignored for');
});

test('backup.sh takes along what customers sent where that is kept for good: each file once, for as long as a backup has it', () => {
  const root = fsx.mkdtempSync(pathx.join(require('os').tmpdir(), 'wa-backup-'));
  const appDir = pathx.join(root, 'app'), dest = pathx.join(root, 'backups'), kept = pathx.join(dest, 'media');
  const backup = (days, more) => require('child_process').spawnSync('sh', [pathx.join(__dirname, 'scripts', 'backup.sh')], { encoding: 'utf8', env: { ...process.env,
    PATH: `${pathx.dirname(process.execPath)}:${process.env.PATH}`, WA_APP_DIR: appDir, WA_BACKUP_DIR: dest, WA_BACKUP_DAYS: '7', WA_MEDIA_RETENTION_DAYS: days, ...more } });
  const dated = () => fsx.readdirSync(dest).filter(n => /^20\d\d-/.test(n)).sort();
  const old = f => fsx.utimesSync(f, Date.now() / 1000 - 30 * 86400, Date.now() / 1000 - 30 * 86400);
  // One night after another: last night's backup gets a name of its own, as a second run in the same second would find its backup made.
  let night = 0;
  const run = (days, more) => {
    if (night++) fsx.renameSync(pathx.join(dest, dated().at(-1)), pathx.join(dest, `2020-01-0${night}T000000Z`));
    const r = backup(days, more);
    if (!more) assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const [aa, bb, cc, dd, ee, seen] = ['a.jpg', 'b', 'c.pdf', 'd.pdf', 'e.pdf', 'f.jpg'].map(n => n[0].repeat(64) + n.slice(1));   // named for their bytes
  const has = () => fsx.readdirSync(kept).sort();
  try {
    fsx.mkdirSync(pathx.join(appDir, 'media'), { recursive: true });
    const live = openDb(pathx.join(appDir, 'wa.db'));
    const file = (id, name, provisional = 0) => {
      if (!name.includes('/')) fsx.writeFileSync(pathx.join(appDir, 'media', name), name);
      live.prepare('INSERT INTO media (media_id, wamid, path, downloaded_at, provisional) VALUES (?, ?, ?, 1, ?)').run(id, id, name, provisional);
    };
    const deleted = (...ids) => { for (const id of ids) live.prepare('UPDATE media SET path = NULL WHERE media_id = ?').run(id); };
    file('m1', aa); file('m2', aa); file('m3', bb); file('m4', seen, 1); file('m5', '../../outside.db');
    fsx.writeFileSync(pathx.join(root, 'outside.db'), 'not a customer\'s file');

    run('');
    assert.ok(!fsx.existsSync(kept), 'with a window they are left out: a restore would bring them back after their end');

    run('forever');
    assert.deepEqual(has(), [aa, bb], 'no file twice, none that was only previewed, none from outside the folder');
    assert.equal(fsx.readFileSync(pathx.join(kept, bb), 'utf8'), bb);
    assert.deepEqual([kept, pathx.join(kept, bb)].map(f => fsx.statSync(f).mode & 0o777), [0o700, 0o600], 'a customer\'s papers stay private here too');
    assert.ok(!dated().some(d => fsx.existsSync(pathx.join(dest, d, 'media'))), 'beside the dated backups, not once more in each of them');

    // The next night: one was deleted in the app, one is new, one that should be there is not, and what is in the folder is a month old.
    deleted('m3'); fsx.rmSync(pathx.join(appDir, 'media', bb));
    file('m6', cc); file('m7', dd); fsx.rmSync(pathx.join(appDir, 'media', dd));
    fsx.writeFileSync(pathx.join(kept, aa), 'the copy of the first night');
    fsx.writeFileSync(pathx.join(kept, 'notes.txt'), 'somebody\'s own');
    for (const f of [...has().map(f => pathx.join(kept, f)), kept]) old(f);
    let r = run('forever');
    assert.deepEqual(has(), [aa, bb, cc, 'notes.txt'], 'last night\'s backup has the one that was deleted: a mistake can be put right');
    assert.equal(fsx.readFileSync(pathx.join(kept, aa), 'utf8'), 'the copy of the first night', 'its bytes never change, so it is copied once');
    assert.match(r.stdout, /1 new.*1 missing/, 'a file that should be there and is not is said');

    // Once no backup is left that knew it, its copy goes too, and nothing goes that is not ours.
    for (const d of dated()) old(pathx.join(dest, d));
    run('forever');
    assert.deepEqual(has(), [aa, cc, 'notes.txt'], 'deleted in the app means deleted here as well, a week later');

    // No room: the copies may not be what fills the app's disk, nor cost the database its backup.
    file('m8', ee);
    r = run('forever', { WA_MEDIA_MIN_FREE_BYTES: '1e18' });
    assert.notEqual(r.status, 0, 'the timer shows it as failed');
    assert.match(r.stderr, /not enough disk space/i);
    assert.ok(!has().includes(ee));
    assert.equal(dated().filter(d => !d.startsWith('2020')).length, 1, 'with this night\'s database in place');

    // Back to a window: nothing new is copied, and what the app's own sweep takes leaves here behind it.
    deleted('m1', 'm2', 'm6', 'm7');
    for (const d of dated()) old(pathx.join(dest, d));
    run('90');
    assert.deepEqual(has(), ['notes.txt']);
    live.close();
  } finally { fsx.rmSync(root, { recursive: true, force: true }); }
});

// ── Send-pipeline hardening (2026-12) ─────────────────────────────────────────
console.log('\nsend pipeline — params, ambiguous sends, account faults, test sends');
{
  const M = require('./server');
  const fss = require('node:fs');
  const { CFG: cfgS, FILES: filesS, TIMEOUTS: timeoutsS } = require('./src/config');

  // A16: campaign.json is the only record of which run is current and who paused it.
  test('writeJSON fsyncs the file before the rename and the directory after it', () => {
    const { writeJSON } = require('./src/lib/store');
    const real = { fsync: fss.fsyncSync, rename: fss.renameSync };
    const order = [];
    fss.fsyncSync = fd => { order.push('fsync'); return real.fsync(fd); };
    fss.renameSync = (a, b) => { order.push('rename'); return real.rename(a, b); };
    const file = require('path').join(process.env.WA_DATA_DIR, 'durable-test.json');
    try {
      writeJSON(file, { a: 1 });
      assert.deepEqual(order, ['fsync', 'rename', 'fsync'],
        'without the first fsync a power cut can leave an empty file renamed over the good one; without the second the rename itself can be lost');
      assert.deepEqual(JSON.parse(fss.readFileSync(file, 'utf8')), { a: 1 });
    } finally { Object.assign(fss, { fsyncSync: real.fsync, renameSync: real.rename }); fss.rmSync(file, { force: true }); }
  });

  // ── A1: the {{n}} values a live campaign sends ────────────────────────────────
  const settingsRoute = (path, body) => callRoute('post', path, body, './src/routes/settings');
  const withPhase = async (phase, reason, pauseFlag, fn) => {
    const saved = { phase: M.S.phase, reason: M.S.pauseReason, pf: M.flags.pauseFlag,
                    count: M.S.config.paramCount, values: M.S.config.paramValues, logs: M.S.logs.length };
    Object.assign(M.S, { phase, pauseReason: reason }); M.flags.pauseFlag = pauseFlag;
    try { await fn(); } finally {
      Object.assign(M.S, { phase: saved.phase, pauseReason: saved.reason }); M.flags.pauseFlag = saved.pf;
      M.S.config.paramCount = saved.count; M.S.config.paramValues = saved.values;
    }
  };

  testAsync('/api/params is refused while a campaign sends, and during any pause the operator did not ask for', async () => {
    for (const [phase, reason, pf, why] of [
      ['running', null, false, 'mid-send: a reload of the dashboard used to rewrite the price for everyone left'],
      ['waiting', 'In progress — retrying 3 contacts', false, 'waiting on the ladder is still the same campaign'],
      ['paused', 'Night pause — campaigns send only between 5:00 am and 11:00 pm IST.', false, 'a loop-owned pause resumes by itself'],
      ['paused', 'Campaign paused — Access token expired [190]', true, 'a halt resumes with Resume, not with an edit'],
    ]) {
      await withPhase(phase, reason, pf, async () => {
        M.S.config.paramCount = 1; M.S.config.paramValues = [{ source: 'fixed', value: '₹499' }];
        const r = await settingsRoute('/params', { paramValues: [{ source: 'fixed', value: '' }] });
        assert.equal(r.ok, false, why);
        assert.match(r.error, /Pause it/, 'the refusal names the way to edit: the operator\'s own Pause');
        assert.deepEqual(M.S.config.paramValues, [{ source: 'fixed', value: '₹499' }], `nothing written — ${why}`);
      });
    }
  });

  testAsync('an operator\'s Pause unlocks the values, logs before → after, and re-snapshots the run', async () => {
    const run = M.startRun('param-pause');
    const savedRun = M.S.currentRunId;
    M.S.currentRunId = run;
    try {
      await withPhase('paused', M.USER_PAUSE, true, async () => {
        M.S.config.paramCount = 2;
        M.S.config.paramValues = [{ source: 'name', value: '' }, { source: 'fixed', value: '₹499' }];
        M.snapshotRunParams(run);
        const r = await settingsRoute('/params', { paramValues: [{ source: 'name' }, { source: 'fixed', value: '₹449' }] });
        assert.equal(r.ok, true, r.error);
        assert.ok(M.S.logs.some(l => /₹499/.test(l.msg) && /₹449/.test(l.msg)),
          'a change to what a live campaign says is logged with both values, so the report can explain the switch');
        assert.equal(M.runParams(run).body[1].value, '₹449', 'the run sends the new value from the next contact on');
      });
    } finally { M.S.currentRunId = savedRun; }
  });

  testAsync('Resume refuses a value blanked during the pause, as Start does — it would go out as "there"', async () => {
    const run = M.startRun('resume-blank');
    const savedRun = M.S.currentRunId;
    M.S.currentRunId = run;
    try {
      await withPhase('paused', M.USER_PAUSE, true, async () => {
        M.S.config.paramCount = 1;
        M.S.config.paramValues = [{ source: 'fixed', value: '' }];
        const r = await callRoute('post', '/resume');
        assert.equal(r.ok, false, 'a blank price must not reach everyone left on the list');
        assert.match(r.error, /\{\{1\}\}.*before resuming/);
        assert.equal(M.S.phase, 'paused', 'still paused: nothing was started');
        assert.equal(M.flags.pauseFlag, true);
      });
    } finally { M.S.currentRunId = savedRun; }
  });

  testAsync('the loop sends the run\'s snapshot, not whatever S.config says by then', async () => {
    const bodies = [];
    await withLoop(async (u, o) => { bodies.push(JSON.parse(o.body)); return graphOk(`wamid.snap.${bodies.length}`); }, async h => {
      h.M.S.config.paramCount = 1;
      h.M.S.config.paramValues = [{ source: 'fixed', value: '₹499' }];
      const run = h.stage([{ dialStr: '919000044101', name: 'Asha' }], 'snapshot');
      h.M.S.currentRunId = run;
      h.M.snapshotRunParams(run);
      h.M.S.config.paramValues = [{ source: 'fixed', value: '' }];   // e.g. a reload's default, or a re-adopt
      h.start();
      await h.until(() => bodies.length === 1);
      assert.equal(bodies[0].template.components[0].parameters[0].text, '₹499',
        'nothing outside a deliberate operator-paused edit may change what a live campaign says');
    });
  });

  // The browser half: app.jsx keeps its slot logic inside <param-slots> fences so it runs here as plain JS.
  test('the dashboard shows the server\'s values on load and saves only after a real edit', () => {
    const src = fss.readFileSync(require('path').join(__dirname, 'public', 'app.jsx'), 'utf8');
    const block = /\/\/ <param-slots>\n([\s\S]*?)\/\/ <\/param-slots>/.exec(src);
    assert.ok(block, 'app.jsx must keep its slot logic inside the <param-slots> fence this test reads');
    const f = new Function(`${block[1]}; return { slotsToShow, shouldAutosave, OPERATOR_PAUSE, paramsEditable };`)();
    const server = [{ source: 'name', value: '' }, { source: 'fixed', value: '₹499' }];
    const blank  = [{ source: 'name', value: '' }, { source: 'fixed', value: '' }];
    assert.deepEqual(f.slotsToShow({ count: 2, server, local: blank, dirty: false }), server,
      'a fresh page shows what the campaign is sending — the defaults it used to show were then saved over it');
    assert.equal(f.shouldAutosave({ dirty: false, count: 2, authed: true }), false,
      'opening the dashboard must never write: the 400 ms autosave sent the blank defaults to a live campaign');
    const edited = [{ source: 'name', value: '' }, { source: 'fixed', value: '₹449' }];
    assert.deepEqual(f.slotsToShow({ count: 2, server, local: edited, dirty: true }), edited, 'an edit is kept on screen');
    assert.equal(f.shouldAutosave({ dirty: true, count: 2, authed: true }), true);
    assert.deepEqual(f.slotsToShow({ count: 3, server, local: [], dirty: false })[2], { source: 'fixed', value: '' },
      'a slot the server has not sized yet gets the default');
    assert.equal(f.OPERATOR_PAUSE, M.USER_PAUSE, 'the browser recognises the operator\'s pause by the exact string the server writes');
    assert.equal(f.paramsEditable({ phase: 'running' }), false);
    assert.equal(f.paramsEditable({ phase: 'paused', pauseReason: M.USER_PAUSE }), true);
    assert.equal(f.paramsEditable({ phase: 'idle' }), true);
  });

  // ── A2: a send whose outcome nobody knows is parked, never re-sent at once ────
  const statusEnvelope = status => ({ object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { statuses: [status] } }] }] });
  const ingestS = require('./src/services/ingest');
  // Hangs until its own timeout fires: Meta may have accepted it, the answer never came back.
  const acceptedThenSilent = (u, o = {}) => new Promise((_, rej) =>
    o.signal?.addEventListener('abort', () => rej(o.signal.reason)));
  const netErr = code => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

  test('only an error that proves the request never left counts as never sent', () => {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED']) {
      assert.equal(M.requestNeverSent(netErr(code)), true, `${code} fails before a byte of the request reaches Meta`);
    }
    const agg = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('x'), { code: 'ECONNREFUSED' })]), {}) });
    assert.equal(M.requestNeverSent(agg), true, 'happy-eyeballs wraps the refusals in an AggregateError');
    assert.equal(M.requestNeverSent(netErr('ECONNRESET')), false, 'a reset can land after Meta read the request');
    assert.equal(M.requestNeverSent(new DOMException('timed out', 'TimeoutError')), false, 'a timeout says nothing about whether Meta sent it');
    assert.equal(M.requestNeverSent(new Error('ECONNRESET')), false, 'no code is no proof');
    assert.equal(M.requestNeverSent(Object.assign(new Error('upload'), { beforeSend: true })), true);
  });

  test('Retry-After is read as seconds or as an HTTP-date', () => {
    const now = Date.UTC(2026, 11, 7, 10, 0, 0);
    assert.equal(M.retryAfterMs('120', now), 120000);
    assert.equal(M.retryAfterMs(new Date(now + 90000).toUTCString(), now), 90000,
      'parseInt of an HTTP-date is NaN, and sleepUntil(NaN) does not sleep at all');
    assert.equal(M.retryAfterMs(new Date(now - 5000).toUTCString(), now), 0);
    assert.equal(M.retryAfterMs('soon', now), null);
    assert.equal(M.retryAfterMs(undefined, now), null);
  });

  test('a campaign send waits 60 s for Meta, other Graph calls keep 30 s', () => {
    assert.equal(timeoutsS.sendMs, 60_000, 'a slow accept that is cut off at 30 s becomes an outcome nobody knows');
    assert.equal(timeoutsS.graphMs, 30_000);
  });

  testAsync('sendTemplate tells "never left" from "nobody knows", and tags every campaign send', async () => {
    const saved = { fetch: global.fetch, sendMs: timeoutsS.sendMs, header: M.S.config.headerAssetId };
    M.S.config.headerAssetId = null;
    const c = { name: 'Asha', dialStr: '919000044201' };
    try {
      global.fetch = async () => { throw netErr('ENOTFOUND'); };
      let r = await M.sendTemplate(c);
      assert.equal(r.transient, true, 'DNS failed, nothing reached Meta: retrying in seconds is safe');
      assert.equal(r.errorCode, -1);
      for (const [why, stub] of [
        ['a reset after the request went out', async () => { throw netErr('ECONNRESET'); }],
        ['a timeout', acceptedThenSilent],
        ['a 200 whose body is not JSON', async () => ({ ok: true, headers: new Map(), json: async () => { throw new SyntaxError('Unexpected token <'); } })],
        ['a 200 with no message id', async () => ({ ok: true, headers: new Map(), json: async () => ({}) })],
      ]) {
        global.fetch = stub; timeoutsS.sendMs = 20;
        r = await M.sendTemplate(c);
        assert.equal(r.unknown, true, `${why}: Meta may have sent it`);
        assert.equal(r.errorCode, -2, why);
        assert.ok(!r.transient && !r.rateLimit, `${why} must not take the in-loop re-send`);
      }
      let body;
      global.fetch = async (u, o) => { body = JSON.parse(o.body); return graphOk('wamid.tag.1'); };
      await M.sendTemplate(c, { tag: 'run:7:3:2' });
      assert.equal(body.biz_opaque_callback_data, 'run:7:3:2', 'the status webhook echoes this back, which is what lets an unanswered send be matched later');
      await M.sendTemplate(c);
      assert.equal('biz_opaque_callback_data' in body, false, 'a test send has no queue row to match');
    } finally {
      global.fetch = saved.fetch; timeoutsS.sendMs = saved.sendMs; M.S.config.headerAssetId = saved.header;
    }
  });

  testAsync('a send that times out after Meta accepted it goes out ONCE until the confirm window passes', async () => {
    const bodies = [];
    const savedMs = timeoutsS.sendMs;
    timeoutsS.sendMs = 30;
    try {
      await withLoop(async (u, o) => {
        bodies.push(JSON.parse(o.body));
        return bodies.length === 1 ? acceptedThenSilent(u, o) : graphOk('wamid.second.1');
      }, async h => {
        const run = h.stage([{ dialStr: '919000044211', name: 'Rahul' }], 'unknown-once');
        h.start();
        assert.ok(await h.until(() => h.row(run, '919000044211').error_code === -2), 'parked as "no answer"');
        await new Promise(r => setTimeout(r, 300));
        const row = h.row(run, '919000044211');
        assert.equal(bodies.length, 1, 'no inline re-send: a timeout is not proof Meta did not deliver it');
        assert.equal(row.skipped_reason, 'retry');
        assert.ok(Math.abs(row.retry_after - Date.now() - M.CONFIRM_WAIT_MS) < 5000, 'parked for the confirm window');
        assert.equal(bodies[0].biz_opaque_callback_data, `run:${run}:0:1`);
        // A11 too: the loop sleeps toward a 30-minute deadline and must wake when an earlier one appears.
        h.M.db.prepare('UPDATE run_recipients SET retry_after = ? WHERE run_id = ?').run(Date.now() - 1, run);
        assert.ok(await h.until(() => bodies.length === 2, 4000), 'with no delivery report the window passes and it is tried again');
        assert.equal(bodies[1].biz_opaque_callback_data, `run:${run}:0:2`, 'the second try is tagged as the second');
        assert.ok(await h.until(() => h.row(run, '919000044211').wamid === 'wamid.second.1'));
      });
    } finally { timeoutsS.sendMs = savedMs; }
  });

  testAsync('a late status webhook settles the unanswered send — stamped, recorded, never re-sent', async () => {
    let sends = 0;
    const savedMs = timeoutsS.sendMs;
    timeoutsS.sendMs = 30;
    try {
      await withLoop(async (u, o) => { sends++; return acceptedThenSilent(u, o); }, async h => {
        const run = h.stage([{ dialStr: '919000044221', name: 'Marco' }], 'unknown-late');
        h.start();
        assert.ok(await h.until(() => h.row(run, '919000044221').error_code === -2));
        ingestS.processEnvelope(statusEnvelope({ id: 'wamid.late.1', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)),
          recipient_id: '919000044221', biz_opaque_callback_data: `run:${run}:0:1` }));
        const row = h.row(run, '919000044221');
        assert.equal(row.wamid, 'wamid.late.1', 'the queue learns the send went out');
        assert.equal(row.skipped_reason, null, 'and stops owing this contact a message');
        const msg = h.M.db.prepare('SELECT run_id, status, wa_id FROM messages WHERE wamid = ?').get('wamid.late.1');
        assert.deepEqual({ ...msg }, { run_id: run, status: 'delivered', wa_id: '919000044221' }, 'the message row exists, so the funnel and the thread can show it');
        assert.ok(await h.until(() => h.M.S.phase === 'done', 3000), 'nothing left waiting, so the run finishes now rather than in 30 minutes');
        assert.equal(sends, 1, 'one message, not two');
        ingestS.processEnvelope(statusEnvelope({ id: 'wamid.late.1', status: 'delivered', biz_opaque_callback_data: `run:${run}:0:1` }));
        assert.equal(h.row(run, '919000044221').wamid, 'wamid.late.1', 'a redelivery changes nothing');
      });
    } finally { timeoutsS.sendMs = savedMs; }
  });

  testAsync('a status that beats the timeout is held, then settles the row the moment it is parked', async () => {
    let sends = 0, run;
    const savedMs = timeoutsS.sendMs;
    timeoutsS.sendMs = 30;
    try {
      await withLoop(async (u, o) => {
        sends++;
        ingestS.processEnvelope(statusEnvelope({ id: 'wamid.early.1', status: 'sent', biz_opaque_callback_data: JSON.parse(o.body).biz_opaque_callback_data }));
        return acceptedThenSilent(u, o);
      }, async h => {
        run = h.stage([{ dialStr: '919000044231', name: 'Sarah' }], 'unknown-early');
        h.start();
        assert.ok(await h.until(() => h.row(run, '919000044231').wamid === 'wamid.early.1'),
          'the held status names its queue row, so the park settles at once');
        assert.ok(await h.until(() => h.M.S.phase === 'done', 3000));
        assert.equal(sends, 1);
      });
    } finally { timeoutsS.sendMs = savedMs; }
  });

  testAsync('the second try\'s own report, arriving while it is still on the wire, waits for its send — the ladder is not lost', async () => {
    const bodies = [];
    const savedMs = timeoutsS.sendMs;
    timeoutsS.sendMs = 30;
    try {
      await withLoop(async (u, o) => {
        const b = JSON.parse(o.body);
        bodies.push(b);
        if (bodies.length === 1) return acceptedThenSilent(u, o);
        // Meta refuses the second try over the webhook before its own HTTP answer lands.
        ingestS.processEnvelope(statusEnvelope({ id: 'wamid.inflight.2', status: 'failed', biz_opaque_callback_data: b.biz_opaque_callback_data,
          recipient_id: '919000044241', errors: [{ code: 131049, title: 'per-user marketing limit' }] }));
        return graphOk('wamid.inflight.2');
      }, async h => {
        const run = h.stage([{ dialStr: '919000044241', name: 'Asha' }], 'unknown-inflight');
        h.start();
        assert.ok(await h.until(() => h.row(run, '919000044241').error_code === -2), 'the first try is parked as "no answer"');
        h.M.db.prepare('UPDATE run_recipients SET retry_after = ? WHERE run_id = ?').run(Date.now() - 1, run);
        assert.ok(await h.until(() => h.row(run, '919000044241').error_code === 131049, 4000),
          'the refusal reaches the ladder once the send is recorded');
        const row = h.row(run, '919000044241');
        assert.equal(bodies[1].biz_opaque_callback_data, `run:${run}:0:2`);
        assert.equal(row.skipped_reason, 'retry', 'still owed a message: settling it mid-flight let markSent overwrite the requeue and wrote them off');
        assert.equal(row.wamid, null, 'un-stamped, so the ladder can reach them again');
      });
    } finally { timeoutsS.sendMs = savedMs; }
  });

  test('a row Meta\'s report already settled is not unsent by a later failure of the same contact', () => {
    const run = M.startRun('settled-guard');
    M.buildRun(run, [{ dialStr: '919000044251', name: 'Marco' }]);
    M.db.prepare("UPDATE run_recipients SET wamid = 'wamid.settled.1' WHERE run_id = ?").run(run);
    assert.equal(M.recordRecipientRetry(run, '919000044251', 131049, Date.now() + 1000), false, 'markRetry is guarded on wamid IS NULL');
    M.recordRecipientSkipped(run, '919000044251', 'failed', 131026);
    const row = M.db.prepare('SELECT * FROM run_recipients WHERE run_id = ?').get(run);
    assert.equal(row.wamid, 'wamid.settled.1');
    assert.equal(row.skipped_reason, null, 'an earlier try went out, which is the truth about this contact');
  });

  test('Meta\'s report of ANY earlier unanswered try settles the row — a later try parked, or the contact switched off, does not hide it', () => {
    const run = M.startRun('settle-earlier');
    const people = [['919000044261', 'retry', 2], ['919000044262', 'disabled', 1], ['919000044263', 'failed', 5], ['919000044264', 'retry', 1]];
    M.buildRun(run, people.map(([dialStr]) => ({ dialStr, name: 'Rahul' })));
    for (const [phone, reason, attempts] of people) {
      M.db.prepare('UPDATE run_recipients SET skipped_reason = ?, error_code = -2, attempts = ?, attempted_at = ? WHERE run_id = ? AND phone = ?')
        .run(reason, attempts, Date.now(), run, phone);
    }
    const seqOf = phone => M.db.prepare('SELECT seq FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, phone).seq;
    const report = (phone, attempt, id) => ingestS.processEnvelope(statusEnvelope({ id, status: 'delivered', recipient_id: phone,
      timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: `run:${run}:${seqOf(phone)}:${attempt}` }));
    const row = phone => M.db.prepare('SELECT * FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, phone);

    report('919000044261', 1, 'wamid.settle.e1');
    assert.equal(row('919000044261').wamid, 'wamid.settle.e1', 'try 1 arrived even though try 2 also went unanswered — they were reached');
    assert.equal(row('919000044261').attempts, 1, 'two tries were made, so one retry: the parked second try is handed back');
    report('919000044262', 1, 'wamid.settle.e2');
    assert.equal(row('919000044262').wamid, 'wamid.settle.e2', 'switched off after the try — but the try landed, and the report says so');
    assert.equal(row('919000044262').attempts, 0, 'one try made');
    report('919000044263', 3, 'wamid.settle.e3');
    assert.equal(row('919000044263').wamid, 'wamid.settle.e3', 'an exhausted row settles on an earlier try too');
    assert.equal(row('919000044263').attempts, 5, 'its last try was never counted as a retry, so nothing is handed back');
    report('919000044264', 2, 'wamid.settle.e4');
    assert.equal(row('919000044264').wamid, null, 'try 2 has not been parked yet — it is still on the wire, so its status waits for its send');
  });

  // A13: the wait after an account-level rate limit.
  test('a rate limit waits Retry-After when Meta sends one, else 60 s doubling to 15 minutes', () => {
    assert.equal(M.rateWait(1, null), 60_000);
    assert.equal(M.rateWait(2, null), 120_000, 'a limit that is still there a minute later is not a burst');
    assert.equal(M.rateWait(9, null), 15 * 60_000, 'capped, so a campaign is never parked for hours on a guess');
    assert.equal(M.rateWait(3, 5_000), 5_000, 'Meta\'s own number wins');
    assert.equal(M.rateWait(1, 0), M.BACKOFF.rateFloorMs, 'a zero header is not a tight loop');
  });

  testAsync('sendTemplate reads an HTTP-date Retry-After on a rate limit', async () => {
    const saved = global.fetch;
    const when = new Date(Date.now() + 90_000).toUTCString();
    global.fetch = async () => ({ ok: false, status: 429, headers: new Map([['retry-after', when]]),
      json: async () => ({ error: { code: 80007, message: 'Rate limit hit' } }) });
    try {
      const r = await M.sendTemplate({ name: 'Asha', dialStr: '919000044251' });
      assert.equal(r.rateLimit, true);
      assert.ok(r.retryAfter > 80_000 && r.retryAfter <= 90_000, `parseInt read "${when}" as NaN and the loop did not wait at all`);
    } finally { global.fetch = saved; }
  });

  testAsync('a network failure the ladder returns gets its in-loop retries again', async () => {
    let sends = 0;
    const saved = M.BACKOFF.transientMs;
    M.BACKOFF.transientMs = 0;
    try {
      await withLoop(async () => { sends++; throw netErr('ENOTFOUND'); }, async h => {
        const run = h.stage([{ dialStr: '919000044241', name: 'Asha' }], 'transient-again');
        h.start();
        const first = M.RATE_LIMIT_RETRIES + 1;
        assert.ok(await h.until(() => h.row(run, '919000044241').skipped_reason === 'retry'));
        assert.equal(sends, first);
        h.M.db.prepare('UPDATE run_recipients SET retry_after = ? WHERE run_id = ?').run(Date.now() - 1, run);
        assert.ok(await h.until(() => sends >= first * 2 && h.row(run, '919000044241').attempts === 2, 4000),
          'the counter used to survive the ladder, so the returning contact went straight back after one try');
        assert.equal(sends, first * 2);
      });
    } finally { M.BACKOFF.transientMs = saved; }
  });

  // ── A3: faults about the account, not the contact ─────────────────────────────
  test('the new codes are classified, and conservatively', () => {
    for (const c of [1, 2, 133004, 131066]) assert.equal(M.skipDisposition(c), 'retry', `${c} is Meta saying "not now"`);
    for (const c of [0, 131005, 131037, 131052, 131053, 131008]) {
      assert.equal(M.haltsCampaign(c), true, `${c} fails every send the same way, so walking the list only spends it`);
      assert.equal(M.skipDisposition(c), 'fix');
    }
    assert.equal(M.haltsCampaign(100, 33), true, '100 with subcode 33 is a wrong phone number id: every send fails');
    assert.equal(M.haltsCampaign(100), false, 'plain 100 is often one bad row');
    for (const c of [131062, 131065]) assert.equal(M.skipDisposition(c), 'unclassified', `${c} is reported, never retried, never written off`);
    for (const c of [0, 1, 2, 131005, 131037, 133004, 131060, 131062, 131065, 131066]) assert.ok(M.explainError(c), `${c} gets a sentence, not a bare number`);
    assert.deepEqual(M.backoffFor(131066, { retriesDefault: 5, retries131049: 3 }), M.backoffFor(131049, { retriesDefault: 5, retries131049: 3 }),
      '131066 takes over a part of 131049 from March 2027 and keeps its day-apart rungs');
  });

  testAsync('Meta\'s is_transient puts an unlisted code on the ladder instead of the failed pile', async () => {
    await withLoop(async () => graphErr({ code: 135000, message: 'Generic user error', is_transient: true }), async h => {
      const run = h.stage([{ dialStr: '919000044301', name: 'Asha' }], 'is-transient');
      h.start();
      assert.ok(await h.until(() => h.row(run, '919000044301').skipped_reason !== null));
      assert.equal(h.row(run, '919000044301').skipped_reason, 'retry', 'Meta said try again; giving up was the report inventing finality');
    });
  });

  testAsync('100 with subcode 33 halts the campaign as a wrong phone number id', async () => {
    let sends = 0;
    await withLoop(async () => { sends++; return graphErr({ code: 100, error_subcode: 33, message: 'Unsupported post request' }); }, async h => {
      const run = h.stage([{ dialStr: '919000044311', name: 'Rahul' }, { dialStr: '919000044312', name: 'Marco' }], 'subcode-33');
      h.start();
      assert.ok(await h.until(() => h.M.flags.pauseFlag));
      assert.equal(sends, 1, 'one probe, not the whole list');
      assert.match(h.M.S.pauseReason, /Phone Number ID/, 'the pause names the fix');
      assert.equal(h.row(run, '919000044311').skipped_reason, null, 'and the contact stays pending for Resume');
    });
  });

  testAsync('five contacts in a row failing the same way pause the campaign, whatever the code', async () => {
    const to = [];
    await withLoop(async (u, o) => { to.push(JSON.parse(o.body).to); return graphErr({ code: 135000, message: 'Generic user error' }); }, async h => {
      const phones = Array.from({ length: 7 }, (_, i) => `91900004432${i}`);
      const run = h.stage(phones.map((dialStr, i) => ({ dialStr, name: `Asha ${i}` })), 'breaker');
      h.start();
      assert.ok(await h.until(() => h.M.flags.pauseFlag), 'an unlisted code on every contact is the account, not the contacts');
      assert.equal(to.length, 5, 'stopped at five, not at seven hundred');
      assert.match(h.M.S.pauseReason, /5 contacts in a row.*\[135000\]/);
      assert.equal(h.row(run, phones[5]).skipped_reason, null, 'the rest are still owed their message');
    });
  });

  testAsync('the same code on many contacts is normal when it is about each recipient', async () => {
    let sends = 0;
    await withLoop(async () => { sends++; return graphErr({ code: 131026, message: 'Message undeliverable' }); }, async h => {
      const phones = Array.from({ length: 6 }, (_, i) => `91900004433${i}`);
      h.stage(phones.map((dialStr, i) => ({ dialStr, name: `Rahul ${i}` })), 'breaker-exempt');
      h.start();
      assert.ok(await h.until(() => h.M.S.phase === 'done'), 'a list with many dead numbers is not an account fault');
      assert.equal(sends, 6);
      assert.equal(h.M.flags.pauseFlag, false);
    });
  });

  test('five delivery failures in a row with the same code pause a live campaign from the webhook too', () => {
    const run = M.startRun('breaker-webhook');
    const saved = { run: M.S.currentRunId, phase: M.S.phase, reason: M.S.pauseReason, pf: M.flags.pauseFlag };
    Object.assign(M.S, { currentRunId: run, phase: 'waiting', pauseReason: null });
    M.flags.pauseFlag = false;
    try {
      for (let i = 0; i < 4; i++) M.handleDeliveryFailure({ waId: `91900004434${i}`, runId: run, wamid: `wamid.br.${i}`, code: 131000 });
      assert.equal(M.flags.pauseFlag, false, 'four is not yet a pattern');
      M.handleDeliveryFailure({ waId: '919000044349', runId: run, wamid: 'wamid.br.9', code: 131000 });
      assert.equal(M.flags.pauseFlag, true, 'Meta accepts, then refuses: the breaker has to listen where the refusals actually arrive');
      assert.match(M.S.pauseReason, /\[131000\]/);
    } finally {
      Object.assign(M.S, { currentRunId: saved.run, phase: saved.phase, pauseReason: saved.reason });
      M.flags.pauseFlag = saved.pf;
    }
  });

  // ── A4 / B7: a template is sendable only if every part of it can be filled ────
  const tmplOf = components => ({ name: 'promo_x', status: 'APPROVED', category: 'MARKETING', language: 'en', components });
  const BODY = { type: 'BODY', text: 'Hi {{1}}, new prices are in.' };

  test('a TEXT header {{1}} and a dynamic link become slots of their own, in send order', () => {
    const t = M.shapeTemplate(tmplOf([
      { type: 'HEADER', format: 'TEXT', text: 'Offer for {{1}}' }, BODY,
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Stop promotions' },
                                   { type: 'URL', text: 'Shop now', url: 'https://shop.example/p/{{1}}' },
                                   { type: 'URL', text: 'Site', url: 'https://shop.example/' }] },
    ]));
    assert.deepEqual(t.extraSlots.map(x => x.key), ['header', 'button:1'],
      'Meta wants the header value and the link suffix as their own components, or it refuses the send (132000)');
    assert.ok(t.extraSlots.every(x => x.label), 'each slot carries the words the dashboard shows for it');
    assert.equal(t.unsupported, null);
    assert.deepEqual(M.shapeTemplate(tmplOf([BODY])).extraSlots, []);
  });

  test('a part this app cannot fill marks the whole template unsupported, with a sentence', () => {
    for (const [what, comps] of [
      ['a location header', [{ type: 'HEADER', format: 'LOCATION' }, BODY]],
      ['a copy-code button', [BODY, { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', example: 'SAVE10' }] }]],
      ['a flow button', [BODY, { type: 'BUTTONS', buttons: [{ type: 'FLOW', text: 'Book' }] }]],
      ['a catalog button', [BODY, { type: 'BUTTONS', buttons: [{ type: 'CATALOG', text: 'View' }] }]],
      ['a carousel', [BODY, { type: 'CAROUSEL', cards: [] }]],
    ]) {
      const t = M.shapeTemplate(tmplOf(comps));
      assert.ok(t.unsupported, `${what}: sending it would fail for every contact`);
      assert.match(t.unsupported, /pick|choose/i, `${what}: the sentence names the way out`);
    }
  });

  testAsync('adopting such a template sizes the slots and refuses what it cannot fill', async () => {
    const saved = { ...M.S.config };
    try {
      M.adoptTemplate('promo_x', { templates: [M.shapeTemplate(tmplOf([
        { type: 'HEADER', format: 'TEXT', text: 'Offer for {{1}}' }, BODY,
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Shop now', url: 'https://shop.example/p/{{1}}' }] }]))] }, 'en');
      assert.equal(M.S.config.paramCount, 1);
      assert.equal(M.S.config.paramValues.length, 3, 'one body slot, the header, the link');
      assert.deepEqual(M.S.config.extraSlots.map(x => x.key), ['header', 'button:0']);
      assert.equal(M.S.config.templateUnsupported, null);
      assert.ok(M.missingExtras().length === 2, 'blank extras are named before Start, never sent as "there"');
      M.adoptTemplate('promo_x', { templates: [M.shapeTemplate(tmplOf([{ type: 'HEADER', format: 'LOCATION' }, BODY]))] }, 'en');
      assert.ok(M.S.config.templateUnsupported, 'Start and test send refuse it by this field');
    } finally { for (const k of Object.keys(M.S.config)) if (!(k in saved)) delete M.S.config[k]; Object.assign(M.S.config, saved); }
  });

  testAsync('the send carries the header value and the link suffix as Meta expects them', async () => {
    const saved = { fetch: global.fetch, header: M.S.config.headerAssetId };
    let body;
    global.fetch = async (u, o) => { body = JSON.parse(o.body); return graphOk('wamid.extra.1'); };
    M.S.config.headerAssetId = null;
    try {
      await M.sendTemplate({ name: 'Asha', dialStr: '919000044401' }, { set: {
        body: [{ source: 'name', value: '' }],
        extra: [{ key: 'header', source: 'name', value: '' }, { key: 'button:1', source: 'fixed', value: 'spring sale/48' }] } });
      const comps = body.template.components;
      assert.deepEqual(comps[0], { type: 'header', parameters: [{ type: 'text', text: 'Asha' }] });
      assert.equal(comps[1].type, 'body');
      assert.deepEqual(comps[2], { type: 'button', sub_type: 'url', index: '1',
        parameters: [{ type: 'text', text: 'spring%20sale/48' }] }, 'the suffix is URL-safe, and the index is the button\'s own position');
    } finally { global.fetch = saved.fetch; M.S.config.headerAssetId = saved.header; }
  });

  test('the composer refuses what the send path cannot fill', () => {
    const base = { displayName: 'Promo', bodyText: 'Hello {{1}} there', sampleValues: ['Asha'], category: 'MARKETING' };
    assert.ok(M.validateTemplateInput({ ...base, bodyText: 'Hello {{first_name}} there' }).some(e => /named/i.test(e)),
      'a named variable would be approved and then refused at Start');
    assert.ok(M.validateTemplateInput({ ...base, buttons: [{ type: 'URL', text: 'Shop', url: 'https://shop.example/{{1}}' }] })
      .some(e => /link|URL/i.test(e) && /variable/i.test(e)), 'a dynamic link needs a sample this composer cannot submit');
  });

  // ── B6: a contact with no name is greeted as "there", never as "Contact" ──────
  testAsync('a nameless contact is queued with no name and greeted with the fallback word', async () => {
    const bodies = [];
    await withLoop(async (u, o) => { bodies.push(JSON.parse(o.body)); return graphOk(`wamid.noname.${bodies.length}`); }, async h => {
      h.M.S.config.paramCount = 1; h.M.S.config.extraSlots = [];
      h.M.S.config.paramValues = [{ source: 'name', value: '' }];
      const run = h.stage([{ dialStr: '919000044501', name: 'Contact' }, { dialStr: '919000044502', name: '' },
                           { dialStr: '919000044503', name: 'Asha' }], 'nameless');
      assert.equal(h.row(run, '919000044501').name, null, 'the CSV parser\'s placeholder is not a name');
      assert.equal(h.row(run, '919000044502').name, null, 'and the number is not a name either');
      h.start();
      assert.ok(await h.until(() => bodies.length === 3));
      const said = bodies.map(b => b.template.components[0].parameters[0].text);
      assert.deepEqual(said, ['there', 'there', 'Asha'], '"Hi Contact" told every nameless dealer they were a row in a spreadsheet');
      const { maskPhones } = require('./src/lib/mask');
      const shown = ['+919000044501', '+919000044502'].map(maskPhones);
      const lines = h.M.S.logs.filter(l => shown.some(m => l.msg.includes(m)));
      assert.ok(lines.length && !lines.some(l => /\bnull\b|\bContact\b/.test(l.msg)), 'log lines name the number instead');
    });
  });

  // ── B8: one template name, several languages, one row each ────────────────────
  test('two language variants of one template keep a row each', () => {
    const row = (language, body) => ({ name: 'promo_lang', displayName: 'Promo', language, category: 'MARKETING', bodyText: body, status: 'APPROVED' });
    M.saveTemplateRow(row('en', 'Hello {{1}}'));
    M.saveTemplateRow(row('hi', 'Namaste {{1}}'));
    assert.equal(M.getTemplateRow('promo_lang', 'en').body_text, 'Hello {{1}}', 'saving the Hindi variant used to overwrite the English one');
    assert.equal(M.getTemplateRow('promo_lang', 'hi').body_text, 'Namaste {{1}}');
  });

  test('an old templates table is rebuilt per (name, language) at boot, rows kept, twice safely', () => {
    const { openDb } = require('./src/lib/db');
    const file = require('path').join(process.env.WA_DATA_DIR, 'tmpl-rebuild.db');
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fss.rmSync(f, { force: true });
    let d = openDb(file);
    d.exec(`DROP TABLE templates;
      CREATE TABLE templates (name TEXT PRIMARY KEY, display_name TEXT, language TEXT NOT NULL, category TEXT NOT NULL,
        header_format TEXT, header_text TEXT, header_asset INTEGER REFERENCES media_assets(id), body_text TEXT NOT NULL,
        footer_text TEXT, buttons_json TEXT, var_count INTEGER NOT NULL DEFAULT 0, status TEXT, created_at INTEGER NOT NULL);
      PRAGMA foreign_keys = OFF;
      INSERT INTO templates (name, language, category, body_text, header_asset, created_at) VALUES ('promo_old', 'en', 'MARKETING', 'Hi {{1}}', 999, 1);
      PRAGMA foreign_keys = ON;`);
    d.close();
    try {
      for (let boot = 1; boot <= 2; boot++) {
        d = openDb(file);
        const pk = d.prepare('PRAGMA table_info(templates)').all().filter(c => c.pk).map(c => c.name);
        assert.deepEqual(pk, ['name', 'language'], `boot ${boot}: the key is the pair Meta itself keys on`);
        const r = d.prepare('SELECT * FROM templates').all();
        assert.equal(r.length, 1, `boot ${boot}: the row survives the rebuild`);
        assert.equal(r[0].body_text, 'Hi {{1}}');
        assert.equal(r[0].header_asset, null, 'a file id nothing points to is cleared, or the copy fails on the enforced key');
        d.close();
      }
    } finally { for (const f of [file, `${file}-wal`, `${file}-shm`]) fss.rmSync(f, { force: true }); }
  });

  // ── Test sends: inside the cap, and paced ─────────────────────────────────────
  const approvedList = name => ({ ok: true, headers: new Map(), json: async () => ({ data: [{ name, status: 'APPROVED',
    category: 'MARKETING', language: 'en', components: [{ type: 'BODY', text: 'Hello from us' }] }] }) });
  const testSendStub = (name, counter) => async url => {
    if (String(url).includes('/message_templates')) return approvedList(name);
    if (String(url).endsWith('/messages')) { counter.n++; return graphOk(`wamid.ts.${name}.${counter.n}`); }
    return { ok: true, headers: new Map(), json: async () => ({}) };
  };

  testAsync('a test send is refused once the cap in force is full, with the cap named', async () => {
    const sent = { n: 0 };
    await withLoop(testSendStub('cap_full', sent), async h => {
      cfgS.wabaId = 'test-waba';
      Object.assign(h.M.S.config, { templateName: 'cap_full', templateLanguage: 'en', dailyCap: 1, paramCount: 0, paramValues: [], extraSlots: [] });
      h.M.recordOutbound({ wamid: 'wamid.capfull.0', waId: '919000044601', name: 'Asha', runId: null });
      const r = await callRoute('post', '/test-send', { numbers: ['+919000044602'] });
      assert.equal(r.ok, false, 'owner decision: a test send counts toward the cap, so it cannot go past it');
      assert.match(r.error, /cap.*1/i, 'the sentence names the cap that said no');
      assert.equal(sent.n, 0, 'nothing reached Meta');
    });
  });

  testAsync('test sends are limited to 20 an hour, counted from the rows', async () => {
    const sent = { n: 0 };
    await withLoop(testSendStub('hourly', sent), async h => {
      cfgS.wabaId = 'test-waba';
      Object.assign(h.M.S.config, { templateName: 'hourly', templateLanguage: 'en', dailyCap: 0, paramCount: 0, paramValues: [], extraSlots: [] });
      for (let i = 0; i < 20; i++) {
        h.M.recordOutbound({ wamid: `wamid.hourly.${i}`, waId: '919000044610', name: 'Rahul', at: Date.now() - 50 * 60000 + i, test: true });
      }
      const r = await callRoute('post', '/test-send', { numbers: ['+919000044611'] });
      assert.equal(r.ok, false, 'the test button must not become a second, unpaced campaign');
      assert.match(r.error, /20 an hour.*allowed at/i, 'and it says when the next one is allowed');
      assert.equal(sent.n, 0);
      h.M.db.prepare("UPDATE messages SET at = at - 3600000 WHERE wamid LIKE 'wamid.hourly.%'").run();
      const ok = await callRoute('post', '/test-send', { numbers: ['+919000044611'] });
      assert.equal(ok.ok, true, 'an hour later the window has room again');
    });
  });

  // ── A6 / A12 / A14: controls that only mean something in the right state ──────
  testAsync('Pause needs a live campaign, and Resume needs a paused one', async () => {
    const saved = { phase: M.S.phase, reason: M.S.pauseReason, pf: M.flags.pauseFlag, run: M.S.currentRunId };
    try {
      M.S.currentRunId = M.startRun('pause-idle');
      M.buildRun(M.S.currentRunId, [{ dialStr: '919000044701', name: 'Asha' }]);
      Object.assign(M.S, { phase: 'idle', pauseReason: null }); M.flags.pauseFlag = false;
      const p = await callRoute('post', '/pause');
      assert.equal(p.ok, false, 'pausing nothing painted "paused" over an idle screen, and the next boot read it as a pause');
      assert.equal(M.S.phase, 'idle');
      const r = await callRoute('post', '/resume');
      assert.equal(r.ok, false, 'Resume on an idle run started the loop without a single check Start makes');
      assert.equal(M.flags.running, false, 'no loop was started');
      M.S.phase = 'running';
      assert.equal((await callRoute('post', '/resume')).ok, false, 'nothing to resume while it is sending');
    } finally {
      Object.assign(M.S, { phase: saved.phase, pauseReason: saved.reason, currentRunId: saved.run }); M.flags.pauseFlag = saved.pf;
    }
  });

  testAsync('the delay between sends is 1 to 3600 seconds, and a refusal writes nothing', async () => {
    const saved = { delay: M.S.config.delaySec, phone: cfgS.phoneNumberId };
    try {
      for (const bad of [0, 3601, 86400]) {
        const r = await settingsRoute('/config', { delaySec: bad, phoneNumberId: 'phone-should-not-land' });
        assert.equal(r.ok, false, `${bad} s: a day between sends is a campaign that never visibly moves`);
        assert.match(r.error, /1.*3600/, 'the sentence names the range');
        assert.equal(cfgS.phoneNumberId, saved.phone, 'nothing else in the request landed either');
      }
      assert.equal((await settingsRoute('/config', { delaySec: 3600 })).ok, true);
      assert.equal(M.S.config.delaySec, 3600);
    } finally { M.S.config.delaySec = saved.delay; cfgS.phoneNumberId = saved.phone; }
  });

  testAsync('the sending number, the Marketing Messages switch and the category are locked while a campaign is live', async () => {
    const saved = { phase: M.S.phase, phone: cfgS.phoneNumberId, mm: M.S.config.mmLite, cat: M.S.config.templateCategory };
    try {
      M.S.phase = 'waiting';
      for (const [body, what] of [
        [{ phoneNumberId: 'another-number' }, 'the number every remaining contact would hear from'],
        [{ mmLite: !M.S.config.mmLite }, 'the endpoint the rest of the list goes through'],
        [{ templateCategory: M.S.config.templateCategory === 'UTILITY' ? 'MARKETING' : 'UTILITY' }, 'which endpoint and price apply'],
      ]) {
        const r = await settingsRoute('/config', body);
        assert.equal(r.ok, false, `changing ${what} mid-campaign`);
        assert.match(r.error, /stop it/i);
      }
      assert.equal(cfgS.phoneNumberId, saved.phone);
      assert.equal((await settingsRoute('/config', { phoneNumberId: saved.phone, mmLite: saved.mm })).ok, true, 're-sending the same values is not a change');
    } finally {
      Object.assign(M.S, { phase: saved.phase }); cfgS.phoneNumberId = saved.phone;
      M.S.config.mmLite = saved.mm; M.S.config.templateCategory = saved.cat;
    }
  });

  // ── A15: the queue stamp and the message row land together or not at all ──────
  test('a send is recorded in one transaction: if the message row fails, the queue stamp rolls back', () => {
    const run = M.startRun('one-tx');
    M.buildRun(run, [{ dialStr: '919000044801', name: 'Marco' }]);
    assert.throws(() => M.recordCampaignSend({ runId: run, phone: '919000044801', wamid: 'wamid.tx.1', name: 'Marco',
                                               body: 'x', assetId: 987654 }), /FOREIGN KEY/,
      'an asset id nothing points to fails the message insert');
    const row = M.recipientFor(run, '919000044801');
    assert.equal(row.wamid, null, 'stamped alone, the queue called a person sent whom no thread shows; now neither is written');
    M.tx(() => M.recordCampaignSend({ runId: run, phone: '919000044801', wamid: 'wamid.tx.2', name: 'Marco', body: 'x' }));
    assert.equal(M.recipientFor(run, '919000044801').wamid, 'wamid.tx.2', 'and it nests inside a caller\'s transaction');
    assert.ok(M.db.prepare('SELECT 1 FROM messages WHERE wamid = ?').get('wamid.tx.2'));
  });

  // ── A5: a header file that cannot be attached halts the campaign, once ────────
  const headerDoc = name => M.saveUpload({ buffer: Buffer.from(`a5-${name}-${Math.random()}`),
                                           originalname: name, mimetype: 'application/pdf' }).asset.id;
  const docTemplate = name => ({ ok: true, headers: new Map(), json: async () => ({ data: [{ name, status: 'APPROVED',
    category: 'MARKETING', language: 'en', components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hello from us' }] }] }) });

  testAsync('a header file missing on disk halts the campaign before anyone is sent to, and names the file', async () => {
    const id = headerDoc('price-list.pdf');
    fss.rmSync(M.assetPath(M.getAsset(id)));
    const calls = [];
    await withLoop(async u => { calls.push(String(u)); return graphOk(`wamid.a5.miss.${calls.length}`); }, async h => {
      const { S, flags } = h.M;
      Object.assign(S.config, { headerAssetId: id, headerFormat: 'DOCUMENT', paramCount: 0, paramValues: [] });
      const p = ['919000045101', '919000045102', '919000045103'];
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Asha' })), 'a5-missing');
      S.currentRunId = run;
      h.start();
      assert.ok(await h.until(() => S.phase === 'paused' && flags.pauseFlag), 'the campaign parks itself, and Resume is allowed');
      assert.match(S.pauseReason, /price-list\.pdf/, 'the sentence names the file');
      assert.equal(calls.length, 0, 'nothing was sent or uploaded: it used to retry every contact as a network blip');
      for (const ph of p) {
        const r = h.row(run, ph);
        assert.equal(r.wamid, null);
        assert.equal(r.skipped_reason, null, 'every contact is left pending for Resume');
        assert.equal(r.attempts, 0, 'and nobody is charged a try for a file that was never attached');
      }
    });
  });

  testAsync('a header upload Meta refuses halts the campaign after one upload, not one per contact', async () => {
    const id = headerDoc('menu.pdf');
    let uploads = 0, sends = 0;
    await withLoop(async u => {
      if (String(u).endsWith('/media')) { uploads++; return graphErr({ code: 131053, message: 'Media upload error: unsupported file' }); }
      sends++; return graphOk(`wamid.a5.ref.${sends}`);
    }, async h => {
      const { S, flags } = h.M;
      Object.assign(S.config, { headerAssetId: id, headerFormat: 'DOCUMENT', paramCount: 0, paramValues: [] });
      const run = h.stage(['919000045111', '919000045112'].map(dialStr => ({ dialStr, name: 'Rahul' })), 'a5-refused');
      S.currentRunId = run;
      h.start();
      assert.ok(await h.until(() => S.phase === 'paused' && flags.pauseFlag));
      assert.match(S.pauseReason, /unsupported file/, 'Meta\'s own words reach the operator');
      assert.equal(uploads, 1);
      assert.equal(sends, 0);
    });
  });

  testAsync('a send refused over its header media re-uploads once per run, not once per contact', async () => {
    const id = headerDoc('offer.pdf');
    let uploads = 0, sends = 0;
    await withLoop(async u => {
      if (String(u).endsWith('/media')) { uploads++; return { ok: true, headers: new Map(), json: async () => ({ id: `m${uploads}` }) }; }
      sends++; return graphErr({ code: 100, message: '(#100) Invalid parameter: header media id is not valid' });
    }, async h => {
      const { S } = h.M;
      Object.assign(S.config, { headerAssetId: id, headerFormat: 'DOCUMENT', paramCount: 0, paramValues: [] });
      const p = ['919000045121', '919000045122', '919000045123'];
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Marco' })), 'a5-memo');
      S.currentRunId = run;
      h.start();
      assert.ok(await h.until(() => p.every(ph => h.row(run, ph).skipped_reason)), 'each contact got its answer');
      assert.equal(uploads, 2, 'the first upload and ONE forced re-upload: a refresh that did not help is not repeated per contact');
      assert.equal(sends, 4, 'the first contact\'s send and its one retry, then one send each');
    });
  });

  testAsync('Start refuses a header file that is missing on disk, naming it, before anything is sent', async () => {
    const id = headerDoc('catalogue.pdf');
    fss.rmSync(M.assetPath(M.getAsset(id)));
    let sends = 0;
    await withLoop(async u => {
      if (String(u).includes('/message_templates')) return docTemplate('a5_start');
      if (String(u).endsWith('/messages')) sends++;
      return { ok: true, headers: new Map(), json: async () => ({}) };
    }, async h => {
      const { S, flags } = h.M;
      cfgS.wabaId = 'test-waba';
      Object.assign(S.config, { templateName: 'a5_start', templateLanguage: 'en', headerAssetId: id, paramCount: 0, paramValues: [] });
      S.currentRunId = h.stage([{ dialStr: '919000045131', name: 'Sarah' }], 'a5-start');
      S.phase = 'idle';
      const r = await callRoute('post', '/start');
      assert.equal(r.ok, false, 'the bytes are gone: every contact would fail the same way');
      assert.match(r.error, /catalogue\.pdf/);
      assert.equal(flags.running, false, 'no loop was started');
      assert.equal(sends, 0);
    });
  });

  testAsync('boot-resume checks the header file first: a missing one parks the campaign with a sentence, not a loop', async () => {
    const id = headerDoc('brochure.pdf');
    fss.rmSync(M.assetPath(M.getAsset(id)));
    let sends = 0;
    await withLoop(async u => { if (String(u).endsWith('/messages')) sends++; return { ok: true, headers: new Map(), json: async () => ({}) }; }, async h => {
      const { S, flags } = h.M;
      Object.assign(S.config, { headerAssetId: id, headerFormat: 'DOCUMENT', paramCount: 0, paramValues: [] });
      const run = h.stage([{ dialStr: '919000045141', name: 'Asha' }], 'a5-boot');
      Object.assign(S, { currentRunId: run, phase: 'running', pauseReason: null });
      h.M.saveCampaignNow();
      Object.assign(S, { currentRunId: null, phase: 'idle', pauseReason: null });
      h.M.resumeIfInterrupted({ graceMs: 20 });
      assert.ok(await h.until(() => /brochure\.pdf/.test(S.pauseReason || '')), 'the reason names the file');
      assert.equal(S.phase, 'paused');
      assert.equal(flags.pauseFlag, true, 'Resume is how the operator says it is fixed');
      assert.equal(flags.running, false, 'no loop was started into a fault every contact would hit');
      assert.equal(sends, 0);
    });
  });

  // ── A7 / A8: the quality hold holds, and survives a restart ──────────────────
  const withWarmup = async (fn) => {
    const saved = { days: [...M.W.days], held: [...(M.W.heldDays || [])], enabled: M.W.enabled, wq: M.W.quality,
                    q: M.S.quality, cap: M.S.config.dailyCap };
    const file = fss.existsSync(filesS.warmup) ? fss.readFileSync(filesS.warmup) : null;
    try { M.W.enabled = true; M.S.config.dailyCap = 0; await fn(); } finally {
      Object.assign(M.W, { days: saved.days, heldDays: saved.held, enabled: saved.enabled, quality: saved.wq });
      M.S.quality = saved.q; M.S.config.dailyCap = saved.cap;
      if (file) fss.writeFileSync(filesS.warmup, file); else fss.rmSync(filesS.warmup, { force: true });
    }
  };
  const pastDays = n => Array.from({ length: n }, (_, i) => `2026-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`);

  testAsync('a number that is RED every day holds its rung — 20, 20, 20 — instead of climbing a day behind', () => withWarmup(() => {
    M.W.days = pastDays(3); M.W.heldDays = pastDays(3); M.S.quality = 'RED';
    assert.equal(M.warmupCap(), 20, 'three days sent while RED climbed nothing: it read 100 here, one rung behind a ladder still climbing');
    M.S.quality = 'GREEN';
    assert.equal(M.warmupCap(), 20, 'and recovering starts the climb from where it held');
    M.W.days = pastDays(5); M.W.heldDays = pastDays(5).slice(3);
    assert.equal(M.warmupCap(), 250, 'only the three good days count');
  }));

  testAsync('a send made while the rating is RED or YELLOW marks the day held, even after the day\'s first send', () => withWarmup(() => {
    const today = M.todayKey();
    M.W.days = pastDays(2); M.W.heldDays = []; M.S.quality = 'GREEN';
    M.markWarmupDay();
    assert.ok(!M.W.heldDays.includes(today));
    M.S.quality = 'YELLOW';
    M.markWarmupDay();
    assert.ok(M.W.heldDays.includes(today), 'quality slipped mid-day: tomorrow must not count today as a good day');
    assert.deepEqual(JSON.parse(fss.readFileSync(filesS.warmup)).heldDays, [today], 'and it is on disk');
  }));

  testAsync('the last real quality rating is saved and restored; an unknown rating never graduates a held number', () => withWarmup(() => {
    M.S.quality = null; M.W.quality = null;
    M.adoptQuality('RED');
    assert.equal(JSON.parse(fss.readFileSync(filesS.warmup)).quality, 'RED', 'a restart used to forget a RED and lift the hold');
    M.S.quality = null;
    M.loadQuality();
    assert.equal(M.S.quality, 'RED');
    M.W.days = pastDays(8); M.W.heldDays = pastDays(8).slice(0, 1); M.S.quality = null;
    assert.notEqual(M.warmupCap(), null, 'seven good days, but a number that has been held and whose rating is unknown stays on the ladder');
    M.S.quality = 'GREEN';
    assert.equal(M.warmupCap(), null, 'a GREEN answer graduates it');
  }));

  testAsync('boot-resume re-reads the quality rating before its first send', async () => {
    let seen = null;
    await withLoop(async u => {
      if (String(u).includes('fields=')) return { ok: true, headers: new Map(), json: async () => ({ quality_rating: 'RED' }) };
      if (String(u).endsWith('/messages')) { seen ??= { q: M.S.quality, cap: M.effectiveCap() }; return graphOk('wamid.a8.boot'); }
      return { ok: true, headers: new Map(), json: async () => ({}) };
    }, async h => {
      const { S } = h.M;
      await withWarmup(async () => {
        h.M.W.days = pastDays(3); h.M.W.heldDays = []; S.quality = 'GREEN';
        const run = h.stage([{ dialStr: '919000045201', name: 'Asha' }], 'a8-boot');
        Object.assign(S, { currentRunId: run, phase: 'running', pauseReason: null });
        h.M.saveCampaignNow();
        Object.assign(S, { currentRunId: null, phase: 'idle', pauseReason: null });
        h.M.resumeIfInterrupted({ graceMs: 20 });
        assert.ok(await h.until(() => seen));
        assert.equal(seen.q, 'RED', 'the number went RED while the server was down');
        assert.equal(seen.cap, 100, 'so the first send after the restart is on the held rung, not 250');
        h.M.flags.stopFlag = true;
        await h.until(() => !h.M.flags.running);
      });
    });
  });

  // ── A10: contacts switched off after staging are skipped in bulk ─────────────
  const offPhones = (from, n) => Array.from({ length: n }, (_, i) => `9190000${from + i}`);
  const forgetOff = phones => {
    const del = [M.db.prepare('DELETE FROM contacts WHERE phone = ?'), M.db.prepare('DELETE FROM suppressed WHERE phone = ?')];
    for (const ph of phones) for (const q of del) q.run(ph);
  };

  testAsync('contacts switched off after staging are skipped in one sweep when the campaign starts', async () => {
    const off = offPhones(46001, 400);
    let atFirstSend = null;
    try {
      await withLoop(async u => {
        if (String(u).endsWith('/messages')) {
          atFirstSend ??= M.db.prepare("SELECT count(*) AS n FROM run_recipients WHERE run_id = ? AND skipped_reason = 'disabled'").get(M.S.currentRunId).n;
          return graphOk(`wamid.a10.start.${Math.random()}`);
        }
        return { ok: true, headers: new Map(), json: async () => ({}) };
      }, async h => {
        const run = h.stage([{ dialStr: '919000045999', name: 'Asha' }, ...off.map(dialStr => ({ dialStr, name: 'Rahul' }))], 'a10-start');
        for (const ph of off) M.contacts.disable(ph, 'opt_out');
        h.M.S.currentRunId = run;
        h.start();
        assert.ok(await h.until(() => atFirstSend !== null && h.M.S.phase === 'done', 10000));
        assert.equal(atFirstSend, 400, 'the switched-off rows were closed before the first send, not walked one at a time');
        assert.equal(h.row(run, off[399]).skipped_reason, 'disabled');
      });
    } finally { forgetOff(off); }
  });

  testAsync('contacts switched off mid-run are swept together the first time the loop meets one, in one log line', async () => {
    const off = offPhones(46501, 300);
    try {
      await withLoop(async u => {
        if (String(u).endsWith('/messages')) {
          if (!M.contacts.isDisabled(off[0])) for (const ph of off) M.contacts.disable(ph, 'opt_out');
          return graphOk(`wamid.a10.mid.${Math.random()}`);
        }
        return { ok: true, headers: new Map(), json: async () => ({}) };
      }, async h => {
        const run = h.stage([{ dialStr: '919000045998', name: 'Marco' }, ...off.map(dialStr => ({ dialStr, name: 'Sarah' }))], 'a10-mid');
        h.M.S.currentRunId = run;
        h.M.S.logs = [];   // what /start does; the log is capped at 500, so a full one cannot be sliced from its end
        h.start();
        assert.ok(await h.until(() => h.M.S.phase === 'done', 10000));
        const lines = h.M.S.logs.filter(l => /disabled|switched off/i.test(l.msg));
        assert.ok(lines.length <= 2, `one sweep, not ${lines.length} per-contact lines (each also cost a progress query, a save and a broadcast, with no yield)`);
        assert.ok(off.every(ph => h.row(run, ph).skipped_reason === 'disabled'));
      });
    } finally { forgetOff(off); }
  });

  // ── Marketing Messages API: on for a fresh install, kept for an existing one ──
  test('a fresh install ships with the Marketing Messages API switched on', () => {
    const id = require.resolve('./src/state');
    const held = require.cache[id];
    delete require.cache[id];
    const fresh = require('./src/state').S;
    require.cache[id] = held;
    assert.equal(fresh.config.mmLite, true, 'marketing on plain /messages ends on 13 Oct 2027, and Meta falls back by itself until onboarding');
  });

  test('loadCampaign keeps an existing install\'s routing: a saved false stays false, and a config from before the switch reads off', () => {
    const before = fss.existsSync(filesS.campaign) ? fss.readFileSync(filesS.campaign) : null;
    const saved = { mm: M.S.config.mmLite, run: M.S.currentRunId, phase: M.S.phase, reason: M.S.pauseReason };
    try {
      for (const [file, want, why] of [
        [{ config: { mmLite: false } }, false, 'an operator who turned it off keeps it off'],
        [{ config: { delaySec: 2 } }, false, 'a config saved before the switch existed is an existing install: its sends do not move endpoint on an upgrade'],
        [{ config: { mmLite: true } }, true, 'and a saved on stays on'],
        [{}, true, 'no settings saved at all is a fresh install, which takes the new default'],
      ]) {
        M.S.config.mmLite = true;
        fss.writeFileSync(filesS.campaign, JSON.stringify(file));
        M.loadCampaign();
        assert.equal(M.S.config.mmLite, want, why);
      }
    } finally {
      if (before) fss.writeFileSync(filesS.campaign, before); else fss.rmSync(filesS.campaign, { force: true });
      Object.assign(M.S, { currentRunId: saved.run, phase: saved.phase, pauseReason: saved.reason });
      M.S.config.mmLite = saved.mm;
    }
  });

  test('Settings dates the end of marketing on plain /messages while the switch is off, and 131063 names the switch by its label', () => {
    const jsx = fss.readFileSync(require('path').join(__dirname, 'public/views/settings.jsx'), 'utf8');
    assert.match(jsx, /!ss\.config\?\.mmLite[\s\S]{0,400}13 Oct 2027/, 'the notice shows only while it is off, with the date');
    assert.match(M.META_ERRORS[131063][1], /"Marketing Messages API"/, 'the fix names the switch as the screen labels it');
  });
}

// ── Campaign retries: honest status, real dates, final Stop ────────────────────
// docs: the 2026-10 design. The owner read "next attempt 01:55 pm" — which meant
// TOMORROW — as an overdue retry, pressed Stop to unstick it, and 72 people sat
// on the screen as "retrying" for a month. Every test below is one of the ways
// the screen could tell that story badly.
console.log('\ncampaign retries — dates, Stop, Reset, the finish');
{
  const M = require('./server');
  // A fixed instant: Wed 21 Oct 2026, 13:55 IST = 08:25 UTC.
  const WED_1355 = Date.UTC(2026, 9, 21, 8, 25);

  test('every server-side time carries an absolute IST date, never a relative word', () => {
    assert.equal(M.istDateTime(WED_1355), 'Wed 21 Oct, 1:55 pm',
      'a retry a day out must say WHICH day — a bare "01:55 pm" that meant tomorrow read as overdue, and the owner pressed Stop');
    assert.equal(M.istDateTime(Date.UTC(2026, 9, 21, 18, 35)), 'Thu 22 Oct, 12:05 am',
      'IST crosses midnight five and a half hours before UTC does — the date is IST\'s, not the server\'s');
    assert.equal(M.istDateTime(Date.UTC(2026, 9, 21, 6, 30)), 'Wed 21 Oct, 12:00 pm', 'noon is pm');
    assert.doesNotMatch(M.istDateTime(Date.now() + 3600000), /today|tomorrow/i,
      'these strings are stored and logged, and a relative word is wrong the moment the clock crosses midnight');
  });

  test('the server date does not depend on the host\'s time zone', () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = 'America/Los_Angeles';
      assert.equal(M.istDateTime(WED_1355), 'Wed 21 Oct, 1:55 pm',
        'a host in another zone must still name the IST moment the operator lives in');
    } finally { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; }
  });
}

// ── Stop is final; Reset leaves no phantom ────────────────────────────────────
console.log('\ncampaign retries — Stop and Reset close the queue');
{
  const M = require('./server');
  const { S, flags } = M;
  let seq = 0;
  const phones = n => Array.from({ length: n }, () => `91900004${String(++seq).padStart(4, '0')}`);
  const sumF = f => f.delivered + f.sent + f.pending + f.retrying + f.stopped
                  + f.failed + f.unreachable + f.optedOut;
  const rowOf = (run, phone) => M.db.prepare('SELECT * FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, phone);
  // A run the loop has walked, without the loop: one accepted, one on the
  // ladder, the rest untried. `phase` is what the process would be saying.
  const walkedRun = (label, n = 4) => {
    const p = phones(n);
    const run = M.startRun(label);
    M.buildRun(run, p.map(dialStr => ({ dialStr, name: 'Asha' })));
    M.recordRecipientSent(run, p[0], `wamid.${label}.0`);
    M.db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES (?, ?, 'out', 'template', 'hi', ?, 'accepted', ?)")
      .run(`wamid.${label}.0`, p[0], Date.now(), run);
    M.recordRecipientRetry(run, p[1], 131049, Date.now() + 86400000);
    return { run, p };
  };
  // Routes write S, the flags and campaign.json; every test here puts them back.
  const keep = async fn => {
    const saved = { phase: S.phase, run: S.currentRunId, reason: S.pauseReason,
                    stop: flags.stopFlag, pause: flags.pauseFlag, running: flags.running, logs: S.logs };
    try { await fn(); }
    finally {
      Object.assign(S, { phase: saved.phase, currentRunId: saved.run, pauseReason: saved.reason, logs: saved.logs });
      Object.assign(flags, { stopFlag: saved.stop, pauseFlag: saved.pause, running: saved.running });
    }
  };

  // Edge case 1, both halves. The route closes the queue without waiting for
  // the loop, so the send already on the wire has to settle its own row.
  testAsync('Stop with a send in flight: a success is recorded as sent, the rest are stopped', async () => {
    let run, p;
    await withLoop(async () => { await callRoute('post', '/stop'); return graphOk('wamid.stopfly.ok'); }, async h => {
      p = phones(2);
      run = h.stage(p.map(dialStr => ({ dialStr, name: 'Rahul' })), 'stop-in-flight-ok');
      h.start();
      await h.until(() => !h.M.flags.running);
      assert.equal(h.row(run, p[0]).wamid, 'wamid.stopfly.ok', 'a message that went out went out — truth beats the close-out');
      assert.equal(h.row(run, p[0]).skipped_reason, null, 'and it is a sent row, not a stopped one');
      assert.equal(h.row(run, p[1]).skipped_reason, 'stopped', 'the contact nobody reached is closed out, not left pending');
      const f = M.funnelForRun(run);
      assert.deepEqual([f.sent, f.stopped, f.pending, f.retrying], [1, 1, 0, 0]);
      assert.equal(sumF(f), f.total, 'and the funnel still sums to the list');
    });
  });

  testAsync('Stop with a send in flight: a retryable failure is stopped with its code, never put back on the ladder', async () => {
    await withLoop(async () => {
      await callRoute('post', '/stop');
      return graphErr({ code: 131049, message: 'per-user marketing limit' });
    }, async h => {
      const p = phones(2);
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Marco' })), 'stop-in-flight-fail');
      h.start();
      await h.until(() => !h.M.flags.running);
      const r = h.row(run, p[0]);
      assert.equal(r.skipped_reason, 'stopped', 'a Stop is final — "retry" here is how a stopped person comes back');
      assert.equal(r.error_code, 131049, 'and the report can still say what Meta answered');
      assert.equal(r.retry_after, null, 'no deadline nothing will ever act on');
      assert.equal(r.attempts, 1, 'for a stopped row the count is the tries actually made — one');
      assert.equal(M.nextRetryForRun(run), null, 'nothing on this run waits for anything');
    });
  });

  testAsync('Stop with a send in flight: a final answer about the number is still recorded as itself', async () => {
    await withLoop(async () => {
      await callRoute('post', '/stop');
      return graphErr({ code: 131026, message: 'undeliverable' });
    }, async h => {
      const p = phones(1);
      const run = h.stage(p.map(dialStr => ({ dialStr, name: 'Sarah' })), 'stop-in-flight-dead');
      h.start();
      await h.until(() => !h.M.flags.running);
      assert.equal(M.funnelForRun(run).unreachable, 1,
        'that Meta could not deliver is the truth about them whether or not the operator had stopped');
    });
  });

  // Edge case 2.
  testAsync('a late failure webhook on a stopped run touches nothing and reopens nothing', async () => {
    await keep(async () => {
      const { run, p } = walkedRun('late-webhook');
      S.phase = 'waiting';
      await callRoute('post', '/stop');
      flags.stopFlag = false;              // no loop here to consume it
      const failure = M.applyStatus({ id: 'wamid.late-webhook.0', status: 'failed', errors: [{ code: 131049, title: 'capped' }] });
      assert.ok(failure, 'the failure is still recorded on the message row');
      assert.equal(M.handleDeliveryFailure(failure), 'stopped', 'a new outcome, asked before the queue is touched');
      assert.equal(rowOf(run, p[0]).wamid, 'wamid.late-webhook.0', 'the queue row keeps its stamp');
      assert.equal(M.runDetail(run).status, 'completed', 'the owner asked for a stopped run to read Completed');
      await new Promise(r => setTimeout(r, 50));
      assert.equal(flags.running, false, 'and no webhook restarts a campaign the operator ended');
    });
  });

  // Edge case 3.
  testAsync('a second Stop moves no stamp, and a Stop on a finished run ends it too', async () => {
    await keep(async () => {
      const { run } = walkedRun('stop-twice');
      S.phase = 'waiting';
      const first = await callRoute('post', '/stop');
      assert.equal(first.closed, 3, 'the retry and the two untried contacts');
      const stamp = M.runStopped(run);
      assert.ok(stamp, 'the first Stop is recorded');
      flags.stopFlag = false;
      await new Promise(r => setTimeout(r, 5));
      const second = await callRoute('post', '/stop');
      assert.equal(second.closed, 0);
      assert.deepEqual(M.runStopped(run), stamp, 'the history line names the FIRST Stop, not the last click');
      flags.stopFlag = false;

      const done = M.startRun('stop-finished');
      const q = phones(1);
      M.buildRun(done, [{ dialStr: q[0], name: 'Asha' }]);
      M.recordRecipientSent(done, q[0], 'wamid.stop-finished');
      S.phase = 'done';
      const r = await callRoute('post', '/stop');
      assert.equal(r.closed, 0, 'nobody was waiting');
      assert.ok(M.runStopped(done),
        'Stop means "end it": unstamped, a restart forgets the in-memory stop flag and a late 131049 requeues the contact onto a queue nothing walks');
      flags.stopFlag = false;              // what a restart leaves
      M.db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES ('wamid.stop-finished', ?, 'out', 'template', 'hi', ?, 'accepted', ?)")
        .run(q[0], Date.now(), done);
      const failure = M.applyStatus({ id: 'wamid.stop-finished', status: 'failed', errors: [{ code: 131049, title: 'capped' }] });
      assert.equal(M.handleDeliveryFailure(failure), 'stopped', 'and the late refusal is not a retry');
      assert.equal(M.progressForRun(done).retrying, 0);
    });
  });

  // Edge case 4.
  testAsync('Stop while crash-parked closes the run out', async () => {
    await keep(async () => {
      const { run } = walkedRun('crash-parked');
      Object.assign(S, { phase: 'paused', pauseReason: 'The send loop stopped on an error — boom.' });
      flags.pauseFlag = true; flags.running = false;   // parked, no loop behind it
      await callRoute('post', '/stop');
      const prog = M.progressForRun(run);
      assert.equal(prog.pending, 0, 'nobody is left waiting for a loop that is not there');
      assert.equal(prog.stopped, 3);
      assert.equal(M.runDetail(run).status, 'completed');
    });
  });

  // Edge case 5, first half.
  testAsync('Reset mid-campaign closes the run out as "Reset"', async () => {
    await keep(async () => {
      const { run } = walkedRun('reset-mid');
      S.phase = 'running';
      await callRoute('post', '/reset');
      assert.equal(S.currentRunId, null);
      assert.equal(M.progressForRun(run).stopped, 3, 'Reset ends the campaign as surely as Stop does');
      assert.equal(M.runStopped(run).note, 'Reset', 'and History says which button did it');
      assert.equal(M.strandedWork().runs.some(r => r.id === run), false,
        'and nothing is stranded "mid-retry" behind it — the banner was for people still owed a message');
    });
  });

  // Edge case 5, second half: the phantom "festival" run.
  testAsync('Reset on a list that was never started leaves no phantom run', async () => {
    await keep(async () => {
      const p = phones(3);
      const run = M.startRun('never-started');
      M.buildRun(run, p.map(dialStr => ({ dialStr, name: 'Rahul' })));
      S.phase = 'idle';
      // What the banner counted while this list was the current one — it is
      // nobody's leftover yet. After the Reset it must still count the same.
      const before = M.strandedWork(run).contacts;
      await callRoute('post', '/reset');
      assert.equal(M.progressForRun(run).total, 0, 'its queue rows are gone, exactly as re-staging discards them');
      assert.ok(M.runExists(run), 'the run row stays, so its id is never handed to a different campaign');
      assert.equal(M.listRuns().some(r => r.id === run), false, 'and it is not in History — it never ran');
      assert.equal(M.strandedWork(null).contacts, before,
        'the "never reached" banner must not count people who were never in a campaign');
      assert.equal(M.runStopped(run), null, 'nothing was stopped, because nothing had started');
    });
  });

  // Edge case 6.
  testAsync('Start after Stop is refused with the stop sentence, and nothing is sent', async () => {
    await keep(async () => {
      const savedFetch = global.fetch;
      let calls = 0;
      global.fetch = async () => { calls++; throw new Error('nothing may be sent'); };
      try {
        walkedRun('start-after-stop');
        S.phase = 'waiting';
        await callRoute('post', '/stop');
        flags.stopFlag = false;
        const r = await callRoute('post', '/start');
        assert.equal(r.ok, false);
        assert.match(r.error, /^This campaign was stopped on \w{3} \d{1,2} \w{3}, \d{1,2}:\d{2} [ap]m — a stopped campaign does not continue\. Upload a list to start a new one\.$/,
          'Pause is "carry on later"; Start must not be a way round a Stop');
        assert.equal(calls, 0, 'refused before any call to Meta');
        assert.equal(flags.running, false);
      } finally { global.fetch = savedFetch; }
    });
  });

  // Edge case 7.
  testAsync('a restart after Stop stays idle, and the closed rows stay closed', async () => {
    await keep(async () => {
      const fs = require('node:fs');
      const cfile = require('./src/config').FILES.campaign;
      const prev = fs.existsSync(cfile) ? fs.readFileSync(cfile) : null;
      try {
        const { run } = walkedRun('restart-after-stop');
        S.phase = 'waiting';
        await callRoute('post', '/stop');
        flags.stopFlag = false;
        // The worst case: the Stop's own campaign.json write never landed, and
        // the file still says the run was parked by the loop.
        fs.writeFileSync(cfile, JSON.stringify({ phase: 'paused', pauseReason: 'Quiet hours — resumes soon.',
                                                 currentRunId: run, config: S.config }));
        M.resumeIfInterrupted({ graceMs: 20 });
        await new Promise(r => setTimeout(r, 120));
        assert.equal(flags.running, false, 'a restart never undoes a Stop');
        assert.equal(S.phase, 'idle');
        assert.equal(M.progressForRun(run).pending, 0, 'and the closed rows stay closed');
      } finally { if (prev) fs.writeFileSync(cfile, prev); else fs.rmSync(cfile, { force: true }); }
    });
  });

  // Edge cases 9 and 10.
  test('a stopped run\'s funnel sums to the list, and its list matches its counts', () => {
    const { run, p } = walkedRun('stopped-funnel', 5);
    M.recordRecipientSkipped(run, p[2], 'failed', 130472);
    const before = M.progressForRun(run).attempted;
    M.closeOutRun(run, { stamp: true });
    const f = M.funnelForRun(run);
    assert.equal(f.stopped, 3, 'the retry and the two never tried');
    assert.equal(sumF(f), f.total, 'every contact in exactly one bucket — stopped included');
    const counted = {};
    for (const r of M.recipientsForRun(run)) counted[r.bucket] = (counted[r.bucket] || 0) + 1;
    for (const k of ['delivered', 'sent', 'pending', 'retrying', 'stopped', 'failed', 'unreachable', 'optedOut']) {
      assert.equal(counted[k] || 0, f[k], `the "${k}" list has ${counted[k] || 0} contacts but the card says ${f[k]}`);
    }
    const after = M.progressForRun(run);
    assert.equal(after.attempted, before,
      'Stop must not jump the bar to 100% — the people it closed out without ever trying were never attempted');
    assert.equal(after.pending, 0, 'and they are resolved, so nothing is pending');
    assert.equal(M.billableForRun(run), 1, 'only the message that went out is billable');
  });
}

// ── Who is it waiting on, and until when ───────────────────────────────────────
console.log('\ncampaign retries — the finish, the try count, the blocker');
{
  const M = require('./server');
  const { S, flags } = M;
  const HOUR = 3600000;
  let seq = 0;
  const phone = () => `91900005${String(++seq).padStart(4, '0')}`;
  // Tue 20 Oct 2026, 14:00 IST.
  const TUE_1400 = Date.UTC(2026, 9, 20, 8, 30);

  // Edge case 11, first half: the ladder is arithmetic.
  test('the finish estimate walks a 131049 row\'s remaining rungs', () => {
    // Retried once already (rung 1), next try due Tue 14:00. If Meta refuses it
    // and the next, the last of its four tries is two rungs — 48 hours — on.
    const row = { retry_after: TUE_1400, attempts: 1, ladder_code: 131049, ladder_attempts: 1 };
    assert.equal(M.lastTryIfRefused(row), TUE_1400 + 48 * HOUR,
      'two more day-spaced rungs after this one — "done by about Thu, 2 pm"');
    assert.equal(M.lastTryIfRefused({ ...row, ladder_attempts: 3, attempts: 3 }), TUE_1400,
      'on its last rung, the deadline IS the last try');
    assert.equal(M.lastTryIfRefused({ ...row, ladder_code: -1, ladder_attempts: 2, attempts: 10 }), TUE_1400 + 3 * HOUR,
      'the total ceiling binds before a five-rung ladder runs out — only one more rung fits under eleven');
  });

  // Edge case 11, second half.
  test('a projected rung landing in the night is pushed to 05:00, as the writer would push it', () => {
    // 23:30 IST tonight. The next rung, 24 h on, is 23:30 tomorrow — quiet
    // hours — and the scheduler would store 05:00 the morning after.
    const late = Date.UTC(2026, 9, 20, 18, 0);
    const row = { retry_after: late, attempts: 2, ladder_code: 131049, ladder_attempts: 2 };
    assert.equal(M.istDateTime(M.lastTryIfRefused(row, M.deferPastQuietHours)), 'Thu 22 Oct, 5:00 am',
      'the estimate must land where the deadline writer would, or the screen promises a night send');
  });

  // D6: try N of M, from the code's own ladder.
  test('a waiting contact reads "try N of M" on its own ladder, never past the end', () => {
    assert.deepEqual(M.retryPosition({ ladder_code: 131049, ladder_attempts: 1, attempts: 1 }), { n: 2, of: 4, overall: 2 });
    assert.deepEqual(M.retryPosition({ ladder_code: 131049, ladder_attempts: 1, attempts: 4 }), { n: 2, of: 4, overall: 5 },
      'three network blips then 131049 is try 2 of 4 — the overall five rides beside it, and "Try 5 of 4" is never printed');
    assert.equal(M.retryReason(131049), "Meta's per-person marketing limit");
    const run = M.startRun('try-n-of-m');
    const p = phone();
    M.buildRun(run, [{ dialStr: p, name: 'Asha' }]);
    M.recordRecipientRetry(run, p, 131049, Date.now() + HOUR);
    const r = M.recipientsForRun(run)[0];
    assert.deepEqual(r.retry, { n: 2, of: 4, overall: 2, reason: "Meta's per-person marketing limit" },
      'each row carries its position from the server, which knows the ladders — the browser does not');
  });

  test('the finish waits for the first pass, then names the latest last try', () => {
    const run = M.startRun('finish-first-pass');
    const [a, b, c] = [phone(), phone(), phone()];
    M.buildRun(run, [a, b, c].map(dialStr => ({ dialStr, name: 'Rahul' })));
    M.recordRecipientRetry(run, a, 131049, TUE_1400);
    assert.equal(M.finishEstimate(run), null,
      'before everyone has had a first try the finish depends on pacing and caps — no number beats a number that moves every send');
    M.recordRecipientSent(run, b, 'wamid.finish.b');
    M.recordRecipientRetry(run, c, -1, TUE_1400 + HOUR);
    const fin = M.finishEstimate(run);
    assert.equal(fin.count, 2);
    assert.equal(fin.at, Math.max(TUE_1400 + 48 * HOUR, TUE_1400 + HOUR + 12 * HOUR),
      'the latest of the two ladders — 131049\'s day-spaced rungs outlast the network ladder');
    const plan = M.db.prepare('EXPLAIN QUERY PLAN ' + M.WAITING_ROWS_SQL).all(run).map(x => x.detail).join(' | ');
    assert.match(plan, /idx_run_recipients_retry/,
      'asked on every broadcast while a run waits — it must read only the parked rows');
  });

  // Edge case 13.
  test('the blocker while waiting names the finish and what Stop costs', () => {
    const saved = { phase: S.phase, run: S.currentRunId };
    try {
      const run = M.startRun('promo_a');
      const ps = [phone(), phone(), phone()];
      M.buildRun(run, ps.map(dialStr => ({ dialStr, name: 'Marco' })));
      M.recordRecipientSent(run, ps[0], 'wamid.blocker.0');
      M.recordRecipientRetry(run, ps[1], 131049, TUE_1400);
      M.recordRecipientRetry(run, ps[2], 131049, TUE_1400);
      S.phase = 'waiting';
      const msg = M.campaignBlocker();
      const fin = M.finishEstimate(run);
      assert.equal(msg, `promo_a is waiting to retry 2 people until about ${M.istDateTime(fin.at)}. `
        + 'Stop it to start a new campaign — those 2 will not be messaged.',
        '"Stop it, or let it finish" with no date is the sentence that had the owner stop a campaign three days from done');
      assert.doesNotMatch(msg, /today|tomorrow/i, 'it is also what /upload-csv answers with, read at any hour');
    } finally { S.phase = saved.phase; S.currentRunId = saved.run; }
  });

  testAsync('the skip report says try N of M, when, and why — with the date', async () => {
    const saved = { phase: S.phase, run: S.currentRunId };
    try {
      const run = M.startRun('skips-detail');
      const p = phone();
      M.buildRun(run, [{ dialStr: p, name: 'Sarah' }]);
      M.recordRecipientRetry(run, p, 131049, TUE_1400);
      S.phase = 'waiting';
      const body = await callRoute('get', '/campaign/skips');
      const row = body.groups.waiting[0];
      assert.match(row.detail, /^Try 2 of 4 · next Tue 20 Oct, 2:00 pm · Meta's per-person marketing limit\. /,
        'the skip report is read days later — the next try has to carry its date');
    } finally { Object.assign(S, { phase: saved.phase, currentRunId: saved.run }); }
  });
}

// ── History records what was actually sent ────────────────────────────────────
console.log('\ncampaign retries — History records what was sent');
{
  const M = require('./server');
  const { S, flags } = M;
  const { CFG: CFGh } = require('./src/config');
  let seq = 0;
  const phone = () => `91900006${String(++seq).padStart(4, '0')}`;
  const tmpl = (name, text) => ({ ok: true, json: async () => ({ data: [{
    name, status: 'APPROVED', category: 'MARKETING', language: 'en',
    components: [{ type: 'BODY', text }] }] }) });
  const account = () => ({ ok: true, json: async () => ({ quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K' }) });

  // Edge case 8. The upload is when the queue is staged; the Start is when the
  // campaign decides what it is — the second campaign was in History as "promo_a".
  testAsync('the first Start re-stamps the run with the template it actually sends', async () => {
    await withLoop(async url => {
      if (String(url).includes('/message_templates')) return tmpl('dussehra', 'Happy Dussehra, {{1}}!');
      if (String(url).endsWith('/messages')) return graphOk('wamid.restamp.1');
      return account();
    }, async h => {
      CFGh.wabaId = 'test-waba';
      S.config.templateName = 'template_1';          // selected when the CSV went up
      S.config.templateBody = 'the wrong body';
      const run = h.stage([{ dialStr: phone(), name: 'Asha' }], 'template_1');
      M.db.prepare('UPDATE campaign_runs SET started_at = 1000 WHERE id = ?').run(run);
      S.config.templateName = 'dussehra';            // then changed, then Start
      S.config.templateLanguage = 'en';
      S.config.paramValues = [{ source: 'name', value: '' }];
      S.phase = 'idle';
      const before = Date.now();
      const r = await callRoute('post', '/start');
      assert.equal(r.ok, true, r.error);
      const d = M.runDetail(run);
      assert.equal(d.label, 'dussehra', 'History names the template that was sent, not the one picked at upload');
      assert.equal(d.body, 'Happy Dussehra, {{1}}!', 'and the body Meta approved for it');
      assert.equal(d.language, 'en');
      assert.ok(d.startedAt >= before, '"Started" is when it started, not when the list was uploaded');
      await h.until(() => h.row(run, M.recipientsForRun(run)[0].phone).wamid);
      // Once walked, nothing rewrites the record of what went out.
      S.config.templateName = 'something_else';
      assert.equal(M.restampRun(run), false);
      assert.equal(M.runDetail(run).label, 'dussehra');
    });
  });

  test('a list staged from the server keeps saying so after the re-stamp', () => {
    const saved = { name: S.config.templateName, run: S.currentRunId };
    try {
      S.config.templateName = 'promo_a';
      // What /upload-from-contacts stages (stageRun's own label), without its
      // discard of whatever run is current in the suite at this moment.
      const run = M.startRun('promo_a (server list)');
      M.buildRun(run, [{ dialStr: phone(), name: 'Rahul' }]);
      S.config.templateName = 'catalogue';
      M.restampRun(run);
      assert.equal(M.runDetail(run).label, 'catalogue (server list)');
    } finally { S.config.templateName = saved.name; S.currentRunId = saved.run; }
  });

  test('every template send records its file, and History counts people per file', () => {
    const up = M.saveUpload({ buffer: Buffer.from('%PDF-1.4 catalogue ' + Date.now()), originalname: 'Catalogue.pdf', mimetype: 'application/pdf' });
    assert.equal(up.ok, true, up.error);
    const run = M.startRun('catalogue');
    const p = [phone(), phone(), phone()];
    M.buildRun(run, p.map(dialStr => ({ dialStr, name: 'Marco' })));
    p.forEach((ph, i) => {
      M.recordRecipientSent(run, ph, `wamid.files.${i}`);
      M.recordOutbound({ wamid: `wamid.files.${i}`, waId: ph, name: 'Marco', body: 'x', runId: run, assetId: up.asset.id });
    });
    M.applyStatus({ id: 'wamid.files.2', status: 'failed', errors: [{ code: 131026, title: 'x' }] });
    // A test send on the same run is not someone on the list.
    M.recordOutbound({ wamid: 'wamid.files.test', waId: phone(), name: 'Me', body: 'x', runId: run, assetId: up.asset.id });
    const files = M.runDetail(run).files;
    assert.deepEqual(files.map(f => [f.filename, f.people]), [['Catalogue.pdf', 2]],
      'two people on the list got it — the refusal and the test send are not "sent"');
  });

  testAsync('the attachment is locked while a campaign is active, before anything is written', async () => {
    const saved = { phase: S.phase, header: S.config.headerAssetId, delay: S.config.delaySec };
    try {
      const up = M.saveUpload({ buffer: Buffer.from('%PDF-1.4 locked ' + Date.now()), originalname: 'price-list.pdf', mimetype: 'application/pdf' });
      S.config.headerAssetId = up.asset.id;
      S.phase = 'paused';                              // a paused campaign resumes with whatever is picked
      const r = await callRoute('post', '/config', { headerAssetId: null, delaySec: 9 }, './src/routes/settings');
      assert.deepEqual(r, { ok: false, error: 'A campaign is sending with “price-list.pdf” attached right now — stop it before changing the attachment.' });
      assert.equal(S.config.headerAssetId, up.asset.id, 'the file is unchanged');
      assert.equal(S.config.delaySec, saved.delay, 'and a refused request mutates nothing at all');
      const same = await callRoute('post', '/config', { headerAssetId: up.asset.id }, './src/routes/settings');
      assert.equal(same.ok, true, 're-sending the same pick is not a change');
      S.phase = 'idle';
      const free = await callRoute('post', '/config', { headerAssetId: null }, './src/routes/settings');
      assert.equal(free.ok, true, 'between campaigns the file is the operator\'s to change');
    } finally { Object.assign(S, { phase: saved.phase }); S.config.headerAssetId = saved.header; S.config.delaySec = saved.delay; }
  });
}

// ── Review fixes (2026-10-29) ───────────────────────────────────────────────────
console.log('\ncampaign retries — review fixes');
{
  const M = require('./server');
  const { S, flags } = M;
  let seq = 0;
  const phone = () => `91900007${String(++seq).padStart(4, '0')}`;
  const keep = async fn => {
    const saved = { phase: S.phase, run: S.currentRunId, reason: S.pauseReason, logs: S.logs,
                    stop: flags.stopFlag, pause: flags.pauseFlag, running: flags.running,
                    fmt: S.config.headerFormat, asset: S.config.headerAssetId, name: S.config.templateName };
    try { await fn(); }
    finally {
      // A loop a failing assertion left behind must not outlive the test.
      if (flags.running) {
        flags.stopFlag = true;
        const end = Date.now() + 3000;
        while (flags.running && Date.now() < end) await new Promise(r => setTimeout(r, 20));
      }
      Object.assign(S, { phase: saved.phase, currentRunId: saved.run, pauseReason: saved.reason, logs: saved.logs });
      Object.assign(flags, { stopFlag: saved.stop, pauseFlag: saved.pause, running: saved.running });
      Object.assign(S.config, { headerFormat: saved.fmt, headerAssetId: saved.asset, templateName: saved.name });
    }
  };

  // 1. Started, then Stopped before the first send: every row is 'stopped' and
  // the run is stamped, but nothing carries a wamid or attempted_at.
  testAsync('a run stopped before its first send is history, not a staged list to discard', async () => {
    await keep(async () => {
      const run = M.startRun('stopped-before-send');
      M.buildRun(run, [phone(), phone()].map(dialStr => ({ dialStr, name: 'Asha' })));
      S.phase = 'paused'; S.pauseReason = 'Night pause — sending resumes at 5:00 am.';
      await callRoute('post', '/stop');
      flags.stopFlag = false;
      assert.equal(M.discardUnstartedRun(run), false,
        'the next upload must not delete the record of a campaign the operator started and stopped');
      S.phase = 'idle';
      await callRoute('post', '/reset');
      flags.stopFlag = false;
      assert.equal(M.progressForRun(run).stopped, 2, 'nor may a Reset afterwards');
      assert.ok(M.listRuns().some(r => r.id === run), 'and History still lists it');
    });
  });

  // 2. The header file vanishing during /start's awaits.
  testAsync('/start refuses when the header file is deleted while it is checking with Meta', async () => {
    const savedFetch = global.fetch;
    await keep(async () => {
      const { CFG } = require('./src/config');
      CFG.wabaId = 'test-waba';
      const up = M.saveUpload({ buffer: Buffer.from('%PDF-1.4 vanishing ' + Date.now()), originalname: 'vanishing.pdf', mimetype: 'application/pdf' });
      M.saveTemplateRow({ name: 'doc_header', language: 'en', category: 'MARKETING', headerFormat: 'DOCUMENT',
                          headerAssetId: up.asset.id, bodyText: 'Hello', status: 'APPROVED' });
      S.config.templateName = 'doc_header'; S.config.templateLanguage = 'en';
      S.config.headerAssetId = up.asset.id; S.config.paramValues = [];
      let sends = 0;
      global.fetch = async url => {
        if (String(url).endsWith('/messages')) { sends++; return graphOk('wamid.vanish'); }
        if (String(url).includes('/message_templates')) return { ok: true, json: async () => ({ data: [{
          name: 'doc_header', status: 'APPROVED', category: 'MARKETING', language: 'en',
          components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hello' }] }] }) };
        // The account read is the last await: the file goes while it is out.
        M.deleteAsset(up.asset.id, { force: true });
        return { ok: true, json: async () => ({ quality_rating: 'GREEN' }) };
      };
      const run = M.startRun('vanishing-header');
      M.buildRun(run, [{ dialStr: phone(), name: 'Rahul' }]);
      S.phase = 'idle';
      const r = await callRoute('post', '/start');
      assert.equal(r.ok, false, 'a media-header template with no file fails at Meta for every contact');
      assert.match(r.error, /file/i, 'and the refusal names the file as the thing to fix');
      assert.equal(flags.running, false);
      assert.equal(sends, 0);
    });
    global.fetch = savedFetch;
  });

  // 3, first half.
  testAsync('Resume is refused on a stopped run', async () => {
    await keep(async () => {
      const run = M.startRun('resume-stopped');
      M.buildRun(run, [{ dialStr: phone(), name: 'Marco' }]);
      M.closeOutRun(run, { stamp: true });
      S.phase = 'paused'; S.pauseReason = M.USER_PAUSE;
      const r = await callRoute('post', '/resume');
      assert.equal(r.ok, false, 'Stop is final — Resume must not be a way round it');
      assert.match(r.error, /stopped on/);
      assert.equal(flags.running, false);
    });
  });

  // 3, second half — History stays honest about a Stop that closed nobody.
  test('History words a Stop that left nobody waiting as such', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'views', 'history.jsx'), 'utf8');
    assert.match(src, /after everyone had been tried — nobody was waiting/,
      'a stop line on a run Stop closed nobody on must not read as if people were cut off');
  });

  // 4.
  test('the restart log counts contacts attempted, not sent + skipped', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, 'src', 'services', 'campaign.js'), 'utf8');
    assert.doesNotMatch(src, /p\.sent \+ p\.skipped/,
      '"5/9 done" about a run where all nine were tried reads as the loop starting over — attempted is the one figure that cannot go down');
  });

  // 5. The browser's tries wording, evaluated from the fenced block in ui.jsx.
  test('a retrying row on a finished run says how many times it was tried, once included', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'ui.jsx'), 'utf8');
    const block = /\/\/ <funnel-tries>\n([\s\S]*?)\/\/ <\/funnel-tries>/.exec(src);
    assert.ok(block, 'ui.jsx keeps triesFor and triesLabel inside the <funnel-tries> fence');
    const { triesLabel } = new Function(`${block[1]}; return { triesLabel };`)();
    const row = attempts => ({ bucket: 'retrying', skipped_reason: 'retry', attempts });
    assert.equal(triesLabel(row(1), false), 'tried once', 'the once case dropped its count and read as never tried');
    assert.equal(triesLabel(row(2), false), 'tried 2×');
    assert.equal(triesLabel({ bucket: 'failed', attempts: 0 }, false), 'tried once · not retried');
  });

  // 6. The static 131049 sentence says "up to three more times" whatever rung.
  test('a waiting contact\'s explanation counts the tries actually left', () => {
    const run = M.startRun('tries-left');
    const p = phone();
    M.buildRun(run, [{ dialStr: p, name: 'Sarah' }]);
    M.recordRecipientRetry(run, p, 131049, Date.now() + 3600000);
    M.recordRecipientRetry(run, p, 131049, Date.now() + 3600000);   // now waiting for try 3 of 4
    const r = M.recipientsForRun(run)[0];
    assert.deepEqual([r.retry.n, r.retry.of], [3, 4]);
    assert.doesNotMatch(r.explanation, /three more times/, 'from try 3 on that sentence is false');
    assert.match(r.explanation, /1 more try/, 'one try is left after the next one');
    assert.match(M.retryExplanation({ ladder_code: 131049, ladder_attempts: 3, attempts: 3 }), /last try/);
  });
}

// ── Retry counts in Settings, and a 05:00–23:00 sending window ─────────────────
// Owner decisions (2026-10): ordinary failures retry every three hours, X times;
// 131049 once a day, its OWN count; 131048 unchanged; campaigns send only
// between 05:00 and 23:00 IST.
console.log('\nretry settings — configurable counts, the 05:00 window');
{
  const M = require('./server');
  const { S, flags } = M;
  const HOUR = 3600000;
  let seq = 0;
  const phone = () => `91900008${String(++seq).padStart(4, '0')}`;
  const settings = body => callRoute('post', '/config', body, './src/routes/settings');
  const withCounts = async (counts, fn) => {
    const saved = { d: S.config.retriesDefault, c: S.config.retries131049 };
    Object.assign(S.config, counts);
    try { return await fn(); } finally { S.config.retriesDefault = saved.d; S.config.retries131049 = saved.c; }
  };

  test('the app ships with five ordinary retries and three for 131049 — today\'s ladders', () => {
    const id = require.resolve('./src/state');
    const held = require.cache[id];
    delete require.cache[id];
    const fresh = require('./src/state').S;
    require.cache[id] = held;
    assert.equal(fresh.config.retriesDefault, 5, 'five three-hour rungs is how the app always shipped');
    assert.equal(fresh.config.retries131049, 3, 'and three day-spaced rungs for the per-person cap');
    assert.equal(M.maxRetriesTotal(), 11,
      'the derived ceiling is every ladder back to back (5 + 3 + 131048\'s 3), so no ladder is cut short whatever order codes arrive in');
  });

  testAsync('/api/config validates the retry counts strictly and refuses without writing anything', async () => {
    await withCounts({}, async () => {
      const before = { d: S.config.retriesDefault, c: S.config.retries131049, delay: S.config.delaySec };
      for (const bad of ['abc', 11, -1, 2.5, '3x', true]) {
        const r = await settings({ retriesDefault: bad, retries131049: 2, delaySec: 9 });
        assert.equal(r.ok, false, `${JSON.stringify(bad)} must be refused, never coerced into a number of paid sends`);
        assert.match(r.error, /whole number from 0 to 10/);
      }
      const r131049 = await settings({ retries131049: 12 });
      assert.match(r131049.error, /131049/, 'the refusal names which of the two settings is wrong');
      assert.deepEqual([S.config.retriesDefault, S.config.retries131049, S.config.delaySec], [before.d, before.c, before.delay],
        'a refused request mutates nothing at all');
      assert.equal((await settings({ retriesDefault: '0', retries131049: 10 })).ok, true, '0 and 10 are the two ends of the range');
      assert.deepEqual([S.config.retriesDefault, S.config.retries131049], [0, 10]);
      assert.equal((await settings({ retriesDefault: '' })).ok, false,
        'a blank retry field is refused — saving "no change" under a "Retries saved" flash is the app lying');
      assert.equal(S.config.retriesDefault, 0);
    });
  });

  testAsync('the retry counts persist in campaign.json and come back on boot', async () => {
    const fs = require('node:fs');
    const cfile = require('./src/config').FILES.campaign;
    const prev = fs.existsSync(cfile) ? fs.readFileSync(cfile) : null;
    const saved = { run: S.currentRunId, phase: S.phase };
    try {
      await withCounts({}, async () => {
        const run = M.startRun('persist-counts');
        M.buildRun(run, [{ dialStr: phone(), name: 'Asha' }]);
        assert.equal((await settings({ retriesDefault: 7, retries131049: 1 })).ok, true);
        const disk = JSON.parse(fs.readFileSync(cfile, 'utf8'));
        assert.deepEqual([disk.config.retriesDefault, disk.config.retries131049], [7, 1],
          'saved at once — a setting that only reached disk at the next campaign save would be lost by a restart in between');
        S.config.retriesDefault = 5; S.config.retries131049 = 3;
        M.loadCampaign();
        assert.deepEqual([S.config.retriesDefault, S.config.retries131049], [7, 1]);
      });
    } finally {
      if (prev) fs.writeFileSync(cfile, prev); else fs.rmSync(cfile, { force: true });
      Object.assign(S, { currentRunId: saved.run, phase: saved.phase });
    }
  });

  test('X = 0 never retries an ordinary failure; X = 10 is ten three-hour rungs, not cut short', () => {
    const zero = { retriesDefault: 0, retries131049: 3 };
    assert.deepEqual(M.backoffFor(-1, zero), []);
    assert.equal(M.ladderPosition({ attempts: 0, ladder_code: null, ladder_attempts: 0 }, -1, zero).exhausted, true,
      '0 means a network blip is reported, not retried');
    assert.equal(M.ladderPosition({ attempts: 0, ladder_code: null, ladder_attempts: 0 }, 131048, zero).exhausted, false,
      'the 131048 throttle is not one of the two settings and still walks its own ladder');
    const ten = { retriesDefault: 10, retries131049: 3 };
    const ladder = M.backoffFor(131000, ten);
    assert.equal(ladder.length, 10);
    assert.ok(ladder.every(ms => ms === 3 * HOUR), 'every three hours, as the owner asked');
    assert.equal(M.ladderPosition({ attempts: 9, ladder_code: 131000, ladder_attempts: 9 }, 131000, ten).exhausted, false,
      'a fixed total of 8 would have stopped this ladder at its ninth rung without saying so');
    assert.equal(M.ladderPosition({ attempts: 10, ladder_code: 131000, ladder_attempts: 10 }, 131000, ten).exhausted, true);
    // Still bounded: two codes taking turns cannot loop past both ladders.
    assert.equal(M.ladderPosition({ attempts: 16, ladder_code: 131049, ladder_attempts: 1 }, -1, ten).exhausted, true,
      'the total is derived from the counts — still a ceiling, so alternating codes end');
  });

  test('131049 keeps its own count, and its rungs stay a day apart whatever the count', () => {
    const counts = { retriesDefault: 2, retries131049: 6 };
    const cap = M.backoffFor(131049, counts);
    assert.equal(cap.length, 6, 'a separate setting from the ordinary retries');
    assert.ok(cap.every(ms => ms === 24 * HOUR),
      'Meta: wait at least 24 hours, and resends inside 24 hours can extend the block');
    assert.equal(M.backoffFor(-1, counts).length, 2, 'and the ordinary count does not follow it');
    assert.deepEqual(M.retryPosition({ ladder_code: 131049, ladder_attempts: 1, attempts: 1 }, counts), { n: 2, of: 7, overall: 2 },
      '"Try N of M" follows the configured count');
  });

  test('the finish estimate walks the configured counts', () => {
    const row = { retry_after: 0, attempts: 1, ladder_code: 131049, ladder_attempts: 1 };
    assert.equal(M.lastTryIfRefused(row, undefined, { retriesDefault: 5, retries131049: 5 }), 4 * 24 * HOUR,
      'five day-rungs, one used: four more days if Meta keeps refusing');
    assert.equal(M.lastTryIfRefused(row, undefined, { retriesDefault: 5, retries131049: 1 }), 0,
      'with a count of one, the try already due is the last');
  });

  // Edge case the owner named: lowering a count below a contact's rung.
  testAsync('changing counts mid-ladder applies from the next failure, at both entrances alike', async () => {
    const savedRun = S.currentRunId, savedPhase = S.phase;
    try {
      const run = M.startRun('mid-ladder');
      const [a, b] = [phone(), phone()];
      M.buildRun(run, [a, b].map(dialStr => ({ dialStr, name: 'Rahul' })));
      S.currentRunId = run; S.phase = 'idle';
      // Both on 131049's ladder, two rungs climbed.
      for (const p of [a, b]) {
        M.recordRecipientRetry(run, p, 131049, Date.now());
        M.recordRecipientRetry(run, p, 131049, Date.now());
      }
      const stored = M.recipientFor(run, a).retry_after;
      await withCounts({ retries131049: 2 }, async () => {
        assert.equal(M.recipientFor(run, a).retry_after, stored, 'a stored deadline is never rewritten by a settings change');
        // Send-time entrance.
        const row = M.recipientFor(run, a);
        assert.equal(M.scheduleRetry({ name: 'Rahul', dialStr: a }, row, { errorCode: 131049, error: 'capped' }, '[t]', run), false,
          'lowered below the rung, the next failure gives up — exhausted');
        // Webhook entrance, same rung, same counts.
        M.recordRecipientSent(run, b, 'wamid.midladder.b');
        M.db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES ('wamid.midladder.b', ?, 'out', 'template', 'x', ?, 'accepted', ?)")
          .run(b, Date.now(), run);
        const failure = M.applyStatus({ id: 'wamid.midladder.b', status: 'failed', errors: [{ code: 131049, title: 'x' }] });
        assert.equal(M.handleDeliveryFailure(failure), 'exhausted', 'and the webhook entrance agrees with it');
      });
      await withCounts({ retries131049: 5 }, async () => {
        const row = M.recipientFor(run, a);
        const before = Date.now();
        assert.equal(M.scheduleRetry({ name: 'Rahul', dialStr: a }, row, { errorCode: 131049, error: 'capped' }, '[t]', run), true,
          'raised, the same contact has rungs left');
        const after = M.recipientFor(run, a);
        assert.ok(after.retry_after >= before + 24 * HOUR - 1000, 'still a day apart');
        assert.equal(after.ladder_attempts, 3);
      });
    } finally { S.currentRunId = savedRun; S.phase = savedPhase; }
  });

  test('"Try N of M" never reads past its own end when a count is lowered', () => {
    const pos = M.retryPosition({ ladder_code: 131049, ladder_attempts: 3, attempts: 3 }, { retriesDefault: 5, retries131049: 1 });
    assert.deepEqual([pos.n, pos.of], [4, 4], 'the try they are waiting for is their last — not "Try 4 of 2"');
    assert.match(M.retryExplanation({ ladder_code: 131049, ladder_attempts: 3, attempts: 3 }, { retriesDefault: 5, retries131049: 1 }),
      /last try/);
  });

  // The loop's clock gate, with the real gate switched on for this one test and
  // the clock moved to 23:30 IST.
  testAsync('at night the loop parks until 05:00 and says so with the time', async () => {
    const { QUIET } = require('./src/config');
    const realNow = Date.now;
    const savedQuiet = QUIET.on;
    await withLoop(async () => graphOk('wamid.night.never'), async h => {
      const istNow = new Date(realNow() + 5.5 * HOUR);
      const tonight2330 = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(), 23, 30) - 5.5 * HOUR;
      const offset = tonight2330 - realNow();
      try {
        QUIET.on = true;
        Date.now = () => realNow() + offset;
        const p = phone();
        const run = h.stage([{ dialStr: p, name: 'Marco' }], 'night-pause');
        h.start();
        await h.until(() => S.phase === 'paused' && S.nightPauseUntil);
        const resume = tonight2330 + 5.5 * HOUR;               // 05:00 IST the next morning
        assert.equal(S.nightPauseUntil, resume, 'parked until 05:00, not 07:00 or 08:00');
        assert.equal(S.pauseReason,
          `Night pause — campaigns send only between 5:00 am and 11:00 pm IST. Sending resumes at ${M.istDateTime(resume)}.`,
          'a campaign that stops at 23:00 and says only "paused" reads as broken');
        assert.equal(M.buildState().nightPauseUntil, resume, 'and the screens get the instant, to say "tomorrow, 5:00 am"');
        assert.equal(h.row(run, p).attempted_at, null, 'nobody is sent to at 23:30');
      } finally { Date.now = realNow; QUIET.on = savedQuiet; }
    });
  });

  // No copy may keep the old window or the old fixed counts.
  test('no screen, README section or Meta explanation still says 07:00/08:00 or a fixed retry count', () => {
    const read = f => fsx.readFileSync(pathx.join(__dirname, f), 'utf8');
    const copy = ['README.md', 'public/ui.jsx', 'public/views/campaign.jsx', 'public/views/dashboard.jsx',
                  'public/views/history.jsx', 'public/views/settings.jsx'].map(f => [f, read(f)]);
    copy.push(['META_ERRORS', JSON.stringify(M.META_ERRORS)]);
    for (const [f, text] of copy) {
      for (const stale of [/0?7:00/, /0?8:00/, /five rungs/i, /six attempts/i, /three more (times|attempts)/i, /up to three days/i]) {
        assert.doesNotMatch(text, stale, `${f} still says ${stale} — the window is 05:00–23:00 and the counts are the operator's`);
      }
    }
  });
}

// ── Retry settings: review fixes ────────────────────────────────────────────────
console.log('\nretry settings — review fixes');
{
  const M = require('./server');
  const { S, flags } = M;
  const fs = require('node:fs');
  const cfile = require('./src/config').FILES.campaign;
  const settings = body => callRoute('post', '/config', body, './src/routes/settings');
  // A restart, as far as S.config is concerned: the shipped values back, then
  // whatever campaign.json says.
  const restart = () => {
    Object.assign(S.config, { retriesDefault: 5, retries131049: 3, delaySec: 2, dailyCap: 0 });
    M.loadCampaign();
  };
  const keepAll = async fn => {
    const prev = fs.existsSync(cfile) ? fs.readFileSync(cfile) : null;
    const saved = { cfg: { ...S.config }, run: S.currentRunId, phase: S.phase, reason: S.pauseReason,
                    logs: S.logs, failLog: S.failLog, stop: flags.stopFlag };
    try { await fn(); }
    finally {
      if (prev) fs.writeFileSync(cfile, prev); else fs.rmSync(cfile, { force: true });
      Object.assign(S.config, saved.cfg);
      Object.assign(S, { currentRunId: saved.run, phase: saved.phase, pauseReason: saved.reason,
                         logs: saved.logs, failLog: saved.failLog });
      flags.stopFlag = saved.stop;
    }
  };
  const mine = { retriesDefault: 7, retries131049: 1, delaySec: 4, dailyCap: 300 };
  const pick = () => ({ retriesDefault: S.config.retriesDefault, retries131049: S.config.retries131049,
                        delaySec: S.config.delaySec, dailyCap: S.config.dailyCap });

  testAsync('settings survive a restart on a fresh install with no campaign yet', async () => {
    await keepAll(async () => {
      S.currentRunId = null; S.phase = 'idle';
      fs.rmSync(cfile, { force: true });
      assert.equal((await settings(mine)).ok, true);
      restart();
      assert.deepEqual(pick(), mine,
        'an operator\'s settings are theirs whether or not a run is current — a restart must not put the shipped values back');
    });
  });

  testAsync('settings survive Reset, and a restart after it', async () => {
    await keepAll(async () => {
      const run = M.startRun('reset-keeps-settings');
      M.buildRun(run, [{ dialStr: '919000090001', name: 'Asha' }]);
      S.phase = 'idle';
      assert.equal((await settings(mine)).ok, true);
      await callRoute('post', '/reset');
      flags.stopFlag = false;
      assert.deepEqual(pick(), mine, 'Reset clears the campaign, not the operator\'s settings');
      restart();
      assert.deepEqual(pick(), mine, 'and campaign.json still carries them for the next boot');
    });
  });

  test('the total ceiling cuts no ladder short, whatever order the codes arrive in', () => {
    const counts = { retriesDefault: 5, retries131049: 0 };
    // Three 131048 rungs used, then an ordinary failure.
    const row = { attempts: 3, ladder_code: 131000, ladder_attempts: 1 };
    assert.equal(M.ladderPosition(row, 131000, counts).exhausted, false);
    const pos = M.retryPosition(row, counts);
    assert.deepEqual([pos.n, pos.of], [2, 6], 'all five ordinary retries are still owed after the throttle — six tries in all');
    assert.doesNotMatch(M.retryExplanation(row, counts), /last try/, '"Try 2 of 6" and "this is the last try" cannot both be true');
    for (let made = 1, total = 3; made <= 5; made++, total++) {
      assert.equal(M.ladderPosition({ attempts: total, ladder_code: 131000, ladder_attempts: made }, 131000, counts).exhausted,
        made >= 5, `rung ${made} of 5`);
    }
  });

  test('"Try N of M" applies the same total ceiling as the decision', () => {
    const counts = { retriesDefault: 5, retries131049: 3 };
    const cap = M.maxRetriesTotal(counts);
    // A contact that has bounced between codes up to one short of the ceiling.
    const row = { attempts: cap - 1, ladder_code: 131049, ladder_attempts: 1 };
    const pos = M.retryPosition(row, counts);
    assert.equal(pos.of, pos.n + 1, 'one more try is all the ceiling allows, and M must say so');
    assert.equal(M.ladderPosition({ ...row, attempts: cap }, 131049, counts).exhausted, true);
    // Alternating codes at 5/3 still end, and at the derived ceiling.
    let r = { attempts: 0, ladder_code: null, ladder_attempts: 0 }, n = 0;
    for (const code of Array(40).fill([-1, 131049]).flat()) {
      if (M.ladderPosition(r, code, counts).exhausted) break;
      r = { attempts: r.attempts + 1, ladder_code: code,
            ladder_attempts: r.ladder_code === code ? r.ladder_attempts + 1 : 1 };
      n++;
    }
    assert.ok(n <= cap, 'alternating codes cannot loop past the ceiling');
  });

  testAsync('a blank or non-digit retry field is refused, not silently skipped', async () => {
    await keepAll(async () => {
      for (const bad of ['', '  ', null, '0x5', '1e1', [3], '3.0']) {
        const r = await settings({ retriesDefault: bad });
        assert.equal(r.ok, false, `${JSON.stringify(bad)} — "Retries saved" over an unchanged value is the app lying`);
        assert.match(r.error, /whole number from 0 to 10/);
      }
      assert.equal((await settings({ retries131049: '4' })).ok, true, 'a string of digits is fine — the form posts strings');
      assert.equal((await settings({ delaySec: 3 })).ok, true, 'and a request that does not send the field is not refused over it');
    });
  });

  test('a night pause shows Pause, never a Resume the server would refuse', () => {
    const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'views', 'campaign.jsx'), 'utf8');
    assert.match(src, /\{paused && !night && <Button size="sm" onClick=\{onResume\}>Resume<\/Button>\}/,
      'during a night pause the bar must not offer a Resume the server would refuse');
    assert.match(src, /\(!paused \|\| night \|\| ss\.pauseReason !== OPERATOR_PAUSE\)\s*&& <Button size="sm" variant="outline" onClick=\{onPause\}>Pause<\/Button>/,
      'Pause is offered at night (it holds the run past 05:00) and during any pause that is not the operator\'s, the one way to unlock the values');
  });

  testAsync('the restart grace window during the night is shown as a night pause', async () => {
    const { QUIET } = require('./src/config');
    const realNow = Date.now, savedQuiet = QUIET.on;
    await keepAll(async () => {
      const run = M.startRun('night-grace');
      M.buildRun(run, [{ dialStr: '919000090011', name: 'Rahul' }]);
      Object.assign(S, { phase: 'running', pauseReason: null });
      M.saveCampaignNow();
      const ist = new Date(realNow() + 5.5 * 3600000);
      const tonight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 23, 30) - 5.5 * 3600000;
      try {
        QUIET.on = true; Date.now = () => tonight;
        Object.assign(S, { phase: 'idle', currentRunId: null });
        M.resumeIfInterrupted({ graceMs: 60000 });
        assert.equal(S.nightPauseUntil, tonight + 5.5 * 3600000, 'the screens can say "resumes 5:00 am" from the first second');
        Object.assign(S, { phase: 'idle', pauseReason: null });   // the grace timer then sees nothing to resume
      } finally { Date.now = realNow; QUIET.on = savedQuiet; S.nightPauseUntil = null; }
    });
  });
}

// ── Frontend scripts share one global scope ──────────────────────────────────
console.log('\nfrontend — global scope');
test('no top-level name is declared in two frontend scripts', () => {
  // The views load as classic scripts in index.html order, so a later file's
  // top-level declaration silently replaces an earlier one. Two components both
  // named MediaPicker did exactly that: the inbox one overwrote the campaign
  // header picker, whose onPick then never fired — the operator uploaded and
  // selected a file and the template still submitted with no headerAssetId.
  const html  = fsx.readFileSync(pathx.join(__dirname, 'public', 'index.html'), 'utf8');
  const files = [...html.matchAll(/src="\/([^"]+\.jsx)"/g)].map(m => m[1]);
  assert.ok(files.length > 1, 'index.html should list the frontend scripts');
  const declaredIn = {};
  for (const f of files) {
    const src = fsx.readFileSync(pathx.join(__dirname, 'public', f), 'utf8');
    for (const m of src.matchAll(/^(?:async )?function ([A-Za-z_$][\w$]*)|^const ([A-Za-z_$][\w$]*) *=/gm)) {
      const name = m[1] || m[2];
      (declaredIn[name] ||= new Set()).add(f);
    }
  }
  const dupes = Object.entries(declaredIn).filter(([, set]) => set.size > 1);
  assert.deepEqual(dupes.map(([n, set]) => `${n} in ${[...set].join(', ')}`), [],
    'a name declared in two files means the later script silently replaces the earlier one');
});

// The browser's half of D4 (the 2026-10 retries design). ui.jsx is a classic
// script with JSX in it, so the date block is fenced with <ist-dates> markers
// and evaluated here as plain JS — the same text the browser runs.
test('the browser says today / tomorrow / a date, in IST, and agrees with the server', () => {
  const src = fsx.readFileSync(pathx.join(__dirname, 'public', 'ui.jsx'), 'utf8');
  const block = /\/\/ <ist-dates>\n([\s\S]*?)\/\/ <\/ist-dates>/.exec(src);
  assert.ok(block, 'ui.jsx must keep its date helpers inside the <ist-dates> fence this test reads');
  const { whenIST, stampIST } = new Function(`${block[1]}; return { whenIST, stampIST };`)();
  const { istDateTime } = require('./server');
  const at = Date.UTC(2026, 9, 21, 8, 25);                       // Wed 21 Oct, 1:55 pm IST
  for (const t of [at, Date.UTC(2026, 9, 21, 18, 35), Date.UTC(2027, 0, 1, 6, 30)]) {
    assert.equal(stampIST(t), istDateTime(t), 'the screen and the server must name a moment the same way');
  }
  // 23:50 IST on the 20th is 18:20 UTC — still the 20th in UTC, but in IST the
  // 21st 13:55 is "tomorrow", and 00:10 IST on the 21st is already "today".
  assert.equal(whenIST(at, Date.UTC(2026, 9, 20, 18, 20)), 'tomorrow, 1:55 pm',
    'a 131049 retry a day out has to say tomorrow — a bare time read as overdue, and the owner pressed Stop');
  assert.equal(whenIST(at, Date.UTC(2026, 9, 20, 18, 40)), 'today, 1:55 pm',
    'IST midnight is 18:30 UTC: ten minutes past it, the same instant is today');
  assert.equal(whenIST(at, Date.UTC(2026, 9, 18, 6, 0)), 'Wed 21 Oct, 1:55 pm', 'further out, the date itself');
  const saved = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    assert.equal(whenIST(at, Date.UTC(2026, 9, 21, 2, 0)), 'today, 1:55 pm',
      'a browser in another zone still shows IST — the zone the operator, the dealers and the server log live in');
  } finally { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; }
});

// The inbox's own plain logic, fenced like the dates it uses.
console.log('\nfrontend: the inbox');
{
  const read = f => fsx.readFileSync(pathx.join(__dirname, 'public', f), 'utf8');
  const fence = (f, name) => new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`).exec(read(f))[1];
  const logic = () => new Function(`${fence('ui.jsx', 'ist-dates')}${fence('views/inbox.jsx', 'reach')}; return { receiptOf, lookedAgain };`)();

  test('a message of ours says when it was sent, delivered and read, with the date where that is another day', () => {
    const at = Date.UTC(2026, 11, 23, 8, 35, 0, 400);   // Wed 23 Dec, 2:05 pm
    const { receiptOf } = logic();
    const says = (m, words, why) => assert.equal(receiptOf({ at, ...m }), words, why);
    says({ status: null }, 'Sent 2:05 pm');
    says({ status: 'accepted' }, 'Sent 2:05 pm');
    says({ status: 'delivered', deliveredAt: at + 60000 }, 'Sent 2:05 pm · Delivered 2:06 pm');
    says({ status: 'read', deliveredAt: at + 60000, readAt: at + 86400000 }, 'Sent 2:05 pm · Delivered 2:06 pm · Read Thu 24 Dec, 2:05 pm');
    says({ status: 'read', deliveredAt: at + 86400000, readAt: at + 86460000 }, 'Sent 2:05 pm · Delivered Thu 24 Dec, 2:05 pm · Read 2:06 pm');
    says({ status: 'delivered', deliveredAt: at - 1400 }, 'Sent 2:05 pm · Delivered 2:05 pm', 'Meta counts whole seconds by its own clock: never delivered a minute before it was sent');
    says({ status: 'delivered', deliveredAt: null }, 'Sent 2:05 pm · Delivered', 'a row from before the time was kept still says that it arrived');
  });

  test('a fresh look at the list of everyone keeps the rows further down, and starts over rather than leave people out', () => {
    const { lookedAgain } = logic();
    const p = (waId, lastAt, more) => ({ waId, lastAt, ...more });
    const cur = { people: [p('a', 50), p('b', 40), p('c', 30), p('d', 20)], left: 7, nextBefore: '20:d' };
    assert.equal(lookedAgain(null, cur), cur, 'the first look is the list');
    assert.deepEqual(lookedAgain(cur, { people: [p('c', 60), p('a', 50, { out: 'read' })], left: 9, nextBefore: '50:a' }),
      { people: [p('c', 60), p('a', 50, { out: 'read' }), p('b', 40), p('d', 20)], left: 7, nextBefore: '20:d' }, 'who got a new message moves up, once, and the place to go on from stays');
    const busy = { people: [p('x', 90), p('y', 80)], left: 40, nextBefore: '80:y' };
    assert.equal(lookedAgain(cur, busy), busy, 'more came in than the look covers: between y and a there are others');
    assert.equal(lookedAgain(cur, { ...busy, left: 0 }).people.length, 6, 'nobody else there, so nothing is missing');
  });

  test('the inbox starts on Everyone, and the choice Everyone, Replied or Unread is remembered in the browser', () => {
    const src = read('views/inbox.jsx');
    const start = new RegExp(`const \\[show, setShowNow\\] = useState\\((\\(\\) => \\{[\\s\\S]*?\\n  \\})\\);`).exec(src)[1];
    const opens = kept => new Function('localStorage', `return (${start})();`)({ getItem: key => (key === 'wa-inbox-list' ? kept : null) });
    assert.deepEqual([null, 'replied', 'unread', 'everyone', 'junk'].map(opens), ['everyone', 'replied', 'unread', 'everyone', 'everyone']);
    assert.match(src, /localStorage\.setItem\('wa-inbox-list', key\)/);
    assert.match(src, /\[\['everyone', 'Everyone'\], \['replied', 'Replied'\], \['unread', [^\]]*\]\]/, 'Everyone is the first of the three');
  });

  test('Everyone says how many people there are, also those further down that are not loaded yet', () => {
    const src = read('views/inbox.jsx');
    const count = /const people = (list \? [^;]+);/.exec(src)[1];
    const of = list => new Function('list', `return ${count};`)(list);
    assert.deepEqual([of(null), of({ people: [], left: 0 }), of({ people: [1, 2, 3], left: 0 }), of({ people: [1, 2, 3], left: 129 })], [0, 0, 3, 132]);
    assert.match(src, /\{num\(people\)\} \{people === 1 \? 'person' : 'people'\}, the newest message first/);
  });

  test('what the inbox asks for by itself is a poll, and a look at a chat every half minute marks nothing read', () => {
    const src = read('views/inbox.jsx');
    assert.match(src, /setInterval\(\(\) => \{ if \(!document\.hidden\) look\(api\.poll\); \}, 30000\)/, 'the list left open must not keep a forgotten tab signed in');
    assert.match(src, /setInterval\(\(\) => \{ if \(!document\.hidden\) refreshNewest\(true\); \}, 30000\)/);
    assert.match(src, /api\.poll\(`\/api\/inbox\/\$\{waId\}\?peek=1`\)/);
  });
}

// ── Forwarding to the mirror number ───────────────────────────────────────────
// Every inbound message is copied to one person's own WhatsApp, free, inside
// that person's 24-hour window. Driven through the real ingest path
// (processEnvelope), the real worker and a fake Graph, so the wiring is tested
// and not just the helpers.
console.log('\nforwarding');
{
  const F = require('./src/services/forward');
  const { processEnvelope } = require('./src/services/ingest');
  const fcrypto = require('crypto');
  const MIRROR = '919000000099', DEALER = '919000000001';
  let fseq = 0;
  const uid = p => `wamid.fwd.${p}.${Date.now()}.${++fseq}`;
  const tsOf = at => String(Math.floor(at / 1000));
  const envOf = (messages, name = 'Asha') => ({ object: 'whatsapp_business_account', entry: [{ changes: [{
    field: 'messages', value: { messages, contacts: messages.map(m => ({ wa_id: m.from, profile: { name } })) } }] }] });
  const statusEnv = statuses => ({ object: 'whatsapp_business_account', entry: [{ changes: [{
    field: 'messages', value: { statuses } }] }] });
  const txt = (from, body, at = Date.now()) => ({ id: uid('in'), from, timestamp: tsOf(at), type: 'text', text: { body } });
  const fresh = (cfg = {}) => {
    db.exec('DELETE FROM forwards; DELETE FROM forward_reminders;');
    db.prepare('DELETE FROM threads WHERE wa_id = ?').run(MIRROR);
    Object.assign(S.config, { forwardEnabled: true, forwardTo: MIRROR, forwardRemindMins: 120, forwardEnabledAt: 0 }, cfg);
    F.settingsChanged();
    F.PACE.gapMs = 0;
  };
  const off = () => Object.assign(S.config, { forwardEnabled: false, forwardTo: '', forwardRemindMins: 120 });
  // The mirror's window, set directly: opened `agoMs` ago.
  const openWindow = (agoMs = 60 * 1000) => {
    const at = Date.now() - agoMs;
    db.prepare(`INSERT INTO threads (wa_id, name, unread, last_inbound_at, last_at) VALUES (?, 'Naresh', 0, ?, ?)
      ON CONFLICT(wa_id) DO UPDATE SET last_inbound_at = excluded.last_inbound_at`).run(MIRROR, at, at);
  };
  const rowOf = wamid => db.prepare('SELECT * FROM forwards WHERE wamid = ?').get(wamid);
  const sha64 = b => fcrypto.createHash('sha256').update(b).digest('base64');

  // A fake Graph: /messages answers a fresh wamid unless onSend says otherwise,
  // /media answers an upload id, and the media GET + CDN hop serve `bytes`.
  const graph = (opts = {}) => {
    const sent = [], uploads = [];
    const real = global.fetch;
    global.fetch = async (url, o) => {
      url = String(url);
      if (url.startsWith('http://127.0.0.1')) return real(url, o);
      if (url.endsWith('/messages')) {
        const body = JSON.parse(o.body);
        sent.push(body);
        const r = opts.onSend?.(body, sent.length);
        if (r) return { ok: false, status: r.status ?? 400, json: async () => r.json };
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: uid('out') }] }) };
      }
      if (url.endsWith('/media')) {
        uploads.push({ type: o.body.get('type') });
        return { ok: true, status: 200, json: async () => ({ id: `up-${++fseq}` }) };
      }
      if (url.includes('lookaside')) return { ok: true, status: 200, arrayBuffer: async () => opts.bytes, headers: new Headers() };
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({
        url: 'https://lookaside.fbsbx.com/whatsapp/f', mime_type: opts.mime, file_size: opts.bytes.length }) };
    };
    return { sent, uploads, restore: () => { global.fetch = real; } };
  };
  const bodyText = s => s.text?.body || s.image?.caption || s.document?.caption || s.video?.caption || '';

  testAsync('forwarding queues a new inbound message once — never unsupported, never the mirror\'s own, never while off', async () => {
    fresh();
    const g = graph();
    try {
      const a = txt(DEALER, 'price of the 2HP pump?');
      processEnvelope(envOf([a]));
      processEnvelope(envOf([a]));   // Meta redelivers
      processEnvelope(envOf([{ id: uid('in'), from: DEALER, timestamp: tsOf(Date.now()), type: 'unsupported',
        errors: [{ code: 131051, title: 'Message type unknown' }] }]));
      await F.kick();
      assert.equal(db.prepare('SELECT count(*) AS n FROM forwards').get().n, 1,
        'one row for the text: a redelivery must not queue it twice, and an Unsupported message is skipped by owner decision');
      assert.equal(F.enqueue(a, DEALER), false, 'a Diagnostics replay of the same message queues nothing');
      assert.equal(g.sent.length, 0, 'nothing goes out while the mirror has never opened a window');

      processEnvelope(envOf([txt(MIRROR, 'ok')], 'Naresh'));
      await F.kick();
      assert.equal(g.sent.length, 1, 'the mirror writing in opens the window and releases the waiting forward — and only that');
      assert.equal(g.sent[0].to, MIRROR);
      assert.equal(g.sent[0].type, 'text', 'a free-form text, never a template');
      assert.match(bodyText(g.sent[0]), /^From Asha \(\+919000000001\) · /, 'the mirror must see who wrote and when');
      assert.match(bodyText(g.sent[0]), /price of the 2HP pump\?/);

      S.config.forwardEnabled = false;
      processEnvelope(envOf([txt(DEALER, 'are you open sunday?')]));
      assert.equal(db.prepare('SELECT count(*) AS n FROM forwards').get().n, 1,
        'while forwarding is off nothing is queued — turning it on must not flood the mirror with the past');
    } finally { g.restore(); off(); }
  });

  testAsync('a closed window holds forwards; the mirror writing in sends them all, oldest first, as non-template rows', async () => {
    fresh();
    const g = graph();
    try {
      const capBefore = dailyCount();
      for (const t of ['first', 'second', 'third']) processEnvelope(envOf([txt(DEALER, t)]));
      await F.kick();
      assert.equal(g.sent.length, 0, 'the window is closed: Meta would refuse, and a template would cost money');
      assert.equal(F.status().pending, 3);
      assert.equal(F.status().window.open, false);

      processEnvelope(envOf([txt(MIRROR, 'ok')], 'Naresh'));
      await F.kick();
      assert.deepEqual(g.sent.map(s => bodyText(s).split('\n\n')[1]), ['first', 'second', 'third'],
        'held enquiries go out in the order the dealers wrote them');
      assert.equal(F.status().pending, 0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE wa_id = ? AND dir = 'out' AND type = 'template'").get(MIRROR).n, 0,
        'a forward is never recorded as a template');
      assert.equal(dailyCount(), capBefore, 'forwards must not spend the campaign\'s daily cap');
    } finally { g.restore(); off(); }
  });

  testAsync('131047 at send leaves the forward waiting and uncharged, and the window latched until the mirror writes again', async () => {
    fresh(); openWindow();
    let refuse = true;
    const g = graph({ onSend: () => refuse && { json: { error: { code: 131047, message: 'Re-engagement message' } } } });
    try {
      const a = txt(DEALER, 'need 40 units');
      processEnvelope(envOf([a]));
      await F.kick();
      assert.equal(g.sent.length, 1);
      const r = rowOf(a.id);
      assert.equal(r.sent_at, null, 'refused by the window: still waiting');
      assert.equal(r.attempts, 0, 'the window is not the message\'s fault — no attempt charged, or it would be given up');
      assert.match(r.error, /131047/);
      assert.equal(F.status().window.open, false, 'Meta said closed; we believe Meta over our arithmetic');
      await F.kick();
      assert.equal(g.sent.length, 1, 'no send loop while latched');

      refuse = false;
      processEnvelope(envOf([txt(MIRROR, 'ok', Date.now() + 2000)], 'Naresh'));
      await F.kick();
      assert.equal(g.sent.length, 2, 'a newer message from the mirror lifts the latch');
      assert.ok(rowOf(a.id).sent_at, 'and the waiting forward goes out');
    } finally { g.restore(); off(); }
  });

  const dueNow = () => db.exec('UPDATE forwards SET next_try_at = 0 WHERE next_try_at IS NOT NULL');

  testAsync('a refusal about the message backs off without holding the queue, and its last try still tells the mirror', async () => {
    fresh(); openWindow();
    const g = graph({ onSend: b => /BAD/.test(bodyText(b)) && { json: { error: { code: 100, message: 'Invalid parameter' } } } });
    try {
      const bad = txt(DEALER, 'BAD'), good = txt(DEALER, 'GOOD');
      processEnvelope(envOf([bad])); processEnvelope(envOf([good]));
      await F.kick();
      assert.ok(rowOf(good.id).sent_at, 'one bad message must not hold every enquiry behind it');
      const b1 = rowOf(bad.id);
      assert.equal(b1.attempts, 1);
      assert.ok(b1.next_try_at > Date.now() + F.BACKOFF_MS[0] - 5000, 'backed off, not hammered every minute');
      const before = g.sent.length;
      await F.kick();
      assert.equal(g.sent.length, before, 'nothing is retried before its back-off is up');
      for (let i = 2; i <= F.MAX_ATTEMPTS; i++) { dueNow(); await F.kick(); }
      assert.equal(rowOf(bad.id).attempts, F.MAX_ATTEMPTS);
      dueNow(); await F.kick();
      const last = g.sent.at(-1);
      assert.match(bodyText(last), /^From Asha \(\+919000000001\)[\s\S]*could not be forwarded after 4 tries/,
        'out of tries, the mirror still hears that a dealer wrote — a silent give-up is a lost enquiry');
      const done = rowOf(bad.id);
      assert.ok(done.sent_at, 'the notice counts as forwarded');
      assert.match(done.error, /notice/, 'and the row says it went as a notice, not as itself');
    } finally { g.restore(); off(); }
  });

  testAsync('when even the notice cannot go, the give-up is named on the Settings card', async () => {
    fresh(); openWindow();
    const g = graph({ onSend: () => ({ json: { error: { code: 100, message: 'Invalid parameter' } } }) });
    try {
      const a = txt(DEALER, 'anything');
      processEnvelope(envOf([a]));
      for (let i = 0; i < F.MAX_ATTEMPTS + F.NOTICE_TRIES; i++) { dueNow(); await F.kick(); }
      assert.equal(rowOf(a.id).gave_up_at, null, 'the notice gets tries of its own — an outage that beat four tries likely fails the first notice too');
      dueNow(); await F.kick();
      assert.ok(rowOf(a.id).gave_up_at, 'given up once the notice is out of tries too');
      const sends = g.sent.length;
      dueNow(); await F.kick();
      assert.equal(g.sent.length, sends, 'a given-up row is never sent again');
      const gu = F.status().gaveUp;
      assert.equal(gu.length, 1);
      assert.equal(gu[0].waId, DEALER, 'the card names who wrote, so the operator can find it');
      assert.equal(gu[0].name, 'Asha');
    } finally { g.restore(); off(); }
  });

  testAsync('a late refusal about the message itself puts the forward back, charged — never left "sent"', async () => {
    fresh(); openWindow();
    const g = graph();
    try {
      const a = txt(DEALER, 'see attached');
      processEnvelope(envOf([a]));
      await F.kick();
      const sw = rowOf(a.id).sent_wamid;
      processEnvelope(statusEnv([{ id: sw, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131053, title: 'Media upload error' }] }]));
      const r = rowOf(a.id);
      assert.equal(r.sent_at, null, 'it reached nobody, so it is not forwarded');
      assert.equal(r.attempts, 1, 'charged: a payload Meta keeps refusing must eventually stop being re-sent');
      assert.ok(r.next_try_at > Date.now(), 'and backed off');
    } finally { g.restore(); off(); }
  });

  testAsync('a late rate-limit refusal is re-queued uncharged and NOT re-sent at once; a late 131026 latches', async () => {
    fresh(); openWindow();
    const g = graph();
    try {
      const a = txt(DEALER, 'rate');
      processEnvelope(envOf([a]));
      await F.kick();
      processEnvelope(statusEnv([{ id: rowOf(a.id).sent_wamid, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131056, title: 'Pair rate limit hit' }] }]));
      await new Promise(r => setImmediate(r));
      assert.equal(g.sent.length, 1, 're-sending into the limit that just refused it is a loop, not a retry');
      assert.equal(rowOf(a.id).attempts, 0, 'a rate limit is not the message\'s fault');
      await F.kick();
      assert.equal(g.sent.length, 1, 'the queue is paused for a while — the next tick must not walk back into it');
      assert.match(F.status().blocked, /131056/, 'and the card says why nothing is going out');
      assert.ok(F.status().pausedUntil > Date.now());
      F.settingsChanged();   // (stands in for the pause running out)
      await F.kick();
      assert.equal(g.sent.length, 2, 'after the pause it goes');

      processEnvelope(statusEnv([{ id: rowOf(a.id).sent_wamid, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131026, title: 'Message undeliverable' }] }]));
      await F.kick();
      assert.equal(g.sent.length, 2, '131026 by webhook latches like 131047 — no accept-refuse loop');
      assert.equal(F.status().window.refused, true);
    } finally { g.restore(); off(); }
  });

  testAsync('a late billing refusal pauses the whole queue and shows it, instead of re-sending every minute', async () => {
    fresh(); openWindow();
    const g = graph();
    try {
      const a = txt(DEALER, 'one'), b = txt(DEALER, 'two');
      processEnvelope(envOf([a]));
      await F.kick();
      processEnvelope(statusEnv([{ id: rowOf(a.id).sent_wamid, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131042, title: 'Business eligibility payment issue' }] }]));
      processEnvelope(envOf([b]));
      await F.kick(); await F.kick();
      assert.equal(g.sent.length, 1, 'neither the refused forward nor the next one is sent into a billing fault');
      assert.equal(rowOf(a.id).attempts, 0, 'billing is not the message\'s fault');
      assert.match(F.status().blocked, /131042/);
    } finally { g.restore(); off(); }
  });

  testAsync('a refused forward never switches the forwarding number off as a campaign contact', async () => {
    fresh(); openWindow();
    const g = graph();
    try {
      const a = txt(DEALER, 'x');
      processEnvelope(envOf([a]));
      await F.kick();
      processEnvelope(statusEnv([{ id: rowOf(a.id).sent_wamid, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131026, title: 'Message undeliverable' }] }]));
      assert.equal(contacts.isDisabled(MIRROR), false,
        'the owner\'s own phone must not turn up "unreachable" in every future campaign because a forward bounced');
    } finally { g.restore(); off(); }
  });

  testAsync('a failure status that beats the send\'s own bookkeeping is not lost', async () => {
    fresh(); openWindow();
    const g = graph({ onSend: () => false });
    const real = global.fetch;
    global.fetch = async (url, o) => {
      const res = await real(url, o);
      if (String(url).endsWith('/messages')) {
        const data = await res.json();
        // Meta's failure webhook lands before recordOutbound has run.
        applyStatus({ id: data.messages[0].id, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
          errors: [{ code: 131053, title: 'Media upload error' }] });
        return { ok: true, status: 200, json: async () => data };
      }
      return res;
    };
    try {
      const a = txt(DEALER, 'early');
      processEnvelope(envOf([a]));
      await F.kick();
      const r = rowOf(a.id);
      assert.equal(r.sent_at, null, 'the held refusal is applied once the forward carries its wamid');
      assert.equal(r.attempts, 1);
    } finally { global.fetch = real; g.restore(); off(); }
  });

  testAsync('a message recorded but never queued (a crash between the two) is queued by its replay — history before switch-on is not', async () => {
    fresh();
    const g = graph();
    try {
      const a = txt(DEALER, 'crash window');
      recordInbound(a, 'Asha');                      // committed; the enqueue never ran
      processEnvelope(envOf([a]));                   // Diagnostics replay / Meta redelivery
      assert.ok(rowOf(a.id), 'queued on the replay');

      S.config.forwardEnabledAt = Date.now() + 60 * 1000;
      const old = txt(DEALER, 'from before forwarding was on');
      recordInbound(old, 'Asha');
      processEnvelope(envOf([old]));
      assert.equal(rowOf(old.id), undefined, 'a redelivered message from before switch-on is history, not an enquiry to forward');
    } finally { g.restore(); off(); }
  });

  testAsync('a dead token stops the drain uncharged and the card says "not forwarding", not "forwarding until"', async () => {
    fresh(); openWindow();
    const g = graph({ onSend: () => ({ status: 401, json: { error: { code: 190, message: 'Error validating access token' } } }) });
    try {
      const a = txt(DEALER, 'hello');
      processEnvelope(envOf([a]));
      await F.kick(); await F.kick();
      assert.equal(rowOf(a.id).attempts, 0, 'the token is not the message\'s fault — it must still be there when the token is fixed');
      const st = F.status();
      assert.equal(st.window.open, true);
      assert.match(st.blocked, /access token/, 'an open window with nothing going out is reported as blocked');
    } finally { g.restore(); off(); }
  });

  testAsync('the reminder goes once per window at the configured lead, never before it, never when 0, and retries after a failed send', async () => {
    const H = 60 * 60 * 1000;
    fresh({ forwardRemindMins: 120 });
    let fail = false;
    const g = graph({ onSend: () => fail && { status: 500, json: { error: { code: 131000, message: 'Something went wrong' } } } });
    try {
      openWindow(21 * H + 55 * 60 * 1000);           // closes in 2h05m
      await F.kick();
      assert.equal(g.sent.length, 0, 'not before the lead');

      openWindow(22 * H + 5 * 60 * 1000);            // closes in 1h55m — a NEW window
      fail = true;
      await F.kick();
      assert.equal(g.sent.length, 1);
      fail = false;
      await F.kick();
      assert.equal(g.sent.length, 2, 'a failed reminder releases its claim, so the next tick tries again');
      assert.match(bodyText(g.sent[1]), /pauses at .*\nReply anything/s);
      await F.kick();
      assert.equal(g.sent.length, 2, 'one reminder per window, however many ticks');

      fresh({ forwardRemindMins: 0 });
      openWindow(23 * H + 30 * 60 * 1000);
      await F.kick();
      assert.equal(g.sent.length, 2, '0 minutes means no reminder at all');
    } finally { g.restore(); off(); }
  });

  testAsync('a forward Meta accepts and then refuses for the window is queued again, once, and goes with the next window', async () => {
    fresh(); openWindow();
    const g = graph();
    try {
      const a = txt(DEALER, 'quote please');
      processEnvelope(envOf([a]));
      await F.kick();
      const sentWamid = rowOf(a.id).sent_wamid;
      assert.ok(sentWamid);
      const refusal = statusEnv([{ id: sentWamid, status: 'failed', timestamp: tsOf(Date.now()), recipient_id: MIRROR,
        errors: [{ code: 131047, title: 'Re-engagement message' }] }]);
      processEnvelope(refusal);
      processEnvelope(refusal);   // redelivered
      await F.kick();
      assert.equal(rowOf(a.id).sent_at, null, 'back in the queue rather than lost to an accept that meant nothing');
      assert.equal(g.sent.length, 1, 'and latched: not re-sent into the same closed window');

      processEnvelope(envOf([txt(MIRROR, 'ok', Date.now() + 2000)], 'Naresh'));
      await F.kick();
      assert.equal(g.sent.length, 2, 'sent once more when the mirror reopens the window — not once per redelivery');
      assert.ok(rowOf(a.id).sent_at);
    } finally { g.restore(); off(); }
  });

  testAsync('a photo is fetched, scanned, uploaded again and captioned with the sender; a voice note gets its header first', async () => {
    fresh(); openWindow();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from(`JFIF-${Date.now()}`)]);
    let g = graph({ bytes: jpeg, mime: 'image/jpeg' });
    try {
      const mid = uid('media');
      processEnvelope(envOf([{ id: uid('in'), from: DEALER, timestamp: tsOf(Date.now()), type: 'image',
        image: { id: mid, mime_type: 'image/jpeg', sha256: sha64(jpeg), caption: 'is this in stock?' } }]));
      await F.kick();
      assert.equal(g.uploads.length, 1, 'Meta documents no way to send an inbound media id onward, so it is uploaded again');
      const last = g.sent.at(-1);
      assert.equal(last.type, 'image');
      assert.match(last.image.id, /^up-/, 'sent with the NEW media id');
      assert.match(last.image.caption, /^From Asha \(\+919000000001\)/);
      assert.match(last.image.caption, /is this in stock\?/, 'the dealer\'s own caption survives');
      assert.equal(getInbound(mid).path, null,
        'the bytes existed only to be passed on — discarded at once, not left 24 h for the sweep on a small shared disk');
      assert.equal(require('fs').readdirSync(process.env.WA_MEDIA_DIR).filter(f => f.startsWith(fcrypto.createHash('sha256').update(jpeg).digest('hex'))).length, 0,
        'and the file is gone from MEDIA_DIR');
    } finally { g.restore(); }

    const ogg = Buffer.from(`OggS-${Date.now()}`);
    g = graph({ bytes: ogg, mime: 'audio/ogg' });
    try {
      const before = g.sent.length;
      processEnvelope(envOf([{ id: uid('in'), from: DEALER, timestamp: tsOf(Date.now()), type: 'audio',
        audio: { id: uid('media'), mime_type: 'audio/ogg; codecs=opus', sha256: sha64(ogg), voice: true } }]));
      await F.kick();
      const mine = g.sent.slice(before);
      assert.deepEqual(mine.map(s => s.type), ['text', 'audio'], 'audio carries no caption, so who sent it goes first');
      assert.match(mine[0].text.body, /Voice note ↓/);
      assert.equal(g.uploads[0].type, 'audio/ogg', 'the upload carries the bare mime, not the codecs parameter');
    } finally { g.restore(); off(); }
  });

  testAsync('a file an operator already kept is forwarded but never deleted by the forward', async () => {
    fresh(); openWindow();
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from(`KEEP-${Date.now()}`)]);
    const g = graph({ bytes: jpeg, mime: 'image/jpeg' });
    try {
      const mid = uid('media'), wid = uid('in');
      const m = { id: wid, from: DEALER, timestamp: tsOf(Date.now()), type: 'image',
        image: { id: mid, mime_type: 'image/jpeg', sha256: sha64(jpeg) } };
      recordInbound(m, 'Asha');
      const saved = await saveInbound(mid);          // the operator pressed Save
      assert.equal(saved.ok, true, saved.error);
      processEnvelope(envOf([m]));                   // queued via the redelivery path
      await F.kick();
      assert.equal(g.sent.at(-1).type, 'image');
      assert.ok(getInbound(mid).path, 'a kept file stays — the forward only removes bytes it fetched itself');
    } finally { g.restore(); off(); }
  });

  testAsync('a file this app blocks is never uploaded — the mirror gets a note naming the sender and the file', async () => {
    fresh(); openWindow();
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 1)]);
    const g = graph({ bytes: exe, mime: 'application/x-msdownload' });
    try {
      processEnvelope(envOf([{ id: uid('in'), from: DEALER, timestamp: tsOf(Date.now()), type: 'document',
        document: { id: uid('media'), mime_type: 'application/x-msdownload', filename: 'invoice.exe', sha256: sha64(exe) } }]));
      await F.kick();
      assert.equal(g.uploads.length, 0, 'a blocked file must not be passed on to anyone\'s phone');
      assert.equal(g.sent.length, 1);
      assert.match(g.sent[0].text.body, /^From Asha/);
      assert.match(g.sent[0].text.body, /invoice\.exe\] not forwarded — /, 'the enquiry still arrives, with the reason');
    } finally { g.restore(); off(); }
  });

  testAsync('every send to the mirror is spaced by the pair-rate gap — a released backlog does not burst', async () => {
    fresh(); openWindow();
    const at = [];
    const g = graph({ onSend: () => { at.push(Date.now()); return false; } });
    try {
      for (const t of ['a', 'b', 'c']) processEnvelope(envOf([txt(DEALER, t)]));
      F.PACE.gapMs = 120;
      await F.kick();
      assert.equal(at.length, 3);
      for (let i = 1; i < at.length; i++) {
        assert.ok(at[i] - at[i - 1] >= 110, `Meta allows ~1 message per 6 s to one person (131056); gap was ${at[i] - at[i - 1]} ms`);
      }
    } finally { g.restore(); off(); F.PACE.gapMs = 0; }
  });

  test('the forward queue head is an index seek on idx_forwards_pending, not a scan', () => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT wamid, attempts FROM forwards
      WHERE sent_at IS NULL AND gave_up_at IS NULL AND (next_try_at IS NULL OR next_try_at <= ?)
      ORDER BY queued_at, rowid LIMIT 1`).all(Date.now()).map(r => r.detail).join(' | ');
    assert.match(plan, /idx_forwards_pending/, `the partial index must be chosen — plan: ${plan}`);
  });

  testAsync('POST /api/config validates forwarding up front and writes nothing on a refusal', async () => {
    const saved = { ...S.config };
    const s = await (async () => {
      const a = express(); a.use(express.json()); a.use('/api', require('./src/routes/settings'));
      const srv = http.createServer(a); await new Promise(r => srv.listen(0, r)); return srv;
    })();
    // A new forwarding number asks for the password (C9), so every body carries it: each refusal below is the value's own.
    const post = async body => (await fetch(`http://127.0.0.1:${s.address().port}/api/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, password: CFG.appPassword }) })).json();
    try {
      off();
      for (const [body, why] of [
        [{ forwardTo: 'abc' }, 'a number that is not one'],
        [{ forwardEnabled: true }, 'on with nowhere to send'],
        [{ forwardTo: '9000000009', forwardRemindMins: 721 }, 'a lead of 12h+ reminds on every reply'],
        [{ forwardTo: '9000000009', forwardRemindMins: -1 }, 'negative'],
        [{ forwardTo: '9000000009', forwardRemindMins: 1.5 }, 'not whole'],
        [{ forwardTo: '9000000009', forwardRemindMins: '' }, 'blank is a mistake, not 0'],
        [{ forwardTo: '9000000009', forwardEnabled: 'yes' }, 'the switch is a boolean'],
        [{ forwardTo: '9000000009', retriesDefault: 99 }, 'a refusal elsewhere in the same request'],
      ]) {
        const r = await post(body);
        assert.equal(r.ok, false, `refused: ${why}`);
        assert.equal(S.config.forwardTo, '', `nothing written when refused: ${why}`);
      }
      const ok = await post({ forwardEnabled: true, forwardTo: '+91 90000 00009', forwardRemindMins: '30' });
      assert.equal(ok.ok, true, ok.error);
      assert.equal(S.config.forwardTo, '919000000009', 'stored normalised, the shape threads.wa_id is keyed on');
      assert.equal(S.config.forwardRemindMins, 30);
      assert.equal(S.config.forwardEnabled, true);

      S.config.forwardTo = 'scratch';
      loadCampaign();
      assert.equal(S.config.forwardTo, '919000000009', 'saved to campaign.json at once and restored on boot');
      const st = await (await fetch(`http://127.0.0.1:${s.address().port}/api/forwarding`)).json();
      assert.equal(st.to, '919000000009');
      assert.equal(st.remindMins, 30);
    } finally { s.close(); Object.assign(S.config, saved); saveCampaignNow(); off(); }
  });
}

console.log('\ntemplate changes from Meta — recorded once, shown until dismissed, never applied for someone else');
{
  const TE = require('./src/services/templateEvents');
  const { processEnvelope } = require('./src/services/ingest');
  const { CFG } = require('./src/config');
  const fs = require('fs');
  const fresh = tag => `te_${tag}_${Date.now().toString(36)}`;
  const g = (name, over = {}) => ({ name, language: 'en_US', status: 'APPROVED', category: 'UTILITY', qualityScore: 'GREEN', ...over });
  const eventsFor = name => TE.recentTemplateEvents(500).filter(e => e.name === name);

  test('the first sighting is a baseline; a later change is one event, said once, and moves the stored category', () => {
    const name = fresh('poll');
    saveTemplateRow({ name, displayName: 'TE', language: 'en_US', category: 'UTILITY', headerFormat: null,
                      headerText: null, headerAssetId: null, bodyText: 'Hi {{1}}', varCount: 1 });
    assert.equal(TE.observeTemplates([g(name)]), 0, 'nothing is news the first time this server sees a template');
    assert.equal(eventsFor(name).length, 0);
    const before = logMark();
    assert.equal(TE.observeTemplates([g(name, { category: 'MARKETING' })]), 1);
    const [e] = eventsFor(name);
    assert.deepEqual([e.kind, e.from, e.to, e.seen, e.source], ['category', 'UTILITY', 'MARKETING', false, 'poll']);
    assert.ok(logsAfter(before).some(l => l.level === 'warn' && l.msg.includes(name) && /MARKETING/.test(l.msg)));
    assert.equal(getTemplateRow(name, 'en_US').category, 'MARKETING', 'the stored row follows Meta, so the cost estimate does');
    assert.equal(TE.observeTemplates([g(name, { category: 'MARKETING' })]), 0, 'the same list again is not news');
    assert.equal(eventsFor(name).length, 1);
  });

  test('a move Graph already reports on first sight, and an announced one, are each recorded once', () => {
    const name = fresh('prev');
    TE.observeTemplates([g(name, { category: 'MARKETING', previousCategory: 'UTILITY' })]);
    assert.deepEqual(eventsFor(name).map(e => [e.kind, e.from, e.to]), [['category', 'UTILITY', 'MARKETING']],
      'a recategorisation from before this server watched is still worth an appeal (Meta allows 60 days)');
    const soon = fresh('soon');
    TE.observeTemplates([g(soon, { correctCategory: 'MARKETING' })]);
    TE.observeTemplates([g(soon, { correctCategory: 'MARKETING' })]);
    assert.deepEqual(eventsFor(soon).map(e => [e.kind, e.from, e.to, e.effectiveAt]), [['category_soon', 'UTILITY', 'MARKETING', null]]);
  });

  test('a webhook and a poll that see the same change record it once, and a replay records nothing', () => {
    const name = fresh('both');
    const saved = CFG.wabaId; CFG.wabaId = 'te-ours';
    const env = { object: 'whatsapp_business_account', entry: [{ id: 'te-ours', time: 1765100000, changes: [{ field: 'message_template_status_update',
      value: { event: 'PAUSED', message_template_id: 77, message_template_name: name, message_template_language: 'en_US',
               reason: 'NONE', other_info: { title: 'FIRST_PAUSE', description: 'Paused for 3 hours' } } }] }] };
    try {
      TE.observeTemplates([g(name)]);
      processEnvelope(env);
      processEnvelope(env);
      TE.observeTemplates([g(name, { status: 'PAUSED' })]);
      const ev = eventsFor(name);
      assert.equal(ev.length, 1, 'one change, however many ways it arrived');
      assert.deepEqual([ev[0].kind, ev[0].from, ev[0].to, ev[0].source, ev[0].templateId], ['status', 'APPROVED', 'PAUSED', 'webhook', '77']);
      assert.match(ev[0].reason, /FIRST_PAUSE.*3 hours/, 'Meta\'s own words about the pause are kept');
    } finally { CFG.wabaId = saved; }
  });

  test('an announced move the webhook dated and the poll did not is one event, and keeps its date', () => {
    const name = fresh('dated');
    const saved = CFG.wabaId; CFG.wabaId = 'te-ours';
    const when = Math.floor(Date.now() / 1000) + 3 * 86400;
    try {
      TE.observeTemplates([g(name)]);
      processEnvelope({ object: 'whatsapp_business_account', entry: [{ id: 'te-ours', changes: [{ field: 'template_category_update',
        value: { message_template_id: 78, message_template_name: name, message_template_language: 'en_US',
                 new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: when } }] }] });
      TE.observeTemplates([g(name, { correctCategory: 'MARKETING' })]);
      const ev = eventsFor(name);
      assert.equal(ev.length, 1, 'the poll knows no date, so its copy is the same news, not a second banner');
      assert.equal(ev[0].effectiveAt, when * 1000, 'and the newest row still names the date');
      const late = fresh('dated2');
      TE.observeTemplates([g(late)]);
      TE.observeTemplates([g(late, { correctCategory: 'MARKETING' })]);
      TE.recordTemplateEvent({ name: late, language: 'en_US', kind: 'category_soon', from: 'UTILITY', to: 'MARKETING', effectiveAt: when * 1000, source: 'webhook' });
      const ev2 = eventsFor(late);
      assert.equal(ev2.length, 1, 'the other order too');
      assert.equal(ev2[0].effectiveAt, when * 1000, 'the webhook\'s date fills the undated row in');
    } finally { CFG.wabaId = saved; }
  });

  test('a REINSTATED webhook is not reported again by the poll as REINSTATED → APPROVED', () => {
    const name = fresh('reinst');
    const saved = CFG.wabaId; CFG.wabaId = 'te-ours';
    const env = ev => ({ object: 'whatsapp_business_account', entry: [{ id: 'te-ours', changes: [{ field: 'message_template_status_update',
      value: { event: ev, message_template_id: 79, message_template_name: name, message_template_language: 'en_US', reason: 'NONE' } }] }] });
    try {
      TE.observeTemplates([g(name)]);
      processEnvelope(env('PAUSED'));
      processEnvelope(env('REINSTATED'));
      TE.observeTemplates([g(name, { status: 'APPROVED' })]);
      assert.deepEqual(eventsFor(name).map(e => e.to).reverse(), ['PAUSED', 'REINSTATED'], 'two changes, not three');
    } finally { CFG.wabaId = saved; }
  });

  testAsync('a category change found by the poll moves the cost estimate for the template campaigns send, as the webhook does', async () => {
    const name = fresh('sendcat');
    const saved = { fetch: global.fetch, waba: CFG.wabaId, tok: CFG.accessToken, name: S.config.templateName,
                    lang: S.config.templateLanguage, cat: S.config.templateCategory };
    CFG.wabaId = 'te-ours'; CFG.accessToken = 'test-token';
    Object.assign(S.config, { templateName: name, templateLanguage: 'en_US', templateCategory: 'UTILITY' });
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [
      { id: '80', name, language: 'en_US', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Hi {{1}}' }] }] }) });
    try {
      await require('./src/services/templates').fetchTemplates();
      assert.equal(S.config.templateCategory, 'MARKETING',
        'with no webhook subscribed a running campaign kept the old rate and the old routing until the next Start');
    } finally {
      global.fetch = saved.fetch; CFG.wabaId = saved.waba; CFG.accessToken = saved.tok;
      Object.assign(S.config, { templateName: saved.name, templateLanguage: saved.lang, templateCategory: saved.cat });
    }
  });

  test('a notice from an account this server cannot confirm is never stored as ours', () => {
    const name = fresh('theirs');
    const saved = CFG.wabaId; CFG.wabaId = '';
    try {
      processEnvelope({ object: 'whatsapp_business_account', entry: [{ id: 'someone-else', changes: [{ field: 'message_template_quality_update',
        value: { message_template_name: name, message_template_language: 'en', previous_quality_score: 'GREEN', new_quality_score: 'RED' } }] }] });
      assert.equal(eventsFor(name).length, 0, 'the banner is louder than a log line, so it needs the account proven');
    } finally { CFG.wabaId = saved; }
  });

  testAsync('the routes list changes with where to appeal, and dismissing keeps the history', async () => {
    const name = fresh('route');
    TE.observeTemplates([g(name)]);
    TE.observeTemplates([g(name, { category: 'MARKETING' })]);
    const a = express(); a.use(express.json()); a.use('/api', require('./src/routes/templates'));
    const srv = http.createServer(a); await new Promise(r => srv.listen(0, r));
    const url = p => `http://127.0.0.1:${srv.address().port}/api${p}`;
    try {
      const list = await (await fetch(url('/template-events'))).json();
      const mine = list.events.find(e => e.name === name);
      assert.ok(mine && !mine.seen);
      assert.ok(list.unseen >= 1);
      assert.match(list.manageUrl, /^https:\/\/business\.facebook\.com\//, 'Meta documents no appeal API, so the link is where the operator goes');
      assert.match(list.appealSteps, /Request Review/);
      assert.match(list.appealSteps, /60 days/);
      const bad = await fetch(url('/template-events/seen'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: 'all' }) });
      assert.equal(bad.status, 400);
      const ok = await (await fetch(url('/template-events/seen'), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [mine.id] }) })).json();
      assert.equal(ok.marked, 1);
      const after = (await (await fetch(url('/template-events'))).json()).events.find(e => e.id === mine.id);
      assert.equal(after.seen, true, 'dismissed, and still in the history');
    } finally { srv.close(); }
  });

  test('a utility cap for category misuse pauses the campaign instead of walking the list into it', () => {
    const { haltsCampaign, explainError } = require('./src/lib/errors');
    assert.equal(haltsCampaign(131064), true, 'every utility send fails for days while the cap holds');
    assert.match(explainError(131064), /MARKETING/);
    assert.doesNotMatch(explainError(131064), /as UTILITY/, 'never suggest sending promotions as UTILITY');
  });

  test('.env.example names every setting the code reads, and holds no value', () => {
    const pathx = require('path');
    const example = fs.readFileSync(pathx.join(__dirname, '.env.example'), 'utf8');
    const listed = new Set([...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]));
    const valued = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.+)$/gm)].map(m => m[1]);
    assert.deepEqual(valued, [], 'an example with a value in it is one copy-paste from a leaked token');
    const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(pathx.join(d, e.name)) : [pathx.join(d, e.name)]);
    const src = [pathx.join(__dirname, 'server.js'), ...walk(pathx.join(__dirname, 'src'))].filter(f => f.endsWith('.js'))
      .map(f => fs.readFileSync(f, 'utf8')).join('\n');
    const used = new Set([...src.matchAll(/(?:process\.env|env)\.([A-Z][A-Z0-9_]*)/g)].map(m => m[1]));
    const internal = new Set(['NODE_ENV', 'RENDER', 'WA_DB_PATH', 'WA_MEDIA_DIR', 'WA_UPLOAD_DIR', 'FRONTEND_URL']);
    const missing = [...used].filter(k => !listed.has(k) && !internal.has(k));
    assert.deepEqual(missing, [], 'a new business sets up from this file: a setting missing here is one nobody knows to set');
  });
}

console.log('\nUS numbers — Meta does not deliver marketing templates to them');
{
  const M = require('./server');
  const { isUsNumber, usMarketingPause, explainFor, explainError, US_PAUSE_EXPLAINED } = M;
  // 555-01xx is the range reserved for fiction, so none of these is anyone's phone.
  const US = n => `1202555${String(n).padStart(4, '0')}`;
  const CA = n => `1416555${String(n).padStart(4, '0')}`;

  test('a US number is +1 with a US area code; Canada, the Caribbean and everything else is not', () => {
    for (const k of [US(101), '13105550102', '17875550103', '16715550104']) {
      assert.equal(isUsNumber(k), true, `${k} — the states and the US territories are US numbers`);
    }
    for (const k of [CA(101), '16045550102', '12575550103', '18765550104', '12425550105', '18095550106',
                     '919000000001', '12025550', '11025550101', 'US.abc123', null, 12025550101]) {
      assert.equal(isUsNumber(k), false, `${k} — sharing +1 is not being in the US, and only a complete key qualifies`);
    }
  });

  test('131049 on a US number is the US pause, never the per-person cap; every other case explains as before', () => {
    assert.equal(usMarketingPause(131049, US(1)), true);
    assert.equal(usMarketingPause('131049', US(1)), true, 'a code read back from SQLite as text is the same code');
    assert.equal(usMarketingPause(131066, US(1)), true, '131066 takes over a part of 131049 from March 2027, so it counts too');
    assert.equal(usMarketingPause(131049, CA(1)), false, 'Canada shares +1 but not the pause');
    assert.equal(usMarketingPause(131026, US(1)), false, 'a number Meta could not deliver to is no matter of the pause');
    assert.equal(explainFor(131049, US(1)), US_PAUSE_EXPLAINED);
    assert.doesNotMatch(US_PAUSE_EXPLAINED, /retries them|once a day/, 'a US row must not promise the retry it will never get');
    assert.equal(explainFor(131049, '919000000001'), explainError(131049), 'everyone else keeps the per-person cap sentence');
    assert.equal(explainFor(131026, US(1)), explainError(131026));
  });

  testAsync('a US number refused with 131049 after the accept is reported once and never put back on the queue', async () => {
    const saved = { run: M.S.currentRunId, phase: M.S.phase };
    try {
      M.S.phase = 'idle';
      const run = M.startRun('us-webhook');
      const us = { dialStr: US(111), name: 'Sarah' }, ca = { dialStr: CA(112), name: 'Marco' };
      M.buildRun(run, [us, ca]);
      for (const [c, w] of [[us, 'w.us.111'], [ca, 'w.ca.112']]) {
        M.recordRecipientSent(run, c.dialStr, w);
        M.db.prepare("INSERT INTO messages (wamid, wa_id, dir, type, body, at, status, run_id) VALUES (?,?,'out','template','hi',1000,'accepted',?)")
          .run(w, c.dialStr, run);
      }
      const mark = logMark();
      // applyStatus hands back a transition only on the move INTO failed, exactly as ingest.js receives it.
      const fail = w => { const t = M.applyStatus({ id: w, status: 'failed', errors: [{ code: 131049, title: 't' }] }); return t && M.handleDeliveryFailure(t); };
      assert.equal(fail('w.us.111'), 'usPause', 'no day-apart retry lifts a pause on the whole country');
      assert.equal(fail('w.ca.112'), 'retrying', 'Canada shares +1 but not the pause — its ladder still runs');
      const row = M.db.prepare('SELECT wamid, retry_after FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, us.dialStr);
      assert.equal(row.wamid, 'w.us.111', 'still stamped, so nothing walks it again');
      assert.equal(row.retry_after, null);
      const f = M.funnelForRun(run);
      assert.deepEqual([f.failed, f.retrying], [1, 1], 'the US contact is given up on; the Canadian one is still owed a try');
      assert.equal(M.recipientsForRun(run).find(r => r.phone === us.dialStr).explanation, US_PAUSE_EXPLAINED,
        'the report says why, in words that do not promise a retry');
      assert.ok(logsAfter(mark).some(l => l.msg.includes(US_PAUSE_EXPLAINED)), 'and so does the log, at the failure itself');
      assert.equal(fail('w.us.111'), undefined, 'a redelivery changes nothing');
    } finally { Object.assign(M.S, { currentRunId: saved.run, phase: saved.phase }); }
  });

  testAsync('a US number refused with 131049 at send time is not put on the ladder, and has its own group in the skip report', async () => {
    await withLoop(async () => graphErr({ code: 131049, message: 'per-user marketing limit' }), async h => {
      const us = US(121), ca = CA(122);
      const run = h.stage([{ dialStr: us, name: 'Sarah' }, { dialStr: ca, name: 'Marco' }], 'us-send');
      h.start();
      assert.ok(await h.until(() => h.row(run, ca)?.skipped_reason === 'retry' && h.row(run, us)?.skipped_reason != null),
        'both contacts were tried');
      const r = h.row(run, us);
      assert.notEqual(r.skipped_reason, 'retry', 'never put on the 131049 ladder');
      assert.equal(r.retry_after, null);
      assert.equal(r.error_code, 131049, 'the report can still say what Meta answered');
      const skips = await callRoute('get', '/campaign/skips');
      assert.deepEqual(skips.groups.usPause.map(x => x.phone), [us], 'its own group, not "worth trying again another day"');
      assert.deepEqual(skips.groups.retry, [], 'nothing US-paused is filed as worth another day');
      assert.deepEqual(skips.groups.waiting.map(x => x.phone), [ca]);
    });
  });

  test('US contacts the old code left on the 131049 ladder are given up on once at upgrade; everyone else keeps their place', () => {
    const { closeUsRetries, US_CLOSE_NAME } = require('./src/services/repair');
    const savedRun = M.S.currentRunId;
    const run = M.startRun('us-repair');
    const us = US(141), ca = CA(142), net = US(143), done = US(144);
    M.buildRun(run, [us, ca, net, done].map(dialStr => ({ dialStr, name: 'Rahul' })));
    const park = (phone, code, attempts) => M.db.prepare(`UPDATE run_recipients SET skipped_reason = 'retry', error_code = ?,
      ladder_code = ?, ladder_attempts = ?, attempts = ?, retry_after = ? WHERE run_id = ? AND phone = ?`)
      .run(code, code, attempts, attempts, Date.now() + 86400000, run, phone);
    park(us, 131049, 2); park(ca, 131049, 1); park(net, -1, 1);
    M.recordRecipientSent(run, done, 'w.us.144');
    M.db.prepare('DELETE FROM repairs WHERE name = ?').run(US_CLOSE_NAME);
    const mark = logMark();
    try {
      assert.equal(closeUsRetries().closed, 1, 'only the US contact on the 131049 ladder');
      const row = p => M.db.prepare('SELECT * FROM run_recipients WHERE run_id = ? AND phone = ?').get(run, p);
      assert.deepEqual([row(us).skipped_reason, row(us).retry_after, row(us).error_code], ['failed', null, 131049],
        'resolved, never sent another marketing template that could not arrive');
      assert.equal(row(us).attempts, 1, 'two tries were made: a failed row reads attempts + 1, a waiting one reads attempts');
      assert.equal(row(ca).skipped_reason, 'retry', 'Canada shares +1 but not the pause');
      assert.equal(row(net).skipped_reason, 'retry', 'a US network blip is still worth its retry');
      assert.equal(row(done).wamid, 'w.us.144', 'a contact already reached is untouched');
      const r = M.recipientsForRun(run).find(x => x.phone === us);
      assert.deepEqual([r.bucket, r.explanation], ['failed', US_PAUSE_EXPLAINED], 'the report no longer promises a retry');
      assert.ok(logsAfter(mark).some(l => /Closed 1 US contact waiting on the 131049 retry/.test(l.msg)));
      park(us, 131049, 2);
      assert.equal(closeUsRetries().skipped, true, 'once per database, marked in repairs');
    } finally { M.db.prepare('DELETE FROM repairs WHERE name = ?').run(US_CLOSE_NAME); M.S.currentRunId = savedRun; }
  });

  test('the Start warning counts the untried US numbers on the run', () => {
    const saved = M.S.currentRunId;
    try {
      const run = M.startRun('us-count');
      M.buildRun(run, [{ dialStr: US(131), name: 'A' }, { dialStr: US(132), name: 'B' }, { dialStr: CA(133), name: 'C' }, { dialStr: '919000077133', name: 'D' }]);
      assert.equal(M.usUntriedCount(run), 2);
      M.recordRecipientSent(run, US(131), 'w.us.131');
      assert.equal(M.usUntriedCount(run), 1, 'only people the run has yet to try');
      assert.equal(M.usUntriedCount(null), 0);
    } finally { M.S.currentRunId = saved; }
    const src = require('node:fs').readFileSync(require('path').join(__dirname, 'src/routes/campaign.js'), 'utf8');
    assert.match(src, /templateCategory === 'MARKETING' \? usUntriedCount\(runId\)/, '/start warns only when the template is marketing');
  });

  testAsync('an upload says how many numbers are in the US, on the response and in the log', async () => {
    const saved = { phase: M.S.phase, run: M.S.currentRunId };
    const a = express();
    a.use(express.json());
    a.use('/api', require('./src/routes/contacts'));
    const server = http.createServer(a);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
      M.S.phase = 'idle';
      const form = new FormData();
      form.append('csv', new Blob([Buffer.from(`name,phone\nSarah,+1 202 555 0141\nMarco,+1 416 555 0142\nAsha,+91 90000 77141\n`)], { type: 'text/csv' }), 'list.csv');
      const mark = logMark();
      const res = await (await fetch(`http://127.0.0.1:${server.address().port}/api/upload-csv`, { method: 'POST', body: form })).json();
      assert.equal(res.ok, true, res.error);
      assert.equal(res.usNumbers, 1, 'the Canadian number is not counted');
      assert.ok(logsAfter(mark).some(l => l.level === 'warn' && /1 number is in the US/.test(l.msg)), 'said at upload, not found in the report');
      const ui = require('node:fs').readFileSync(require('path').join(__dirname, 'public/views/campaign.jsx'), 'utf8');
      assert.match(ui, /contacts\.usNumbers > 0 &&/, 'the preview shows it beside the other upload warnings');
    } finally { server.close(); Object.assign(M.S, { phase: saved.phase, currentRunId: saved.run }); }
  });
}

console.log('\nthe password again for credentials and the forwarding number (C9)');
{
  const M = require('./server');
  const auth = require('./src/middleware/auth');
  const { CFG: cfg } = require('./src/config');
  // POST /api/config the way Express calls it, with the session requireAuth would have attached.
  const postConfig = (body, token, ip = '203.0.113.7') => new Promise((resolve, reject) => {
    const router = require('./src/routes/settings');
    const layer = router.stack.find(l => l.route?.path === '/config' && l.route.methods.post);
    let code = 200;
    const res = { status(c) { code = c; return this; }, json(o) { resolve({ ...o, status: code }); return this; } };
    Promise.resolve(layer.route.stack[0].handle({ body, sessionToken: token, ip, headers: {}, get: () => 'test-agent', socket: {} }, res, reject))
      .catch(reject);
  });
  const withSettings = async fn => {
    const saved = { pw: cfg.appPassword, tok: cfg.accessToken, pid: cfg.phoneNumberId, waba: cfg.wabaId,
                    to: M.S.config.forwardTo, on: M.S.config.forwardEnabled, cap: M.S.config.dailyCap, phase: M.S.phase };
    Object.assign(cfg, { appPassword: 'correct horse', accessToken: 'EAA-old', phoneNumberId: '100000000000001', wabaId: '200000000000001' });
    Object.assign(M.S.config, { forwardTo: '919000077151', forwardEnabled: false });
    M.S.phase = 'idle';
    auth._reset();
    try { await fn(auth.createSession({ ip: '203.0.113.7', device: 'test' })); }
    finally {
      Object.assign(cfg, { appPassword: saved.pw, accessToken: saved.tok, phoneNumberId: saved.pid, wabaId: saved.waba });
      Object.assign(M.S.config, { forwardTo: saved.to, forwardEnabled: saved.on, dailyCap: saved.cap });
      M.S.phase = saved.phase;
      auth._reset();
    }
  };

  testAsync('a new access token needs the password again; without it, or with a wrong one, nothing is written', async () => {
    await withSettings(async token => {
      let r = await postConfig({ accessToken: 'EAA-new' }, token);
      assert.equal(r.status, 403);
      assert.equal(r.needsPassword, true, 'the screen asks for it in place, rather than signing anyone out');
      assert.match(r.error, /password to change the access token/);
      assert.equal(cfg.accessToken, 'EAA-old', 'a stolen session cannot swap the token on its own');
      r = await postConfig({ accessToken: 'EAA-new', password: 'wrong horse' }, token);
      assert.deepEqual([r.status, r.needsPassword, cfg.accessToken], [403, true, 'EAA-old']);
      assert.match(r.error, /Wrong password — nothing was changed/);
      assert.ok(require('./src/services/audit').list({ limit: 5 }).some(a => a.action === 'Wrong password to change the access token'),
        'the attempt is on the activity list');
      r = await postConfig({ accessToken: 'EAA-new', password: 'correct horse' }, token);
      assert.equal(r.ok, true, r.error);
      assert.equal(cfg.accessToken, 'EAA-new');
      r = await postConfig({ accessToken: 'EAA-new', phoneNumberId: cfg.phoneNumberId }, token);
      assert.equal(r.ok, true, 'saving values that did not change asks for nothing — the fields save on every blur');
      assert.equal(require('./src/services/audit').redact({ password: 'correct horse' }).password, '[redacted]',
        'the password the request carries never reaches the activity list');
    });
  });

  testAsync('the Phone Number ID, the WABA ID and a new forwarding number are guarded too; switching forwarding off is not', async () => {
    await withSettings(async token => {
      for (const [body, what] of [[{ phoneNumberId: '100000000000002' }, /Phone Number ID/], [{ wabaId: '200000000000002' }, /WABA ID/],
                                  [{ forwardTo: '+91 90000 77152' }, /forwarding number/]]) {
        const r = await postConfig(body, token);
        assert.equal(r.status, 403, JSON.stringify(body));
        assert.match(r.error, what);
      }
      assert.deepEqual([cfg.phoneNumberId, cfg.wabaId, M.S.config.forwardTo], ['100000000000001', '200000000000001', '919000077151'],
        'a stolen session cannot point the business\'s messages at another phone');
      let r = await postConfig({ forwardTo: '+91 90000 77152', password: 'correct horse' }, token);
      assert.equal(r.ok, true, r.error);
      assert.equal(M.S.config.forwardTo, '919000077152');
      r = await postConfig({ forwardTo: '+919000077152', forwardRemindMins: 60 }, token);
      assert.equal(r.ok, true, 'the number already saved, sent back with the form, is not a change');
      r = await postConfig({ forwardEnabled: false }, token);
      assert.equal(r.ok, true, 'switching forwarding off redirects nothing');
      r = await postConfig({ forwardTo: '' }, token);
      assert.equal(r.ok, true, 'neither does clearing the number');
    });
  });

  testAsync('a refused value elsewhere in the same request writes no credential', async () => {
    await withSettings(async token => {
      const r = await postConfig({ accessToken: 'EAA-new', password: 'correct horse', dailyCap: 'abc' }, token);
      assert.equal(r.ok, false);
      assert.match(r.error, /Daily cap/);
      assert.equal(cfg.accessToken, 'EAA-old', 'a refused request mutates nothing — the cap used to be checked after the token was written');
    });
  });

  testAsync('five wrong passwords sign that session out', async () => {
    await withSettings(async token => {
      for (let i = 1; i < auth.CONFIRM_WRONG_MAX; i++) {
        assert.equal((await postConfig({ accessToken: 'EAA-new', password: `guess ${i}` }, token)).status, 403);
      }
      const r = await postConfig({ accessToken: 'EAA-new', password: 'guess 5' }, token);
      assert.deepEqual([r.status, r.authRequired], [401, true], 'a session that keeps guessing is not the owner\'s');
      assert.equal(auth.validSession(token), false);
      assert.equal(cfg.accessToken, 'EAA-old');
    });
  });

  testAsync('wrong passwords here count against the same per-address limit as sign-in', async () => {
    await withSettings(async () => {
      const ip = '203.0.113.99';
      // Ten wrong tries across sessions, as a guesser who signs in again after each sign-out would make them.
      for (const n of [4, 4, 2]) {
        const t = auth.createSession({ ip, device: 'test' });
        for (let i = 0; i < n; i++) await postConfig({ accessToken: 'EAA-new', password: 'nope' }, t, ip);
      }
      const r = await postConfig({ accessToken: 'EAA-new', password: 'correct horse' }, auth.createSession({ ip, device: 'test' }), ip);
      assert.equal(r.status, 429, 'past the limit even the right password waits, exactly as at sign-in');
      assert.equal(cfg.accessToken, 'EAA-old');
    });
  });

  testAsync('a saved change answers with the IDs now in force, never the token, so the form re-seeds from them', async () => {
    await withSettings(async token => {
      const r = await postConfig({ phoneNumberId: '100000000000002', password: 'correct horse' }, token);
      assert.equal(r.ok, true, r.error);
      assert.deepEqual([r.phoneNumberId, r.wabaId], ['100000000000002', '200000000000001'],
        'the screen keeps the sign-in copy otherwise, and its next blur quietly put the old ID back');
      assert.equal(JSON.stringify(r).includes('EAA-old'), false, 'the token never travels back to the page');
    });
  });

  test('Settings asks for the password inside the card, and a blur never sends its event as the password', () => {
    const src = require('node:fs').readFileSync(require('path').join(__dirname, 'public/views/settings.jsx'), 'utf8');
    assert.doesNotMatch(src, /onBlur=\{saveCreds\}/, 'onBlur hands its handler an event, which would be posted as the password');
    assert.match(src, /confirm\?\.card === 'creds' && <PasswordConfirm/);
    assert.match(src, /confirm\?\.card === 'fwd' && <PasswordConfirm/);
    assert.match(src, /setAccount\(a => \(\{ \.\.\.\(a \|\| \{\}\), phoneNumberId: r\.phoneNumberId/,
      'a saved ID goes back into the app-wide account, which every later visit and Cancel re-seeds from');
    const app = require('node:fs').readFileSync(require('path').join(__dirname, 'public/app.jsx'), 'utf8');
    assert.match(app, /ss, account, setAccount,/, 'and the app hands Settings the setter');
  });
}

console.log('\nExpress 5 — the wiring answers as it did on Express 4');
{
  const express = require('express');
  const { CFG } = require('./src/config');
  const { lastStop, spaShell } = require('./server');
  const withApp = async (a, fn) => {
    const s = http.createServer(a);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${s.address().port}`); } finally { s.close(); }
  };
  const withReal = async fn => {
    const savedPw = CFG.appPassword;
    CFG.appPassword = 'test-password';
    try { return await withApp(app, base => fn(base, { cookie: `wa_session=${createSession()}` })); }
    finally { CFG.appPassword = savedPw; }
  };

  testAsync('the dashboard page answers "/" and a deep link; an unknown /api path is JSON, not the page', async () => {
    await withReal(async (base, cookie) => {
      for (const p of ['/', '/inbox/919000000001']) {
        const r = await fetch(base + p);
        assert.equal(r.status, 200, `${p}: the catch-all must still serve the page — Express 5 refuses a bare '*'`);
        assert.match(r.headers.get('content-type'), /text\/html/, `${p}: it is the page, not a JSON answer`);
      }
      const r = await fetch(`${base}/api/no-such-thing`, { headers: cookie });
      assert.equal(r.status, 404);
      assert.match((await r.json()).error, /No such endpoint/, 'a mistyped endpoint is a JSON 404 a client can tell from success');
    });
  });

  testAsync('the page is served from an install folder that sits under a dot-folder', async () => {
    const fs = require('fs'), os = require('os'), pathx = require('path');
    const dir = pathx.join(fs.mkdtempSync(pathx.join(os.tmpdir(), 'spa-')), '.apps', 'wa', 'public');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pathx.join(dir, 'index.html'), '<!DOCTYPE html><p>shell</p>');
    const a = express(); a.get('/{*splat}', spaShell(dir)); a.use(lastStop);
    try {
      await withApp(a, async base => {
        const r = await fetch(`${base}/inbox/919000000001`);
        assert.equal(r.status, 200, 'Express 5 refuses a whole path through a dot-folder: ~/.apps or a worktree answered every deep link 404');
        assert.match(await r.text(), /shell/);
      });
    } finally { fs.rmSync(pathx.dirname(pathx.dirname(pathx.dirname(dir))), { recursive: true, force: true }); }
  });

  testAsync('a POST with no body reaches the route as an empty object, as Express 4 gave it', async () => {
    await withReal(async (base, cookie) => {
      const r = await fetch(`${base}/api/config`, { method: 'POST', headers: cookie });
      assert.equal(r.status, 200, 'Express 5 leaves req.body undefined, and every route destructures it — this was a 500');
      assert.equal((await r.json()).ok, true);
    });
  });

  testAsync('a malformed JSON body is a 400 in words, never a stack', async () => {
    await withReal(async (base, cookie) => {
      const r = await fetch(`${base}/api/config`, { method: 'POST', headers: { ...cookie, 'content-type': 'application/json' }, body: '{"delaySec":' });
      assert.equal(r.status, 400);
      const text = await r.text();
      assert.doesNotMatch(text, /at .+\.js:\d+|node_modules/, 'no stack trace and no host paths (C7)');
      assert.equal(typeof JSON.parse(text).error, 'string');
    });
  });

  testAsync('an error with a status Express cannot send, or a rejected async route, answers 500 in words', async () => {
    const a = express();
    a.get('/odd', (req, res, next) => next(Object.assign(new Error('/srv/app/secret.js boom'), { status: 1 })));
    a.get('/big', (req, res, next) => next(Object.assign(new Error('/srv/app/secret.js boom'), { status: 700 })));
    a.get('/gone', (req, res, next) => next(Object.assign(new Error('Not here'), { status: 404, expose: true })));
    a.get('/async', async () => { throw new Error('/srv/app/secret.js boom'); });
    a.use(lastStop);
    await withApp(a, async base => {
      for (const p of ['/odd', '/big', '/async']) {
        const r = await fetch(base + p);
        assert.equal(r.status, 500, `${p}: Express 5's res.status throws on a code it cannot send, which used to reach the default page with a stack`);
        assert.deepEqual(await r.json(), { error: 'Internal error' }, `${p}: a sentence, never a host path`);
      }
      const r = await fetch(`${base}/gone`);
      assert.equal(r.status, 404, 'a real error status passes through');
      assert.deepEqual(await r.json(), { error: 'Not here' });
    });
  });
}

// No build step means a syntax error in one view is found by the operator, as a
// blank app. The vendored Babel is the one the browser runs; a child process,
// because it wants a window global this process must not grow.
test('every frontend script compiles under the vendored Babel', () => {
  const script = `
    global.window = global; global.self = global; global.navigator = { userAgent: 'node' };
    const fs = require('fs'), path = require('path'), root = ${JSON.stringify(__dirname)};
    const Babel = require(path.join(root, 'public/vendor/babel.min.js'));
    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    const bad = [];
    for (const f of [...html.matchAll(/src="\\/([^"]+\\.jsx)"/g)].map(m => m[1])) {
      try { Babel.transform(fs.readFileSync(path.join(root, 'public', f), 'utf8'), { presets: ['react'] }); }
      catch (e) { bad.push(f + ': ' + e.message.split('\\n')[0]); }
    }
    process.stdout.write(JSON.stringify(bad));`;
  const out = require('child_process').execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [], 'a script that does not compile blanks the whole dashboard');
});

// The timer of AbortSignal.timeout does not keep Node running. A test that waits on it alone ended the whole run there, with
// exit code 0 and the tests after it never run, so this one holds the run open until the last test is through.
const running = setInterval(() => {}, 1000);
Promise.all(pending).then(() => {
  clearInterval(running);
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ''}\n`);
});
