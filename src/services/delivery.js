'use strict';
// The one rule for an outbound refusal, wherever it surfaced — a webhook, or a held status claimed by a send's own bookkeeping.
const { S } = require('../state');
const { handleDeliveryFailure } = require('./campaign');
const forward = require('./forward');

// A refused forward is not a campaign fact: the permanent branch would disable the owner's own phone on a 131026.
function deliveryFailed(failure) {
  if (!failure) return;
  if (!(failure.runId == null && failure.waId === S.config.forwardTo)) handleDeliveryFailure(failure);
  forward.onDeliveryFailure(failure);
}

module.exports = { deliveryFailed };
