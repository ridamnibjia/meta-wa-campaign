'use strict';
// What kind of trouble is this file? Answered from three signals, because each
// one alone is a lie waiting to happen:
//
//   mime      — a string the sender chose. Free to forge.
//   extension — a string the sender chose. Free to forge.
//   bytes     — what the file actually is. Forging these means actually being
//               the harmless thing, which is the point.
//
// The worst verdict wins. That is what catches invoice.pdf whose first two
// bytes are MZ, and it is why this file exists rather than a longer allowlist.
//
// Pure: no I/O, and the only require is ./schedule's IST offset, which is pure
// too. Everything here is testable without a database, a socket or a temp
// directory.

const { IST_OFFSET_MS } = require('./schedule');

const TIERS = ['safe', 'ok', 'warn', 'block'];
const RANK  = Object.fromEntries(TIERS.map((t, i) => [t, i]));
const worst = (a, b) => (RANK[a] >= RANK[b] ? a : b);

// WhatsApp voice notes arrive as "audio/ogg; codecs=opus" and browsers send
// "text/plain; charset=utf-8". Every table below holds bare types.
const bareMime = m => String(m || '').split(';')[0].trim().toLowerCase();

// ── Signal 1: the declared mime ────────────────────────────────────────────────
const MIME_TIER = new Map(Object.entries({
  'image/jpeg': 'safe', 'image/png': 'safe', 'image/webp': 'safe', 'image/gif': 'safe',
  'audio/aac': 'safe', 'audio/mpeg': 'safe', 'audio/mp4': 'safe', 'audio/ogg': 'safe',
  'audio/amr': 'safe', 'video/mp4': 'safe', 'video/3gpp': 'safe',
  // A video shared as a document keeps its original container. iPhone sends
  // video/quicktime and Android browsers send video/webm; both were absent, so
  // they voted `ok` as unrecognised and could never preview however clean their
  // bytes were. Every browser this dashboard supports plays both.
  'video/quicktime': 'safe', 'video/webm': 'safe', 'video/x-matroska': 'safe',

  'application/pdf': 'ok', 'text/plain': 'ok',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'ok',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'ok',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'ok',
  'application/vnd.oasis.opendocument.text': 'ok',
  'application/vnd.oasis.opendocument.spreadsheet': 'ok',

  'application/zip': 'warn', 'application/x-zip-compressed': 'warn',
  'application/x-rar-compressed': 'warn', 'application/vnd.rar': 'warn',
  'application/x-7z-compressed': 'warn', 'application/gzip': 'warn',
  'application/x-gzip': 'warn', 'application/x-tar': 'warn',
  'text/csv': 'warn', 'application/rtf': 'warn', 'text/rtf': 'warn',
  'application/xml': 'warn', 'text/xml': 'warn',
  'application/msword': 'warn', 'application/vnd.ms-excel': 'warn',
  'application/vnd.ms-powerpoint': 'warn',
  'application/vnd.ms-word.document.macroenabled.12': 'warn',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'warn',
  'application/vnd.ms-powerpoint.presentation.macroenabled.12': 'warn',

  'text/html': 'block', 'application/xhtml+xml': 'block', 'image/svg+xml': 'block',
  'text/javascript': 'block', 'application/javascript': 'block',
  'application/x-msdownload': 'block', 'application/x-msdos-program': 'block',
  'application/x-executable': 'block', 'application/x-dosexec': 'block',
  'application/vnd.microsoft.portable-executable': 'block',
  'application/vnd.android.package-archive': 'block',
  'application/java-archive': 'block', 'application/x-sh': 'block',
  'application/x-apple-diskimage': 'block', 'application/x-iso9660-image': 'block',
}));

// ── Signal 2: the filename extension ───────────────────────────────────────────
// The `block` line is the one worth arguing about, and it is deliberately short
// on judgement: anything a double-click can execute, mount, or hand to a script
// host. Move an entry between lines to change the policy — nothing else in the
// app hard-codes an extension.
const EXT_TIER = new Map();
const put = (tier, list) => list.split(' ').forEach(e => EXT_TIER.set('.' + e, tier));
put('safe',  'jpg jpeg png webp gif mp3 m4a aac ogg oga opus amr mp4 3gp 3gpp mov webm mkv wav');
put('ok',    'pdf txt docx xlsx pptx odt ods odp');
put('warn',  'zip rar 7z gz tgz tar bz2 xz csv rtf xml doc xls ppt docm xlsm pptm dotm xltm xlsb');
put('block', 'exe msi bat cmd com scr pif vbs vbe js jse mjs wsf wsh ps1 psm1 jar apk '
           + 'dmg pkg app lnk url iso img hta reg sh bash zsh msc cpl gadget scf '
           + 'html htm xhtml svg svgz mht mhtml chm jnlp');

// The one attacker-controlled string that reaches a filesystem path. Everything
// outside [a-z0-9] is dropped rather than escaped: a real extension has never
// needed a character outside it, so there is nothing to trade away.
//
// Trailing dots and spaces come off first, because Windows drops them when it
// saves a file: "evil.bat." lands on the operator's disk as evil.bat. Read as
// written, that name had NO extension, so the gate never judged the .bat the
// disk would run — the risk verdict and the saved file disagreed.
function extOf(filename) {
  const s = String(filename == null ? '' : filename).replace(/[.\s]+$/, '');
  const dot = s.lastIndexOf('.');
  if (dot < 0 || dot === s.length - 1) return '';
  const ext = s.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? '.' + ext : '';
}

// ── Signal 3: what the bytes actually are ──────────────────────────────────────
// Hand-rolled because the table is shorter than installing a package to hold
// it, and because every entry is one we can explain.
const at = (buf, off, sig) =>
  buf.length >= off + sig.length && buf.compare(sig, 0, sig.length, off, off + sig.length) === 0;
const B = a => (typeof a === 'string' ? Buffer.from(a, 'binary') : Buffer.from(a));

const MAGIC = [
  // Executables and things that host code
  ['exe',    0, B('MZ')],
  ['elf',    0, B([0x7f, 0x45, 0x4c, 0x46])],
  ['macho',  0, B([0xcf, 0xfa, 0xed, 0xfe])],
  ['macho',  0, B([0xca, 0xfe, 0xba, 0xbe])],
  ['script', 0, B('#!/')],
  // Containers
  ['zip',  0, B([0x50, 0x4b, 0x03, 0x04])],
  ['zip',  0, B([0x50, 0x4b, 0x05, 0x06])],   // empty archive
  ['rar',  0, B('Rar!\x1a\x07')],
  ['7z',   0, B([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
  ['gzip', 0, B([0x1f, 0x8b])],
  ['ole2', 0, B([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  // Documents
  ['pdf',  0, B('%PDF')],
  ['rtf',  0, B('{\\rtf')],
  // Images
  ['jpeg', 0, B([0xff, 0xd8, 0xff])],
  ['png',  0, B([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['gif',  0, B('GIF8')],
  ['webp', 8, B('WEBP')],
  // Audio / video. AMR is checked before `script` would ever see it because
  // "#!AMR" also starts with "#!", so it sits above nothing — the `script`
  // signature is "#!/" precisely so the two cannot collide.
  ['amr',  0, B('#!AMR')],
  ['ogg',  0, B('OggS')],
  ['mp3',  0, B('ID3')],
  ['mp3',  0, B([0xff, 0xfb])],
  ['wav',  8, B('WAVE')],
  ['mp4',  4, B('ftyp')],   // also .mov and .3gp — same ISO base media container
  // EBML, which is webm and mkv alike. The bytes cannot tell those two apart
  // any more than PK can tell docx from apk, but unlike zip both readings are
  // video, so there is no tie for the extension to break.
  ['ebml', 0, B([0x1a, 0x45, 0xdf, 0xa3])],
];

// Markup is the reason this whole module exists, so it gets a looser test than
// a fixed signature: leading whitespace or an XML declaration before <svg is
// still markup, and a browser asked to render it will find the script tag
// either way. No U+FEFF in the class: decoded as latin1 (below), the BOM's
// three raw bytes (EF BB BF) become three unrelated Latin-1 characters, never
// U+FEFF — a class that tried to match it here matched nothing.
const MARKUP = /^\s*<\s*(!doctype|\?xml|html|svg|body|script|meta|iframe)\b/i;

function sniff(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  for (const [name, off, sig] of MAGIC) if (at(bytes, off, sig)) return name;
  // Google Docs and Notepad both export HTML/SVG with a UTF-8 BOM prefix.
  // Strip the three raw bytes before the MARKUP test, which is the only way
  // to actually skip them — see the comment on MARKUP above for why the
  // regex itself cannot.
  const head = (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    ? bytes.subarray(3) : bytes;
  if (MARKUP.test(head.subarray(0, 256).toString('latin1'))) return 'html';
  return null;
}

const SNIFF_TIER = {
  exe: 'block', elf: 'block', macho: 'block', script: 'block', html: 'block',
  rar: 'warn', '7z': 'warn', gzip: 'warn', ole2: 'warn', rtf: 'warn',
  pdf: 'ok',
  jpeg: 'safe', png: 'safe', gif: 'safe', webp: 'safe',
  ogg: 'safe', mp3: 'safe', wav: 'safe', amr: 'safe', mp4: 'safe', ebml: 'safe',
  // zip is decided by the extension — see zipTier below.
};

// PK\x03\x04 is docx, xlsx, apk and jar alike. The bytes genuinely cannot tell
// them apart, so the extension breaks the tie. Neither signal is sufficient on
// its own, which is the entire argument for combining them.
const zipTier = ext => EXT_TIER.get(ext) === 'block' ? 'block'
  : ext === '.docx' || ext === '.xlsx' || ext === '.pptx' ? 'ok'
  : 'warn';

// ── The verdict ────────────────────────────────────────────────────────────────
function classify(input) {
  const src     = (input && typeof input === 'object') ? input : {};
  const mime    = bareMime(src.mime);
  const ext     = extOf(src.filename);
  const bytes   = Buffer.isBuffer(src.bytes) ? src.bytes : null;
  const sniffed = sniff(bytes);

  // A signal that is ABSENT contributes nothing; a signal that is PRESENT but
  // unrecognised votes `ok`. The difference matters more than it looks:
  // WhatsApp sends no filename at all for images, audio and video, so treating
  // "no extension" as a vote for `ok` would quietly stop every photo in the
  // product from ever previewing.
  const signals = [
    mime    ? (MIME_TIER.get(mime) || 'ok') : null,
    ext     ? (EXT_TIER.get(ext)   || 'ok') : null,
    sniffed ? (sniffed === 'zip' ? zipTier(ext) : (SNIFF_TIER[sniffed] || 'ok')) : null,
  ].filter(Boolean);

  let tier = signals.reduce(worst, 'safe');
  if (!signals.length) tier = 'ok';   // nothing known about it at all

  // `safe` is the only tier that renders in the operator's browser, so it is
  // the only one that requires positive evidence from all three signals. A
  // declared image/png whose bytes match nothing demotes to a download. The
  // cost is inline preview on exotic formats (HEIC, TIFF); the purchase is
  // that nothing renders inline on a customer's say-so.
  let reason = '';
  if (tier === 'safe' && SNIFF_TIER[sniffed] !== 'safe') {
    tier = 'ok';
    reason = bytes
      ? `The bytes do not look like ${mime || 'the declared type'}, so it downloads instead of previewing.`
      : 'Nothing was read from the file itself, so it downloads instead of previewing.';
  }

  if (!reason) {
    if (tier === 'block') {
      reason = SNIFF_TIER[sniffed] === 'block'
        ? `The file's own bytes identify it as ${sniffed} — a program, not a document.`
        : `${ext || mime || 'This type'} can run code on a computer that opens it.`;
    } else if (tier === 'warn') {
      reason = 'Archives and macro-capable documents are a common way to deliver malware.';
    } else if (tier === 'ok') {
      reason = 'Downloads as a file. Nothing about it is rendered by the dashboard.';
    } else {
      reason = 'Recognised media. Safe to preview.';
    }
  }

  return { tier, reason, sniffed };
}

// The stored tier, adjusted for what the scanner managed to do with it. This
// has to live in ONE place: the serve route uses it to decide inline versus
// attachment, and the inbox uses it to decide whether to render an <img> at
// all. Two copies would drift, and the visible symptom would be a broken image
// icon — the UI asking for a preview the server has already decided to refuse.
//
// A NULL tier means the row predates classification, and `ok` — downloads,
// never renders — is the honest verdict for a file nothing has looked at.
// A file clamd could not scan because it was too big is nobody's vouched-for
// file, so it floors at `warn` however innocent its bytes looked.
const effectiveRisk = (risk, scanStatus) => {
  const tier = TIERS.includes(risk) ? risk : 'ok';
  return scanStatus === 'oversize' ? worst(tier, 'warn') : tier;
};

// ── What a download is called ──────────────────────────────────────────────────
// WhatsApp sends a filename with a document and with nothing else. A photo,
// video, voice note or sticker used to download named after Meta's numeric
// media id, with no extension, so the saved file opened in nothing. They are
// named the way WhatsApp names its own exports instead —
// "WhatsApp Image 2026-10-24 at 19.22.55.jpg" — at the time the message
// arrived, in IST, which is the clock the operator reads the inbox by.

// The extension a name may GAIN from its declared mime. An allowlist, drawn
// only from the `safe` and `ok` rows of MIME_TIER, because the mime is a string
// the customer chose: an operator's machine decides what to RUN by the
// extension, not by any header this app sends, so a name ending in .html or
// .exe is the one thing a hostile file must never be handed. A type that is
// not listed gains no extension at all. test.js holds every entry to
// classify()'s own safe/ok verdict.
const DOWNLOAD_EXT = new Map(Object.entries({
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'audio/aac': '.aac', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg',
  'audio/amr': '.amr', 'video/mp4': '.mp4', 'video/3gpp': '.3gp',
  'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv',
  'application/pdf': '.pdf', 'text/plain': '.txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
}));

// Keyed by the WhatsApp message type, not the mime: a sticker is image/webp
// like any other webp, and only the message knows it was a sticker.
const DOWNLOAD_LABEL = new Map(Object.entries({
  image: 'Image', video: 'Video', audio: 'Audio', sticker: 'Sticker', document: 'Document',
}));

// "2026-10-24 at 19.22.55" in IST, or '' when there is no time to give. Read
// through the offset and the UTC getters, as lib/schedule does, so the answer
// does not depend on which zone the server happens to run in.
const pad2 = n => String(n).padStart(2, '0');
function istStamp(at) {
  const ms = Number(at);
  if (!(ms > 0)) return '';
  const d = new Date(ms + IST_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
       + ` at ${pad2(d.getUTCHours())}.${pad2(d.getUTCMinutes())}.${pad2(d.getUTCSeconds())}`;
}

// An extension this module has a verdict for, or ''. Dates here are written
// with dots, and "Invoice 24.10.2026" is not a .2026 file: reading the last dot
// as an extension kept the real one from ever being added.
const knownExt = filename => { const e = extOf(filename); return EXT_TIER.has(e) ? e : ''; };

// A customer's own name always wins, because it is the one the operator will
// recognise, and gains an extension only when it has no known one and its type
// is on the list above. Anything without a name is named for what the message
// was and when it arrived. `at` is that message's time; without one the name
// says less rather than borrowing another clock, since "at 19.22.55" reads as
// when the customer sent it.
function downloadName({ filename, mime, type, at } = {}) {
  const name = filename == null ? '' : String(filename);
  if (knownExt(name)) return name;
  const ext  = DOWNLOAD_EXT.get(bareMime(mime)) || '';
  // A trailing dot or space is not part of the name: "Invoice Oct." + .pdf must
  // not read "Invoice Oct..pdf", and a name of only dots is no name at all.
  // The same characters extOf ignores, so the extension this name ends up
  // with is one classify() has already judged (or the allowlisted one added).
  const base = name.replace(/[.\s]+$/, '');
  if (base.trim()) return base + ext;
  const when = istStamp(at);
  return `WhatsApp ${DOWNLOAD_LABEL.get(type) || 'File'}${when ? ` ${when}` : ''}${ext}`;
}

// Non-ASCII names travel in RFC 5987 filename*=; the quoted fallback is ASCII with quotes, backslashes and controls replaced,
// and !'()* are percent-encoded because an apostrophe is the ext-value delimiter.
const rfc5987 = s => encodeURIComponent(s).replace(/['()!*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function contentDisposition(kind, name) {
  const clean = String(name).replace(/[\x00-\x1f\x7f]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${rfc5987(clean)}`;
}

module.exports = { TIERS, worst, classify, sniff, extOf, knownExt, bareMime, effectiveRisk,
                   downloadName, contentDisposition, DOWNLOAD_EXT };
