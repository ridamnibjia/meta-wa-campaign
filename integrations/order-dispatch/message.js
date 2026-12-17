'use strict';
// Which template a dispatch gets and the words of its variables. The customer is told that the bilty or the proof is attached only when it is in the PDF.
const { LIMITS } = require('../../src/config');
const { istDayKey } = require('../../src/lib/schedule');

const rupees = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Meta refuses a variable that is empty or has a line break, a tab or several spaces in a row.
const oneLine = v => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.paramValue).trim();
const orDash = v => oneLine(v) || '-';
const dayOf = iso => { const at = Date.parse(iso); return Number.isNaN(at) ? '-' : istDayKey(at).split('-').reverse().join('-'); };   // 17-12-2026, on the business's clock
const amountOf = n => (typeof n === 'number' && Number.isFinite(n) ? rupees.format(n) : '-');

// What the proof of a dispatch is called.
const paperOf = f => (f.way !== 'carrier' ? 'proof of dispatch' : f.mode === 'Courier' ? 'courier receipt' : 'bilty');

// [{template, params}], the best first. The next one is for while WhatsApp has not approved the one before it.
function messagesFor(f, proof) {
  const customer = orDash(f.customer), date = dayOf(f.dispatchedAt), amount = amountOf(f.amount);
  const paper = paperOf(f);
  const invoice = proof ? `${orDash(f.invoiceNo)} (${paper} attached after the invoice)` : orDash(f.invoiceNo);
  if (f.way === 'counter') return [{ template: 'collected_at_counter', params: [customer, date, orDash(f.collectedBy), invoice, amount] }];
  if (f.way === 'bus' || f.way === 'vehicle') {
    const vehicle = `${f.way === 'bus' ? 'Bus ' : ''}${orDash(f.vehicleNo)}`;
    const driver = [f.driver, f.driverPhone].map(oneLine).filter(Boolean).join(', ') || '-';
    return [{ template: 'dispatched_by_vehicle', params: [customer, date, invoice, amount, vehicle, driver] }];
  }
  const by = oneLine(f.transporter) || oneLine(f.mode) || '-';
  const no = oneLine(f.biltyNo);
  const first = [customer, date, orDash(f.invoiceNo), amount, by];
  if (!proof) return [{ template: 'dispatched_with_invoice', params: [...first, no || '-'] }];
  const older = { template: 'dispatched_with_invoice', params: [...first, no ? `${no} (${paper} attached after the invoice)` : `see the ${paper} attached after the invoice`] };
  return paper === 'bilty' ? [{ template: 'dispatched_with_invoice_and_bilty', params: [...first, no || 'see the bilty in the PDF'] }, older] : [older];
}

// The name of the PDF, which WhatsApp shows above the message: it says what is inside.
const fileName = (f, proof) => {
  const no = String(f.invoiceNo ?? '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `Invoice${no ? ` ${no}` : ''}${proof ? ` with ${paperOf(f)}` : ''}.pdf`;
};

module.exports = { messagesFor, fileName };
