'use strict';
// Add-ons: what one business connects to this app, each a folder of its own, loaded only where its key is set in .env (CLAUDE.md, Add-ons).
const { log } = require('../src/state');

// The folder, and the key the other system calls it with.
const ADD_ONS = { 'order-dispatch': 'ORDER_DISPATCH_KEY', 'sign-in-code': 'SIGN_IN_CODE_KEY' };
const KEY_LENGTH = 32;

function mount(app, addOns = ADD_ONS) {
  for (const [name, setting] of Object.entries(addOns)) {
    const key = process.env[setting];
    if (!key) continue;
    if (key.length < KEY_LENGTH) { log('error', `Add-on ${name} is off: ${setting} must be ${KEY_LENGTH} characters or more.`); continue; }
    try {
      require(`./${name}`).mount(app, key);
      log('info', `Add-on ${name} is on.`);
    } catch (e) {
      // Its packages are not installed, say. The app itself starts all the same.
      log('error', `Add-on ${name} did not start: ${e.message.split('\n')[0]}. Run npm ci --omit=dev --prefix integrations/${name}, then restart.`);
    }
  }
}

module.exports = { mount };
