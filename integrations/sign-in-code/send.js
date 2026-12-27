'use strict';
// Sends one sign-in code to one number. The code is written down nowhere here: whoever reads the chat, the log or a backup of this app could sign in with it.
const { CFG } = require('../../src/config');
const { db } = require('../../src/lib/db');
const { requestNeverSent } = require('../../src/lib/errors');
const { graphSend } = require('../../src/services/graph');
const { recordOutbound } = require('../../src/services/messages');
const { log, sleep } = require('../../src/state');
const { NAME, LANGUAGE } = require('./template');

const HOUR = 60 * 60 * 1000;
// Codes an hour. The other system has limits of its own, tighter ones: these hold when its key is in the wrong hands.
const LIMITS = { number: 10, all: 100 };
// How long WhatsApp's first word is waited for: it takes a message, and says a moment later that it cannot deliver it.
const WAIT = { firstWordMs: 5000, stepMs: 200 };
const ABOUT_THE_NUMBER = new Set([130403, 131026, 131021, 131030, 131050]);

const statusQ = db.prepare('SELECT status, error_code AS code, error_title AS title FROM messages WHERE wamid = ?');
const masked = to => `xxxxxx${to.slice(-4)}`;

let gone = [];   // [{to, at}] of the last hour. In memory: a restart forgets it, and the other system's limits still hold
const forget = () => { gone = []; };

// Why this number gets no code now, or null.
function tooMany(to, now = Date.now()) {
  gone = gone.filter(g => now - g.at < HOUR);
  if (gone.filter(g => g.to === to).length >= LIMITS.number) return `${LIMITS.number} codes were sent to this number in the last hour. Try again later.`;
  return gone.length >= LIMITS.all ? `${LIMITS.all} codes were sent in the last hour. Try again later.` : null;
}

// code: of Meta's error. They begin at 0, so an answer that gives none has null. A quote inside Meta's words becomes ', as they are given in quotes.
function failed(to, code, title) {
  const words = String(title ?? '').replace(/\s+/g, ' ').trim().replace(/^\(#\d+\)\s*/, '').replace(/\.+$/, '').slice(0, 300).replace(/"/g, "'") || 'no reason given';
  const number = ABOUT_THE_NUMBER.has(code);
  const says = code === null ? `WhatsApp did not take the message: ${words}.` : `Meta error ${code}, "${words}".`;
  const answer = { state: 'failed', number, words: `${number ? `${masked(to)}: ` : ''}${says}` };
  log('warn', `sign-in code: not sent. ${answer.words}`);
  return answer;
}

// {state: 'sent' | 'failed' | 'unsure', words, number}: how it went, as the other system reads it (README.md).
async function send(to, code) {
  gone.push({ to, at: Date.now() });
  const text = [{ type: 'text', text: code }];
  let data;
  try {
    ({ data } = await graphSend('POST', `${CFG.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
      template: { name: NAME, language: { code: LANGUAGE }, components: [
        { type: 'body', parameters: text },
        { type: 'button', sub_type: 'url', index: '0', parameters: text },
      ] },
    }));
  } catch (e) {
    if (requestNeverSent(e)) return { state: 'failed', number: false, words: 'Meta could not be reached from the WhatsApp server.' };
    data = null;   // a timeout, a reset or an unreadable answer
  }
  if (data?.error) return failed(to, data.error.code ?? null, data.error.message);
  const wamid = data?.messages?.[0]?.id;
  if (!wamid) return { state: 'unsure', words: 'WhatsApp gave no answer. The code may still arrive.' };
  recordOutbound({ wamid, waId: to, name: null, type: 'template', body: '[sign-in code] The code itself is not kept.' });
  const until = Date.now() + WAIT.firstWordMs;
  while (statusQ.get(wamid)?.status === 'accepted' && Date.now() < until) await sleep(WAIT.stepMs);
  const now = statusQ.get(wamid);
  if (now?.status === 'failed') return failed(to, now.code, now.title);
  return { state: 'sent', words: '' };
}

module.exports = { send, tooMany, forget, LIMITS, WAIT };
