'use strict';
// Owner decision 2026-12: full customer numbers never reach the server log or the dashboard's live log (C8).

// A "+"-prefixed number of 7–15 digits, or a bare run of 10–13 digits; Meta's own ids are 15+ digits and stay readable.
const PHONE_IN_TEXT = /\+\d{7,15}(?!\d)|(?<![\w+.:/-])\d{10,13}(?![\w])/g;

// Keeps enough to tell two people apart in a log (first four, last three), never enough to dial.
function maskNumber(match) {
  const plus = match.startsWith('+') ? '+' : '';
  const d = plus ? match.slice(1) : match;
  const head = Math.min(4, Math.max(0, d.length - 6));
  return `${plus}${d.slice(0, head)}${'•'.repeat(d.length - head - 3)}${d.slice(-3)}`;
}

const maskPhones = text => String(text ?? '').replace(PHONE_IN_TEXT, maskNumber);

module.exports = { maskPhones };
