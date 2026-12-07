'use strict';
// Owner decision 2026-12: full customer numbers never reach the server log, the live log or the audit trail (C8).

// "+" then 7–15 digits, any run of up to three separators between them (+91 - 90000 00123, +1 (860) 555 1234).
const PLUS_NUMBER = /\+[\s(]{0,2}\d(?:[\s().-]{0,3}\d){6,14}(?!\d)/g;
// Digit groups split by spaces, hyphens or parens (90000 00123, (987) 654-3210); dots are left to IP addresses.
const GROUPED = /(?<![\w+•.:])\(?\d{2,5}\)?(?:[ -]{1,3}\(?\d{1,5}\)?){1,5}(?![\w•:])/g;
// Any other run of 8–15 digits (wa.me/…, tel:…, bare wa_ids); 16+ digits are Meta's own ids and stay readable.
const BARE_RUN = /(?<![\d•])\d{8,15}(?![\d•])/g;
// Exact Meta id labels only, directly before the number, so an operator can copy the id into .env.
const LABELLED_ID = /(?:waba[_ ]id(?: resolved)?|phone[_ ]number[_ ]id|app[_ ]id|business[_ ]id|account)\s*[=:(]?\s*$/i;
// Meta's ids are 15–16 digits; a phone (12 for India) is never exempt, whatever precedes it.
const META_ID_MIN = 14;

// Keeps enough to tell two people apart in a log (first four, last three), never enough to dial.
function maskDigits(d) {
  const head = Math.min(4, Math.max(0, d.length - 6));
  return `${d.slice(0, head)}${'•'.repeat(d.length - head - 3)}${d.slice(-3)}`;
}
const labelled = (whole, offset, digits) =>
  digits >= META_ID_MIN && LABELLED_ID.test(whole.slice(Math.max(0, offset - 32), offset));

function maskPhones(text) {
  const s = String(text ?? '');
  return s
    .replace(PLUS_NUMBER, m => '+' + maskDigits(m.replace(/\D/g, '')))
    .replace(GROUPED, (m, offset, whole) => {
      const d = m.replace(/\D/g, '');
      return d.length >= 10 && d.length <= 15 && !labelled(whole, offset, d.length) ? maskDigits(d) : m;
    })
    .replace(BARE_RUN, (m, offset, whole) => (labelled(whole, offset, m.length) ? m : maskDigits(m)));
}

module.exports = { maskPhones };
