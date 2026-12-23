'use strict';
// The code template at Meta: says how it stands, and with --submit submits it when Meta does not have it. Run from the app's folder (README.md).
// Run as a script it is a second process beside the app, so the app's own campaign template is left alone (order-dispatch/submit.js says why).
if (require.main === module) process.env.TEMPLATE_NAME = '';
const { graphSend, resolveWabaId } = require('../../src/services/graph');
const { fetchTemplates } = require('../../src/services/templates');
const { langOf } = require('../../src/services/templateEvents');
const { NAME, LANGUAGE, PAYLOAD } = require('./template');

// Its status at Meta, or null when Meta does not have it.
async function look() {
  const r = await fetchTemplates();
  if (r.error) throw new Error(r.error);
  return r.templates.find(t => t.name === NAME && langOf(t.language) === LANGUAGE)?.status ?? null;
}

async function submit() {
  const at = await look();
  if (at !== null) return at;
  const { data } = await graphSend('POST', `${await resolveWabaId()}/message_templates`, PAYLOAD);
  if (data.error) throw new Error(`Meta error ${data.error.code}, "${String(data.error.error_user_msg || data.error.message).replace(/\.+$/, '')}"`);
  return data.status;
}

module.exports = { look, submit };

if (require.main === module) {
  (async () => {
    const [flag] = process.argv.slice(2);
    if (flag && flag !== '--submit') throw new Error(`There is no ${flag} here: use --submit, or nothing to see how the template stands.`);
    console.log(`${NAME}: ${(await (flag ? submit() : look())) ?? 'not at Meta'}`);
    process.exit(0);
  })().catch(e => { console.error(e.message); process.exit(1); });
}
