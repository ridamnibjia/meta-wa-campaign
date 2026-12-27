'use strict';
// The add-on's own tests, on the real app with an in-memory database, throwaway folders and a stand-in for Meta: no network, no .env.
const os = require('node:os'), path = require('node:path'), fs = require('node:fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-code-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const KEY = 's'.repeat(64);
// Set before the app loads: dotenv never replaces a variable that is set, not even one set to ''.
Object.assign(process.env, {
  WA_DB_PATH: ':memory:', WA_UPLOAD_DIR: path.join(tmp, 'uploads'), WA_MEDIA_DIR: path.join(tmp, 'media'), WA_DATA_DIR: tmp,
  WA_MEDIA_MIN_FREE_BYTES: '0', WA_QUIET_HOURS: '0',
  ACCESS_TOKEN: 'test-token', PHONE_NUMBER_ID: 'test-phone', WABA_ID: 'test-waba', BUSINESS_ID: '', APP_ID: 'test-app', APP_SECRET: 'test-secret',
  APP_PASSWORD: 'a long test password', WEBHOOK_VERIFY_TOKEN: '', CLAMAV_ADDRESS: '', FRONTEND_URL: '', BIND_HOST: '', RENDER: '',
  ORDER_DISPATCH_KEY: '', SIGN_IN_CODE_KEY: KEY,
});
const assert = require('node:assert/strict');
const { app } = require('../../server');
const { db } = require('../../src/lib/db');
const { S } = require('../../src/state');
const { applyStatus } = require('../../src/services/messages');
const { WAIT, LIMITS, forget } = require('./send');
const { look, submit } = require('./submit');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
WAIT.firstWordMs = 60; WAIT.stepMs = 5; LIMITS.number = 4; LIMITS.all = 9;

// A stand-in for Meta. to: 'taken', {error}, {throws}, {report: code} a moment after it took the message.
const meta = ({ status = 'APPROVED', to = 'taken' } = {}) => {
  const json = (body, code = 200) => ({ ok: code < 400, status: code, json: async () => body });
  const g = { sent: [], created: [], n: 0, fetch: async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/message_templates') && opts.method === 'POST') { g.created.push(JSON.parse(opts.body)); return json({ id: '1', status: 'PENDING' }); }
    if (u.pathname.endsWith('/message_templates')) return json({ data: status ? [{ id: '1', name: 'sign_in_code', language: 'en', category: 'AUTHENTICATION', status, components: [] }] : [] });
    if (u.pathname.endsWith('/messages')) {
      g.sent.push(JSON.parse(opts.body));
      if (to.throws) throw to.throws;
      if (to.error) return json({ error: to.error }, 400);
      const wamid = `wamid.${++seq}`;
      if (to.report) setTimeout(() => applyStatus({ id: wamid, status: 'failed', timestamp: '1', errors: [{ code: to.report, title: 'Message undeliverable' }] }), 15);
      return json({ messages: [{ id: wamid }] });
    }
    return json({ display_phone_number: '+91 70000 00000', verified_name: 'Test', status: 'CONNECTED' });
  } };
  return g;
};
let seq = 0;
const real = global.fetch;
// The app on a real port; calls to Meta answered by the stand-in, the test's own passed through.
const online = async (how, fn) => {
  const g = meta(how), s = require('node:http').createServer(app);
  global.fetch = (url, opts) => (String(url).startsWith('http://127.0.0.1') ? real(url, opts) : g.fetch(url, opts));
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  forget();
  try { await fn(`http://127.0.0.1:${s.address().port}/api/sign-in-code`, g); } finally { global.fetch = real; s.closeAllConnections(); s.close(); }
};
const post = async (base, body, key = KEY) => {
  const r = await fetch(`${base}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
  return [r.status, await r.json()];
};
const TO = '+91 90000 12345', CODE = '408162';

test('a code goes out with the template, in the text and behind the copy button', () => online({}, async (base, g) => {
  assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'sent', words: '' }]);
  assert.equal(g.sent.length, 1);
  assert.equal(g.sent[0].to, '919000012345');
  assert.deepEqual(g.sent[0].template, { name: 'sign_in_code', language: { code: 'en' }, components: [
    { type: 'body', parameters: [{ type: 'text', text: CODE }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: CODE }] }] });
}));

test('the code is kept nowhere: not in the chat, the log or an answer', () => online({ to: { report: 131026 } }, async base => {
  const [, answer] = await post(base, { to: TO, code: CODE });
  assert.ok(!JSON.stringify(answer).includes(CODE), 'an answer that names the code would put it into the other system’s log');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
    assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(CODE), `${name} holds the code: whoever opens the dashboard could sign in with it`);
  assert.ok(!JSON.stringify(S.logs ?? S).includes(CODE), 'the log is on the dashboard');
}));

test('without the key, or with another, nothing is sent', () => online({}, async (base, g) => {
  for (const key of ['', 'x'.repeat(64), KEY.slice(1)]) assert.deepEqual(await post(base, { to: TO, code: CODE }, key), [401, { error: 'Wrong or missing key.' }]);
  assert.equal((await fetch(`${base}/ping`)).status, 401);
  assert.equal(g.sent.length, 0);
}));

test('a request that is not a number and a code is refused in words', () => online({}, async (base, g) => {
  for (const [body, words] of [[{ code: CODE }, /to must be/], [{ to: '12', code: CODE }, /to must be/], [{ to: ['919000012345'], code: CODE }, /to must be/],
    [{ to: TO }, /code must be/], [{ to: TO, code: '12' }, /code must be/], [{ to: TO, code: 'your account is closed' }, /code must be/], [{ to: TO, code: 408162 }, /code must be/]]) {
    const [status, { error }] = await post(base, body);
    assert.equal(status, 400);
    assert.match(error, words);
  }
  assert.equal(g.sent.length, 0);
}));

test('a number WhatsApp cannot deliver to is said so in Meta’s own words, with no guess at the cause', () => online({ to: { report: 131026 } }, async base => {
  assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'failed', number: true, words: 'xxxxxx2345: Meta error 131026, "Message undeliverable".' }]);
}));

test('a number the business has blocked is named too: it is about the number', () => online({ to: { error: { code: 130403, message: '(#130403) User blocked' } } }, async base => {
  assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'failed', number: true, words: 'xxxxxx2345: Meta error 130403, "User blocked".' }]);
}));

test('Meta has an error 0 too, an answer that gives no number is not taken for it, and a quote inside Meta’s words is given as \'', async () => {
  for (const [error, words] of [
    [{ code: 0, message: 'We were unable to authenticate the app user.' }, 'Meta error 0, "We were unable to authenticate the app user".'],
    [{ message: 'Something odd.' }, 'WhatsApp did not take the message: Something odd.'],
    [{ code: 132012, message: '(#132012) The value "5" is wrong. It must be a "text".' }, 'Meta error 132012, "The value \'5\' is wrong. It must be a \'text\'".'],
  ]) await online({ to: { error } }, async base => assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'failed', number: false, words }]));
});

test('a fault that is not the number’s is told apart', () => online({ to: { error: { code: 132001, message: '(#132001) Template name does not exist in the translation.' } } }, async base => {
  assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'failed', number: false, words: 'Meta error 132001, "Template name does not exist in the translation".' }]);
}));

test('Meta out of reach is a failure; an answer that got lost is not, as the code may have gone', async () => {
  await online({ to: { throws: Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }) } }, async base =>
    assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'failed', number: false, words: 'Meta could not be reached from the WhatsApp server.' }]));
  await online({ to: { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) } }, async base =>
    assert.deepEqual(await post(base, { to: TO, code: CODE }), [200, { state: 'unsure', words: 'WhatsApp gave no answer. The code may still arrive.' }]));
});

test('one number gets only so many codes an hour, whoever holds the key', () => online({}, async (base, g) => {
  for (let i = 0; i < LIMITS.number; i++) assert.equal((await post(base, { to: TO, code: CODE }))[0], 200);
  const [status, { error }] = await post(base, { to: '9000012345', code: CODE });
  assert.equal(status, 429);
  assert.match(error, /this number.*in the last hour/);
  assert.equal(g.sent.length, LIMITS.number);
  assert.equal((await post(base, { to: '+91 90000 54321', code: CODE }))[0], 200, 'another number is not held up');
}));

test('all numbers together too', () => online({}, async (base, g) => {
  for (let i = 0; i < LIMITS.all; i++) assert.equal((await post(base, { to: `+91 90000 ${10000 + i}`, code: CODE }))[0], 200);
  const [status, { error }] = await post(base, { to: '+91 91111 11111', code: CODE });
  assert.equal(status, 429);
  assert.match(error, /in the last hour/);
  assert.equal(g.sent.length, LIMITS.all);
}));

test('ping says how the number and the template stand', () => online({ status: 'PENDING' }, async base => {
  const r = await fetch(`${base}/ping`, { headers: { Authorization: `Bearer ${KEY}` } });
  assert.deepEqual([r.status, await r.json()], [200, { phone: '+91 70000 00000', name: 'Test', status: 'CONNECTED', template: 'PENDING' }]);
}));

test('the template is submitted as Meta wants a code template, and only when Meta does not have it', async () => {
  await online({ status: null }, async (_base, g) => {
    assert.equal(await look(), null);
    assert.equal(await submit(), 'PENDING');
    assert.deepEqual(g.created, [{ name: 'sign_in_code', language: 'en', category: 'AUTHENTICATION', message_send_ttl_seconds: 300, components: [
      { type: 'BODY', add_security_recommendation: true }, { type: 'FOOTER', code_expiration_minutes: 5 },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' }] }] }]);
  });
  await online({}, async (_base, g) => { assert.equal(await submit(), 'APPROVED'); assert.equal(g.created.length, 0); });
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
