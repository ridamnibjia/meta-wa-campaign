'use strict';
// Owner decision 2026-12: full customer numbers never reach the server log or the dashboard's live log (C8).

// "+" then 7–15 digits, separators allowed (+91 90000-00123, +1 (860) 555 1234).
const PLUS_NUMBER = /\+\d(?:[\s().-]?\d){6,14}(?![\d])/g;
// Any other run of 8–15 digits (wa.me/…, tel:…, bare wa_ids); 16+ digits are Meta's own ids and stay readable.
const BARE_RUN = /(?<!\d)\d{8,15}(?!\d)/g;
// A run explicitly labelled as an id is an instruction the operator must be able to copy (WABA_ID=…, id: …).
const LABELLED_ID = /(?:waba[_ ]id|phone[_ ]number[_ ]id|app[_ ]id|business[_ ]id|account|\bid)\s*[=:]?\s*$/i;

// Keeps enough to tell two people apart in a log (first four, last three), never enough to dial.
function maskDigits(d) {
  const head = Math.min(4, Math.max(0, d.length - 6));
  return `${d.slice(0, head)}${'•'.repeat(d.length - head - 3)}${d.slice(-3)}`;
}

function maskPhones(text) {
  const s = String(text ?? '');
  const plusMasked = s.replace(PLUS_NUMBER, m => '+' + maskDigits(m.replace(/\D/g, '')));
  return plusMasked.replace(BARE_RUN, (m, offset, whole) =>
    LABELLED_ID.test(whole.slice(Math.max(0, offset - 24), offset)) ? m : maskDigits(m));
}

module.exports = { maskPhones };
