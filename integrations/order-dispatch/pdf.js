'use strict';
// One PDF of an invoice and its proof of dispatch: the invoice, then each proof file as the last pages. Each may be a PDF or a picture.
const sharp = require('sharp');
const { PDFDocument } = require('@cantoo/pdf-lib');   // the fork that is kept up, and that reads locked files

const A4 = [595.28, 841.89];
const MARGIN = 24;
const LONG_SIDE = 2000;                  // pixels: the small print of a bilty stays readable when the page is zoomed
const MOST_PIXELS = 50_000_000;          // opened at most: a phone's 48 megapixel photo; more holds hundreds of MB of this server while it is read
const MOST_SHEETS = 10;                  // pages taken from one TIFF, as scanners write them
// Not SVG: it is a program for drawing a picture, not a photo or a scan.
const PICTURES = new Set(['jpeg', 'png', 'gif', 'webp', 'heif', 'avif', 'tiff']);

const isPdf = bytes => bytes.subarray(0, 5).toString('latin1') === '%PDF-';
const isLocked = bytes => bytes.includes('/Encrypt');
// Opens a PDF, and with password '' one that is locked only against changes. A damaged one is refused: it would come back without the part that cannot be read.
async function openPdf(bytes) {
  if (!bytes.subarray(-1024).includes('%%EOF')) throw new Error('its end is missing');
  // The library looks at a locked file before it unlocks it, so there it cannot be strict.
  return PDFDocument.load(bytes, { password: '', throwOnInvalidObject: !isLocked(bytes), updateMetadata: false });
}

// The picture as upright JPEGs no larger than they need to be, one for each sheet; sharp works outside the main thread, so the app goes on answering.
async function sheetsOf(bytes) {
  const open = page => sharp(bytes, { limitInputPixels: MOST_PIXELS, failOn: 'error', page });
  const { format, pages = 1 } = await open(0).metadata();
  if (!PICTURES.has(format)) throw new Error(`not a picture this add-on takes: ${format}`);
  const sheets = format === 'tiff' ? Math.min(pages, MOST_SHEETS) : 1;   // the pages of a GIF are its moving frames
  const out = [];
  for (let page = 0; page < sheets; page++) {
    out.push(await open(page).rotate().flatten({ background: '#ffffff' })
      .resize(LONG_SIDE, LONG_SIDE, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer());
  }
  return out;
}

// A sheet on an A4 page of its own, as large as fits inside the margins and never larger than it is.
async function addSheet(doc, jpeg) {
  const image = await doc.embedJpg(new Uint8Array(jpeg));   // copied: pdf-lib reads the memory under a Buffer from its start
  const scale = Math.min((A4[0] - 2 * MARGIN) / image.width, (A4[1] - 2 * MARGIN) / image.height, 1);
  const width = image.width * scale, height = image.height * scale;
  doc.addPage(A4).drawImage(image, { x: (A4[0] - width) / 2, y: (A4[1] - height) / 2, width, height });
}

async function addFile(doc, bytes) {
  if (!isPdf(bytes)) {
    for (const sheet of await sheetsOf(bytes)) await addSheet(doc, sheet);
    return;
  }
  const other = await openPdf(bytes);
  for (const page of await doc.copyPages(other, other.getPageIndices())) doc.addPage(page);
}

// {pdf, added, shut}: the one PDF, how many of the proof files are in it, and whether the invoice is a PDF nothing can be added to. Throws, in words, when it cannot be read.
async function joinPdf(invoice, proof) {
  // Byte for byte: written again, a signed invoice would lose its signature, and a damaged one its text.
  const asItIs = { pdf: invoice, added: 0 };
  const pdf = isPdf(invoice);
  if (pdf && !proof.length) return asItIs;
  let doc;
  try {
    // The pages of a locked one go into a new PDF: added to as it is, it would keep the old lock's name in it.
    doc = pdf && !isLocked(invoice) ? await openPdf(invoice) : await PDFDocument.create();
    if (!doc.getPageCount()) await addFile(doc, invoice);
  } catch {
    if (pdf) return { ...asItIs, shut: true };
    throw new Error('The invoice is not a PDF or a picture that can be read.');
  }
  let added = 0;
  for (const bytes of proof) {
    try { await addFile(doc, bytes); added++; } catch { /* left out, and not counted */ }
  }
  if (pdf && !added) return asItIs;
  return { pdf: Buffer.from(await doc.save()), added };
}

module.exports = { joinPdf, isPdf };
