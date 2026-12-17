'use strict';
// The Utility templates of this add-on as submit.js submits them; {contact} and {business} are filled from this server's .env, as this repo names no business.
const TEMPLATES = {
  // By a carrier, the invoice only.
  dispatched_with_invoice: {
    text: 'Dear {{1}},\nYour order has been dispatched on {{2}}.\n\nInvoice no: {{3}}\nAmount: ₹{{4}}\nTransporter: {{5}}\nLR no: {{6}}\n\n'
      + 'Your invoice is attached. {contact}\n\nThank you,\n{business}',
    samples: ['Sample Customer', '17-12-2026', 'INV/26-27/00000', '9,345.00', 'Sample Transport', 'LR-00000'],
  },
  // By a carrier, the bilty in the same PDF.
  dispatched_with_invoice_and_bilty: {
    text: 'Dear {{1}},\nYour order has been dispatched on {{2}}.\n\nInvoice no: {{3}}\nAmount: ₹{{4}}\nTransporter: {{5}}\nBilty no: {{6}}\n\n'
      + 'The attached PDF has your invoice and the bilty. {contact}\n\nThank you,\n{business}',
    samples: ['Sample Customer', '17-12-2026', 'INV/26-27/00000', '9,345.00', 'Sample Transport', '552/A'],
  },
  // By bus, or by the business's own vehicle.
  dispatched_by_vehicle: {
    text: 'Dear {{1}},\nYour order has been dispatched on {{2}}.\n\nInvoice no: {{3}}\nAmount: ₹{{4}}\nVehicle: {{5}}\nDriver: {{6}}\n\n'
      + 'Your invoice is attached. {contact}\n\nThank you,\n{business}',
    samples: ['Sample Customer', '17-12-2026', 'INV/26-27/00000', '9,345.00', 'AB00 C 0000', 'Sample Driver'],
  },
  // Collected by the customer.
  collected_at_counter: {
    text: 'Dear {{1}},\nYour order was collected from our counter on {{2}} by {{3}}.\n\nInvoice no: {{4}}\nAmount: ₹{{5}}\n\n'
      + 'Your invoice is attached. {contact}\n\nThank you,\n{business}',
    samples: ['Sample Customer', '17-12-2026', 'Sample Person', 'INV/26-27/00000', '9,345.00'],
  },
};

const LANGUAGE = 'en';

// The body of a template with the business's own name and contact line in it.
const textOf = (name, { business, contact }) =>
  TEMPLATES[name].text.replace('{contact}', () => contact).replace('{business}', () => business);

module.exports = { TEMPLATES, LANGUAGE, textOf };
