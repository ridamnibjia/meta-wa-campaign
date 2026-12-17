'use strict';
// The templates of this add-on at Meta: says how each stands, and with --submit [name...] submits those Meta does not have. Run from the app's folder (README.md).
// Run as a script it is a second process beside the app. The app's own campaign template is none of its business, and
// looking that one up could save the app's state from here, which this process never loaded. So its name is blanked.
if (require.main === module) process.env.TEMPLATE_NAME = '';
const { PDFDocument, StandardFonts } = require('@cantoo/pdf-lib');
const { CFG, TIMEOUTS } = require('../../src/config');
const { graphSend, resolveWabaId } = require('../../src/services/graph');
const { fetchTemplates, buildTemplatePayload } = require('../../src/services/templates');
const { langOf } = require('../../src/services/templateEvents');
const { TEMPLATES, LANGUAGE, textOf } = require('./templates');

// {name: its status at Meta, or null when Meta does not have it}
async function look() {
  const r = await fetchTemplates();
  if (r.error) throw new Error(r.error);
  return Object.fromEntries(Object.keys(TEMPLATES).map(name => [name, r.templates.find(t => t.name === name && langOf(t.language) === LANGUAGE)?.status ?? null]));
}

// What Meta reviews a template with a PDF against: an invoice and a bilty with nobody's details on them.
async function samplePdf() {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const words of ['SAMPLE INVOICE', 'SAMPLE BILTY']) doc.addPage([595, 842]).drawText(words, { x: 60, y: 760, size: 28, font });
  return doc.save();
}

// Meta gives a file for review a handle: an upload is opened, then the bytes go into it.
async function handleOf(bytes) {
  const { data: opened } = await graphSend('POST', `${CFG.appId}/uploads?file_name=sample.pdf&file_length=${bytes.length}&file_type=application/pdf`);
  if (!opened.id) throw new Error(`The sample PDF could not be uploaded: ${opened.error?.message || 'Meta gave no upload'}`);
  const res = await fetch(`https://graph.facebook.com/${CFG.apiVersion}/${opened.id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${CFG.accessToken}`, file_offset: '0' }, body: bytes, signal: AbortSignal.timeout(TIMEOUTS.transferMs) });
  const done = await res.json();
  if (!done.h) throw new Error(`The sample PDF could not be uploaded: ${done.error?.message || 'Meta gave no handle'}`);
  return done.h;
}

// Submits the templates Meta does not have, or those of `names` among them. Returns {name: its status}.
async function submit({ business, contact }, names = Object.keys(TEMPLATES)) {
  for (const n of names) if (!TEMPLATES[n]) throw new Error(`There is no template "${n}" here. There are ${Object.keys(TEMPLATES).join(', ')}.`);
  if (!business) throw new Error('Set ORDER_DISPATCH_BUSINESS in .env: the name the messages end with.');
  if (!contact) throw new Error('Set ORDER_DISPATCH_CONTACT in .env: the sentence that says how to reach the business.');
  if (!CFG.appId) throw new Error('Set APP_ID in .env: the sample PDF is uploaded to the app.');
  const at = await look(), missing = names.filter(n => at[n] === null), out = {};
  if (!missing.length) return out;
  const headerHandle = await handleOf(await samplePdf()), waba = await resolveWabaId();
  for (const name of missing) {
    const { data } = await graphSend('POST', `${waba}/message_templates`, buildTemplatePayload({
      displayName: name, bodyText: textOf(name, { business, contact }), sampleValues: TEMPLATES[name].samples,
      category: 'UTILITY', language: LANGUAGE, headerFormat: 'DOCUMENT', headerHandle }));
    if (data.error) throw new Error(`${name}: Meta error ${data.error.code}, "${String(data.error.error_user_msg || data.error.message).replace(/\.+$/, '')}"`);
    out[name] = data.status;
  }
  return out;
}

module.exports = { look, submit };

if (require.main === module) {
  (async () => {
    const [flag, ...names] = process.argv.slice(2);
    if (flag && flag !== '--submit') throw new Error(`There is no ${flag} here: use --submit, or nothing to see how the templates stand.`);
    if (flag) for (const [name, status] of Object.entries(await submit({ business: process.env.ORDER_DISPATCH_BUSINESS, contact: process.env.ORDER_DISPATCH_CONTACT }, names.length ? names : undefined)))
      console.log(`${name}: submitted, ${status}`);
    for (const [name, status] of Object.entries(await look())) console.log(`${name}: ${status ?? 'not at Meta'}`);
    process.exit(0);
  })().catch(e => { console.error(e.message); process.exit(1); });
}
