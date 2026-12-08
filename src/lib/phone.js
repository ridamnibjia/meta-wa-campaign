'use strict';
const { LOCALE } = require('../config');

// Meta requires numbers without a + prefix, e.g. 919000000001 for Indian numbers.
// Anything already carrying a country code passes through untouched — which is
// why CSV-FORMAT.md tells people to always include one. The bare-10-digit branch
// below has to guess a country, and it guesses India.
//
// Returns { d, guessed, shortPlus } rather than a bare string — `guessed` is
// true only for the two branches below that ASSUMED India (bare 10 digits, or
// a leading zero, prefix or not). `shortPlus` is true for the one case that is
// flagged but never corrected: an explicit "+" in front of exactly 10 digits
// shaped like an Indian mobile. parseCSV sums both into `guessedCountry` and
// `shortPlus` and the upload route says so out loud (routes/contacts.js),
// because a guess — or an unfixed number this likely to be wrong — must not be
// silent. normalizePhone stays the public, digit-string-or-null contract every
// other caller in src/ already relies on; neither flag leaves this file except
// through parseCSV's counts.
// `cc` is the business's DEFAULT_COUNTRY_CODE: India's own shape rules run only for 91, and null guesses nothing.
function normalize(raw, cc = LOCALE.countryCode) {
  if (!raw) return null;
  let s = String(raw).trim();
  // A user ID is not a number: stripped of letters it dials a stranger (US.1234567890 → 911234567890).
  if (isBsuid(s)) return null;
  // Excel's 9.19E+11 has already lost digits; read as digits it is 91911 or a 14-digit stranger (B10).
  if (EXCEL_SCI.test(s)) return null;
  // Excel's 9000000001.0 is a number format, not a digit: kept, it dials 90000000010 (B10).
  const excelDecimal = EXCEL_DECIMAL.test(s);
  if (excelDecimal) s = s.replace(EXCEL_DECIMAL, '$1');
  let d = s.replace(/\D/g, '');
  if (!d || d.length < 7) return null;
  // 00 is the international access prefix European and Gulf exports dial
  // instead of +. No real E.164 country code starts with 0, so a number long
  // enough to still hold a country code after two digits are stripped is
  // always the access prefix, never part of the number.
  const strippedZeroZero = d.length > 11 && d.startsWith('00');
  if (strippedZeroZero) d = d.slice(2);
  // An explicit + or a stripped 00 means the digits that are left ARE the
  // whole E.164 number, country code included — there is nothing left here
  // for the bare 10-digit India guess to improve on. Without this, a Danish
  // "+45 1234 5678" is 10 raw digits, the same length as a bare Indian
  // mobile, and the d.length === 10 branch below prepended 91 onto a number
  // that already named its own country: 914512345678, a wrong number nobody
  // owns, not Denmark and not India either.
  //
  // Two exceptions, both about a prefix that turned out not to be real:
  //  · a leading zero survives an explicit prefix (below) — no E.164 country
  //    code starts with 0, so "+0…" or "00…" in front of one never named a
  //    country at all, and the Indian trunk-zero reading is the only one left.
  //  · "+" in front of exactly 10 digits shaped like an Indian mobile
  //    (shortPlus, below) is not re-guessed — the same shape is a real
  //    Singapore, New Zealand or Maldives number — but is flagged for the
  //    operator, because it is also the single most common way the 91 goes
  //    missing: the phone's own dialer wants "+" then the local number, and
  //    the country code is the part that gets forgotten.
  const explicitPrefix = /^\+/.test(s) || strippedZeroZero;
  if (cc !== '91') return normalizeElsewhere(d, explicitPrefix, cc, excelDecimal);
  // Two toll-free rules, independent of each other. This one is raw-digit
  // pattern matching and only trustworthy when the country is UNKNOWN — an
  // explicit + means it is not: +1 860 is Hartford, Connecticut, a real area
  // code that collides with the Indian 1860 service-line prefix in bare digits.
  // Stays ahead of the guess below: a bare number shaped like this is rejected
  // before it is ever considered for a 91 prefix.
  if (!/^\+/.test(s) && /^1(800|860|900)/.test(d)) return null;
  // Read off `d` before either guess below can change its length — see
  // shortPlus's own paragraph above.
  const shortPlus = /^\+/.test(s) && !strippedZeroZero && d.length === 10 && /^[6-9]/.test(d);
  let guessed = false;
  if (!explicitPrefix && d.length === 10) { d = '91' + d; guessed = true; }          // 10-digit Indian
  if (d.length === 11 && d[0] === '0')    { d = '91' + d.slice(1); guessed = true; } // 0xxxxxxxxxx, prefix or not
  // The Indian toll-free/shared-cost lines this rule actually exists for,
  // however they are written — checked AFTER the guess, against the number as
  // it will actually be dialled. Checked against the pre-guess digits instead,
  // a bare 10-digit mobile that merely STARTS with "91" + 1800/1860/1900 as raw
  // digits (9118001234, say — no country code yet, just a coincidence of
  // digits) was misread as the +91 1800 line, while the same person written
  // with a leading zero (09118001234: strip the 0, prefix 91 — the OTHER guess
  // branch) reached this same final number and was untouched — one person, two
  // spellings, two answers. Once we are looking at the guessed/explicit
  // result, country code 91 is no longer in doubt, so a leading + still does
  // not exempt it.
  if (/^91(1800|1860|1900)/.test(d)) return null;
  // 11 is a floor sized for the guessed branches: a 10-digit Indian mobile
  // plus the 91 this function just prepended. It is the wrong floor for a
  // number that named its own (shorter) country code and was never guessed
  // at — E.164's own bound is a two-digit country code plus as few as six
  // subscriber digits, eight total, so that is the floor once the prefix was
  // explicit rather than assumed.
  if (d.length < (explicitPrefix ? 8 : 11) || d.length > 15) return null;
  return { d, guessed, shortPlus, excelDecimal };
}
const normalizePhone = raw => normalize(raw)?.d ?? null;

// Outside India: a trunk zero becomes the business's code (a guess, counted); everything else must already carry its own.
function normalizeElsewhere(d, explicitPrefix, cc, excelDecimal) {
  let guessed = false;
  if (d[0] === '0') {
    if (!cc) return null;
    d = cc + d.slice(1); guessed = true;
  }
  if (d.length < (explicitPrefix || guessed ? 8 : 11) || d.length > 15) return null;
  return { d, guessed, shortPlus: false, excelDecimal };
}

// Only a bare run of digits ending .0 is Excel's decimal; a dotted 06.12.34.56.00 is a separator style.
const EXCEL_DECIMAL = /^(\+?\d+)\.0+$/;
// 9.19E+11, 9,19E+11 (a comma-decimal locale), 9.19e11.
const EXCEL_SCI = /^\+?\d+(?:[.,]\d+)?e\+?\d+$/i;
const sciReason = raw => `Excel wrote this number as ${raw}, which has lost digits — `
  + 'format the phone column as Text (or Number with no decimals), re-enter the numbers and save the CSV again';

// Meta's business-scoped user ID: country code, a dot, then up to 128 letters/digits (parents add "ENT.").
const BSUID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;
const isBsuid = s => typeof s === 'string' && BSUID.test(s);

// A number that is ALREADY complete (from Meta or our own rows): digits only, never a country guess (B1).
function canonicalPhone(x) {
  const s = String(x ?? '').trim();
  if (!s || /[A-Za-z]/.test(s)) return null;
  const d = s.replace(/\D/g, '');
  return d.length >= 7 && d.length <= 15 ? d : null;
}

// +1 area codes outside the US (Canada, Bermuda, the Caribbean nations): they share +1 but not Meta's US marketing pause.
// ponytail: a fixed list; a new Canadian overlay missing here reads as US until it is added.
const NON_US_NANP = new Set(('204 226 236 249 250 257 263 273 289 306 343 354 365 367 368 382 403 416 418 428 431 437 438 450 '
  + '468 474 506 514 519 548 579 581 584 587 600 604 613 622 633 639 644 647 655 672 677 683 688 705 709 742 753 778 '
  + '780 782 807 819 825 867 873 879 902 905 942 '
  + '242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876').split(' '));
// A complete key that is a US number: +1, a valid area code and exchange, and an area code not on the list above.
const isUsNumber = k => typeof k === 'string' && /^1[2-9]\d{2}[2-9]\d{6}$/.test(k) && !NON_US_NANP.has(k.slice(1, 4));

// Who a machine-supplied identity is: a canonical phone, or a BSUID kept verbatim.
const personKey = x => (isBsuid(x) ? x : canonicalPhone(x));

// A key as a person reads it, and as the log masker finds it: +digits for a phone, a BSUID as itself.
const displayId = k => (isBsuid(k) ? k : `+${k}`);

// Who wrote, for a human: "Asha (+6591234567)", or "Marco (@marco.k)" for a username user — never "+US.…".
function whoLabel(key, name, username) {
  const id = isBsuid(key) ? (username ? `@${username}` : 'a WhatsApp username user') : `+${key}`;
  return name && name !== key ? `${name} (${id})` : id;
}

// Meta addresses a username user by "recipient"; if "to" is also present it wins, so it must be absent.
const addressee = k => (isBsuid(k) ? { recipient: k } : { to: k });

// Excel's "Unicode CSV" and several CRM exports are UTF-16 with a BOM. Decoded
// as UTF-8 every character grows a NUL neighbour, no header check can match,
// and a thousand-row file loads zero contacts with nothing saying why. The BOM
// is the one reliable signal, so it picks the decoder; a plain UTF-8 BOM is
// stripped because it otherwise glues itself to the first header.
function decodeCsv(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return Buffer.from(buffer.subarray(2)).swap16().toString('utf16le');
  }
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Excel writes ";" between fields on every locale where "," is the decimal
// mark, and some tools emit tabs. Splitting a ";" file on "," yielded one field
// per line — and the digits of the WHOLE line, the name's included, then
// normalized into a plausible-looking wrong number, which is a message to a
// stranger rather than a dropped row. Counted on the header line only, outside
// quotes; comma wins ties because it is the format's own default.
function sniffDelimiter(text) {
  const eol  = text.indexOf('\n');
  const line = eol < 0 ? text : text.slice(0, eol);
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false, field = '';
  for (const c of line) {
    // The tokenizer's rule: only a quote that opens a field quotes it (B5).
    if (c === '"' && (quoted || !field.trim())) quoted = !quoted;
    else if (!quoted && c in counts) { counts[c]++; field = ''; }
    else field += c;
  }
  let best = ',';
  if (counts[';']  > counts[best]) best = ';';
  if (counts['\t'] > counts[best]) best = '\t';
  return best;
}

// The whole file in one pass, RFC 4180: a quoted field may contain the
// delimiter, doubled quotes, and NEWLINES. The old per-line splitter handled
// the first two and not the third — and the third is routine, because Google
// Contacts and most CRMs export Notes and Address columns with embedded
// newlines. A thousand-row file quietly parsed to two thirds of itself, the
// broken rows reported as "no usable phone number" when the real fault was the
// split, and the rows AFTER a broken one could shift a stray digit column into
// the phone slot.
function tokenizeCsv(text, delim) {
  const rows = [];
  let row = [], field = '', quoted = false, any = false, opened = false;
  const endField = () => { row.push(field.trim()); field = ''; opened = false; };
  const endRow = () => {
    if (any || field.trim()) { endField(); rows.push(row); }
    row = []; field = ''; any = false; opened = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') { field += c; continue; }
      if (text[i + 1] === '"') { field += '"'; i++; continue; }
      quoted = false;
    // Only a quote that OPENS a field quotes it; mid-field it is a character (4" pipes), or it swallows every row after it (B5).
    } else if (c === '"' && !field.trim() && !opened) { quoted = true; opened = true; field = ''; }
    else if (c === delim) { endField(); any = true; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else field += c;
  }
  endRow();
  return rows;
}

// Google Contacts has emitted "Phone 1 - Value" for years; older exports said
// "Mobile Phone"; WhatsApp-first lists say "WhatsApp Number"; plenty of
// hand-made sheets say "Contact No". Take every column whose header names a
// phone, in the order they appear. `seen` in parseCSV keeps the same person
// from being messaged twice when two of those columns hold the same number.
//
// Deliberately NOT matched: a bare "Number". An account or membership number is
// often 11 digits, which normalizePhone would accept — and the failure mode is
// messaging a stranger, not dropping a row. A file whose only numbers live
// under such a header still loads, but through the value sniff in parseCSV,
// which runs only when NO header names a phone and is reported out loud.
const isPhoneHeader = h => /phone|mobile|whatsapp/i.test(h) || /contact\s*(no\b|num|#)/i.test(h);

// Returns the skipped rows as well as the contacts. A row that yields no usable
// number is the operator's problem to see, not ours to swallow: uploading 500
// rows and being told "480 contacts" with no mention of the other 20 is how a
// broken export goes unnoticed for a whole campaign.
//
// Also returned: `headers` (what the file actually called its columns, so a
// refusal can name them instead of shrugging), `guessedPhone` (non-null when
// no header named a phone and the numbers were found by their VALUES — a guess
// the operator is told about, because the preview is where they can check it),
// `guessedCountry` (how many numbers carried no country code and were assumed
// +91 — a second, independent guess: a file can have a perfectly named phone
// column and still be full of bare 10-digit numbers), and `shortPlus` (how
// many carried a "+" and exactly 10 digits shaped like an Indian mobile —
// dialled as written, never guessed, but just as worth a second look).
function parseCSV(buffer) {
  const text = decodeCsv(buffer);
  const rows = tokenizeCsv(text, sniffDelimiter(text));
  // The same keys as the normal return: the route destructures all of them, and
  // an empty file that omits `duplicates` threw a TypeError AFTER a fresh empty
  // run had already been staged and made current.
  if (!rows.length) return { contacts: [], skipped: [], duplicates: [], headers: [], guessedPhone: null, guessedCountry: 0, shortPlus: 0, excelDecimal: 0, sciNotation: 0 };

  let hdr = rows[0];
  let start = 1;
  let guessedPhone = null;
  let phoneCols = hdr.map((h, i) => (isPhoneHeader(h) ? i : -1)).filter(i => i >= 0);

  if (!phoneCols.length) {
    // A "header" that itself dials is not a header. A bare list of numbers with
    // no header row is a file real people upload, and eating its first contact
    // as a header meant the whole file loaded nothing.
    if (hdr.some(c => normalizePhone(c))) { start = 0; hdr = []; }
    // No header names a phone, so find the column(s) that hold dialable VALUES:
    // ≥90% of the first fifty non-empty cells normalize. This is a guess about
    // which digits are phone numbers — hence `guessedPhone`, which the upload
    // route says out loud, because only the operator can check the preview.
    const sample = rows.slice(start, start + 50);
    const width  = Math.max(0, ...sample.map(r => r.length));
    for (let col = 0; col < width; col++) {
      let seen = 0, dials = 0;
      for (const r of sample) {
        const v = r[col];
        if (!v) continue;
        seen++;
        if (normalizePhone(v)) dials++;
      }
      if (seen > 0 && dials / seen >= 0.9) phoneCols.push(col);
    }
    if (phoneCols.length) {
      guessedPhone = start === 0
        ? 'their values — the file has no header row'
        : 'their values under ' + phoneCols.map(i => `"${hdr[i] || `column ${i + 1}`}"`).join(', ');
    }
  }

  const firstI = hdr.findIndex(h => /^first.?name/i.test(h));
  const lastI  = hdr.findIndex(h => /^last.?name/i.test(h));
  let   nameI  = hdr.findIndex(h => /name/i.test(h));
  // Headerless file: the first non-phone column with anything in it is the best
  // guess at a name, so a two-column "Asha,+91…" list reads naturally.
  if (start === 0 && nameI < 0 && rows[0]) {
    nameI = rows[0].findIndex((v, i) => v && !phoneCols.includes(i));
  }

  // Every column that is not a name and not a phone, kept verbatim under its own
  // header. Nothing reads these yet — contacts.fields_json just stores them, so
  // a later phase that wants "{{2}} is their city" does not need a re-upload of
  // a file the operator may no longer have.
  const extraCols = hdr.map((h, i) => i)
    .filter(i => i !== firstI && i !== lastI && i !== nameI && !phoneCols.includes(i) && hdr[i]);

  // `seen` maps a normalized number to the row it first appeared on, so a
  // duplicate can be REPORTED rather than only dropped. Collapsing them is
  // right — messaging one person twice in one campaign is the worst outcome
  // here — but doing it in silence meant an operator uploaded 800 rows, was
  // told "775 contacts", and had no way to learn where the other 25 went. A
  // file that lost 25 rows to a broken export and one that lists 25 dealers
  // twice look identical from the outside, and only one of them is fine.
  const contacts = [], skipped = [], duplicates = [], seen = new Map();
  let guessedCountry = 0, shortPlus = 0, excelDecimal = 0, sciNotation = 0;
  for (let i = start; i < rows.length; i++) {
    const p = rows[i];
    // A modern Google export splits the name across two columns; an older one
    // has a single column. Joining is what keeps "Asha Rao" from becoming "Asha".
    const name = (firstI >= 0
      ? [p[firstI], lastI >= 0 ? p[lastI] : ''].filter(Boolean).join(' ')
      : (nameI >= 0 ? p[nameI] : '')).trim() || 'Contact';

    const fields = {};
    for (const col of extraCols) if (p[col]) fields[hdr[col]] = p[col];

    let usable = false, sci = null;
    for (const col of phoneCols) {
      const raw = p[col] || '';
      if (!raw) continue;
      if (EXCEL_SCI.test(raw)) { sci = sci || raw; continue; }
      // normalize() rather than normalizePhone() here, because this loop is the
      // one place that can say WHICH rows the +91 guess actually fired for.
      const norm = normalize(raw);
      if (!norm) continue;
      const { d, guessed, shortPlus: isShortPlus, excelDecimal: isExcelDecimal } = norm;
      usable = true;                       // the row had a number; a duplicate
      if (seen.has(d)) {                   // is not a row that failed to parse
        duplicates.push({ row: i + 1, name, dialStr: d, firstRow: seen.get(d) });
        continue;
      }
      seen.set(d, i + 1);
      // Counted here, not above: two different spellings of the same number
      // (a bare 10-digit and a leading-zero one, say) can both trigger the
      // guess, and only the first becomes a contact. Counting the duplicate too
      // would let guessedCountry exceed contacts.length, and the upload route's
      // "N of TOTAL numbers" log line would stop making sense. Same rule for
      // shortPlus, for the same reason.
      if (guessed) guessedCountry++;
      if (isShortPlus) shortPlus++;
      if (isExcelDecimal) excelDecimal++;
      contacts.push({ name, phone: raw, dialStr: d, fields });
    }
    if (!usable && sci) sciNotation++;
    if (!usable) skipped.push({ row: i + 1, name, reason: sci ? sciReason(sci) : 'no usable phone number in this row' });
  }
  return { contacts, skipped, duplicates, headers: hdr, guessedPhone, guessedCountry, shortPlus, excelDecimal, sciNotation };
}

// A profile name is customer-typed: control chars become spaces, and a formula lead (even after spaces) gets an apostrophe.
function csvField(v) {
  const clean = String(v).replace(/[\u0000-\u001f]/g, ' ');
  const safe  = /^\s*[=+\-@]/.test(clean) && !/^[+-]?\d+(\.\d+)?$/.test(clean) ? `'${clean}` : clean;
  return /[",]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

module.exports = { normalize, normalizePhone, canonicalPhone, isBsuid, isUsNumber, personKey, displayId, whoLabel, addressee, parseCSV, csvField };
