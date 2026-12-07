'use strict';
const express = require('express');
const { requireAuth } = require('../middleware/auth');

// Everything here sits behind requireAuth; /webhook is mounted in server.js ahead of the body parsers.
function mount(app) {

  const api = express.Router();
  api.use(requireAuth);
  api.use(require('./settings'));
  api.use(require('./contacts'));
  api.use(require('./templates'));
  api.use(require('./media'));
  api.use(require('./campaign'));
  api.use(require('./inbox'));
  app.use('/api', api);
}

module.exports = { mount };
