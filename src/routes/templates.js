'use strict';
const express = require('express');
const { CFG } = require('../config');
const { S, log, emit, campaignActive } = require('../state');
const { broadcast } = require('../services/status');
const { explainError } = require('../lib/errors');
const { graphSend, resolveWabaId } = require('../services/graph');
const {
  fetchTemplates, validateTemplate, adoptTemplate, deleteTemplate,
  validateTemplateInput, buildTemplatePayload, templateVars, resizeParamValues, sendShape,
  saveTemplateRow, templateLocked, namedVariableMsg,
} = require('../services/templates');
const { ensureHandle } = require('../services/media');
const { recentTemplateEvents, unseenTemplateEvents, markTemplateEventsSeen, MANAGER_URL, APPEAL_STEPS } = require('../services/templateEvents');

const router = express.Router();

// Every template on the WABA, newest-usable first. Lets the UI show a picker
// instead of asking the operator to remember exact template names.
router.get('/templates', async (req, res) => {
  try {
    const r = await fetchTemplates();
    if (r.error) return res.json({ error: r.error, templates: [] });
    const rank = { APPROVED: 0, PENDING: 1, IN_APPEAL: 1 };
    res.json({ templates: r.templates.sort((a, b) => (rank[a.status] ?? 2) - (rank[b.status] ?? 2)) });
  } catch (e) { res.json({ error: e.message, templates: [] }); }
});

// What Meta changed about templates, newest first, with where and how to ask Meta to review a recategorisation.
router.get('/template-events', (req, res) => {
  res.json({ events: recentTemplateEvents(req.query.limit), unseen: unseenTemplateEvents(),
             manageUrl: MANAGER_URL, appealSteps: APPEAL_STEPS });
});

// Dismissing hides the banner; the history keeps every change. No ids means every unseen one.
router.post('/template-events/seen', (req, res) => {
  const ids = req.body?.ids;
  if (ids !== undefined && !Array.isArray(ids)) return res.status(400).json({ ok: false, error: 'ids must be a list of event ids' });
  const marked = markTemplateEventsSeen(ids);
  if (marked) emit('template-events');
  res.json({ ok: true, marked });
});

// POST, not GET: adopting a template changes what a campaign sends, so it must pass the Origin check (C11).
router.post('/validate-template', async (req, res) => {
  const { name, language } = req.body || {};
  if (!name) return res.json({ error: 'Template name is required' });
  // Checked before the Graph call, not only inside adoptTemplate: a refused
  // switch should not spend an API call finding out what it already knows.
  const lockMsg = templateLocked(name, language);
  if (lockMsg) return res.json({ ok: false, error: lockMsg });
  try {
    const r = await validateTemplate(name);
    adoptTemplate(name, r, language);
    res.json(r.error ? { error: r.error } : r);
  } catch (e) { res.json({ error: e.message }); }
});

// ── Compose: submit a new template to Meta for approval ────────────────────────
router.post('/template/create', async (req, res) => {
  const input = {
    displayName:   req.body.displayName,
    bodyText:      req.body.bodyText,
    footerText:    req.body.footerText,
    sampleValues:  req.body.sampleValues || [],
    addOptOut:     req.body.addOptOut !== false,   // default on
    category:      req.body.category || 'MARKETING',
    language:      req.body.language || 'en',
    headerFormat:  req.body.headerFormat  || null,
    headerText:    req.body.headerText    || null,
    headerSample:  req.body.headerSample  || null,
    headerAssetId: req.body.headerAssetId || null,
    buttons:       req.body.buttons       || [],
  };
  // A headerAssetId on a TEXT or absent header is a stray: nothing uploads it,
  // but lines below would persist it into S.config and templates.header_asset —
  // after which every send of this template carries a media header component
  // the approved template does not have, and Meta refuses each contact (132000).
  // With enforced FKs a nonexistent id would also make saveTemplateRow throw
  // AFTER Meta accepted the template. Nulled once, here, for all three sinks.
  if (!['IMAGE', 'VIDEO', 'DOCUMENT'].includes(input.headerFormat)) input.headerAssetId = null;

  const errors = validateTemplateInput(input);
  if (errors.length) return res.json({ ok: false, errors });

  if (!CFG.accessToken) return res.json({ ok: false, errors: ['Access Token not configured'] });
  const wabaId = await resolveWabaId();
  if (!wabaId) return res.json({ ok: false, errors: ['WABA ID unavailable. Set WABA_ID or verify BUSINESS_ID.'] });

  // Resolve the upload handle BEFORE submitting. A failure here is a failure to
  // upload, and saying so is far more useful than Meta's generic rejection for
  // a header component it could not fetch an example for.
  let headerHandle = null;
  if (input.headerFormat && input.headerFormat !== 'TEXT') {
    const h = await ensureHandle(input.headerAssetId);
    if (!h.ok) return res.json({ ok: false, errors: [`Could not upload the header file: ${h.error}`] });
    headerHandle = h.handle;
  }

  const payload = buildTemplatePayload({ ...input, headerHandle });
  try {
    const { data } = await graphSend('POST', `${wabaId}/message_templates`, payload);
    if (data.error) {
      const code = data.error.code || 0;
      const hint = explainError(code) || explainError(data.error.error_subcode);
      log('error', `Template "${payload.name}" rejected on submit [${code}] ${data.error.message}`);
      if (hint) log('error', `   ↳ ${hint}`);
      const errs = [data.error.error_user_msg || data.error.message];
      if (hint) errs.push(hint);
      return res.json({ ok: false, errors: errs });
    }

    // By type, not by index: components[0] is the HEADER whenever there is one.
    const bodyComponent = payload.components.find(c => c.type === 'BODY');
    const submittedStatus = data.status || 'PENDING';

    // Meta has already accepted the template by this point, so the row is
    // saved either way — this app must not forget what it submitted, whether
    // or not the lock below lets adoption go ahead. One call, run before the
    // lock check, rather than the same fields written out twice for the two
    // branches below — a second copy is a second thing to drift.
    saveTemplateRow({
      name:          payload.name,
      displayName:   input.displayName,
      language:      payload.language,
      category:      payload.category,
      headerFormat:  input.headerFormat,
      headerText:    input.headerText,
      headerAssetId: input.headerAssetId,
      bodyText:      input.bodyText,
      footerText:    input.footerText,
      buttons:       input.buttons,
      varCount:      templateVars(bodyComponent.text).length,
      status:        submittedStatus,
    });

    // Only ADOPTING it into S.config (making it what the next send goes out
    // as) is refused: a campaign mid-run reads S.config.templateName on
    // every send, and this route is the UI's "writing a new template is fine
    // meanwhile" path, which is exactly the advice that was wrong.
    const lockMsg = templateLocked(payload.name, payload.language);
    if (lockMsg) {
      log('warn', `Template "${payload.name}" submitted but not adopted — ${lockMsg}`);
      return res.json({ ok: false, error: lockMsg, adopted: false,
                        name: payload.name, id: data.id, status: submittedStatus });
    }

    S.config.templateName     = payload.name;
    S.config.templateLanguage = payload.language;
    S.config.templateCategory = payload.category;
    S.config.templateStatus   = submittedStatus;
    S.config.templateBody     = input.bodyText;
    S.config.headerFormat     = input.headerFormat;
    S.config.headerAssetId    = input.headerAssetId;
    // Same check adoptTemplate runs: this route adopts by writing S.config
    // directly rather than calling it, so it has to ask the same question.
    const shape = sendShape(payload.components);
    S.config.templateUnsupported = namedVariableMsg(input.bodyText, input.headerText) || shape.unsupported;
    resizeParamValues(templateVars(bodyComponent.text).length, shape.extraSlots);
    CFG.templateName          = payload.name;
    broadcast();

    log('info', `Template "${payload.name}" submitted — status ${S.config.templateStatus}`);
    res.json({ ok: true, name: payload.name, id: data.id, status: S.config.templateStatus, payload });
  } catch (e) {
    res.json({ ok: false, errors: [e.message] });
  }
});

// Deletion is permanent on Meta's side and takes every language variant with it.
// Refused mid-campaign: deleting the template a running loop is sending would
// turn every remaining contact into a failure.
router.delete('/template/:name', async (req, res) => {
  const name = req.params.name;
  // campaignActive(), not S.phase === 'running': a campaign parked on the retry
  // ladder ('waiting', rendered as "In progress") or in an automatic pause
  // ('paused') still owns its queue, and deleting the template it is sending
  // turns every remaining contact into a 132001 failure when the loop wakes.
  if (campaignActive() && S.config.templateName === name) {
    return res.status(409).json({
      ok: false,
      error: 'This template is being sent right now. Stop the campaign before deleting it.',
    });
  }
  const r = await deleteTemplate(name);
  res.status(r.ok ? 200 : 400).json(r);
});

module.exports = router;
