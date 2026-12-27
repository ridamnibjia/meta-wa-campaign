'use strict';
const { CFG, LIMITS, OPT_OUT_LABEL, TIMEOUTS } = require('../config');
const { db } = require('../lib/db');
const { S, log, emit, campaignActive } = require('../state');
const { graphHeaders, graphUrl, graphSend, resolveWabaId } = require('./graph');
const { explainError } = require('../lib/errors');
const { broadcast } = require('./status');
const { observeTemplates, langOf } = require('./templateEvents');

// ── Template composition ───────────────────────────────────────────────────────
// Meta template names: lowercase, [a-z0-9_] only. Anything else is rejected.
function slugify(s) {
  const out = String(s || '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, LIMITS.templateName);
  return out || 'template';
}

// Returns the sorted, de-duplicated variable numbers found in a body: "Hi {{1}}" → [1]
function templateVars(text) {
  const nums = [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1]));
  return [...new Set(nums)].sort((a, b) => a - b);
}

// Meta's Manage Templates UI allows named variables ({{first_name}}); this
// app's send path only fills positional ones ({{1}}, {{2}}…), matched by
// buildParams reading S.config.paramValues by index. A leading letter or
// underscore after the braces is the tell — a positional variable is only
// ever digits.
const NAMED_VAR = /\{\{\s*[A-Za-z_]/;

// One function, so adoptTemplate and /template/create — which adopts a
// successful submission by writing S.config directly, since its source is
// Meta's own reply rather than a fetched list to select from — cannot drift
// on what counts as an unsupported template.
function namedVariableMsg(bodyText, headerText) {
  return (NAMED_VAR.test(bodyText || '') || NAMED_VAR.test(headerText || ''))
    ? 'This template uses named variables ({{first_name}}), which this app cannot fill yet — pick one that uses {{1}}, {{2}}…'
    : null;
}

// Meta rejects parameter values containing newlines, tabs, or 4+ consecutive
// spaces. Collapse all whitespace runs to a single space.
function sanitizeParam(v) {
  const out = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.paramValue);
  return out || 'there';
}

// One slot's text for one contact: a fixed value typed once, or a contact field.
const slotText = (p, contact) => sanitizeParam(p?.source === 'fixed' ? p.value : contact[p?.source] ?? contact.name);
// The body's {{1}}, {{2}}… for one contact, as Graph's parameter objects.
const paramsFor = (values, contact) => (values || []).map(p => ({ type: 'text', text: slotText(p, contact) }));

// The header and link-button components a send needs beside the body, from the run's extra slots.
function extraComponents(extra, contact) {
  const out = [];
  for (const e of extra || []) {
    if (e.key === 'header') out.push({ type: 'header', parameters: [{ type: 'text', text: slotText(e, contact) }] });
    const m = /^button:(\d+)$/.exec(e.key || '');
    // Appended to the approved link by Meta, so it is made URL-safe; slashes stay, a path suffix is common.
    if (m) out.push({ type: 'button', sub_type: 'url', index: m[1],
                      parameters: [{ type: 'text', text: encodeURIComponent(slotText(e, contact)).replace(/%2F/gi, '/') }] });
  }
  return out;
}

// Substitutes {{1}}, {{2}}… from the same parameter array the send uses, so the
// text stored in the thread cannot drift from the text the recipient saw. An
// unsupplied slot stays as its literal {{n}} rather than becoming "undefined" —
// a placeholder is honest about not knowing; fabricated text is not.
//
// Returns null when there is no body at all, which is the signal the callers
// use to fall back to the [template: name] placeholder.
function renderBody(bodyText, params = []) {
  if (!bodyText) return null;
  return String(bodyText).replace(/\{\{\s*(\d+)\s*\}\}/g,
    (whole, n) => params[Number(n) - 1]?.text ?? whole);
}

// Meta's ceilings, per button type and overall. The opt-out quick reply counts
// toward the quick-reply allowance like any other.
const BUTTON_LIMITS  = { QUICK_REPLY: 10, URL: 2, PHONE_NUMBER: 1 };
const MAX_BUTTONS    = 10;
const HEADER_FORMATS = ['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'];
const BUTTON_LABEL   = { QUICK_REPLY: 'quick-reply', URL: 'URL', PHONE_NUMBER: 'call' };

// Server-side pre-flight. Catches the documented rejection causes before we
// spend a Graph call and a review cycle on them.
function validateTemplateInput({ displayName, bodyText, footerText, sampleValues = [], category, language,
                                 headerFormat, headerText, headerSample, headerAssetId,
                                 buttons = [], addOptOut = true }) {
  const errors = [];
  const body   = String(bodyText || '').trim();
  // Meta's codes are a language, optionally _ and a region (en, hi, pt_BR, fil); anything else is refused at Meta after review.
  if (language !== undefined && !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(String(language))) {
    errors.push(`"${language}" is not a Meta language code — use one like en, en_US, hi, ar or pt_BR (the list is under Language when you create a template)`);
  }

  if (!String(displayName || '').trim()) errors.push('Template name is required');
  if (!body) errors.push('Message body is required');
  if (body.length > LIMITS.templateBody) errors.push(`Body is ${body.length} chars — max ${LIMITS.templateBody}`);

  const vars = templateVars(body);
  vars.forEach((n, i) => {
    if (n !== i + 1) errors.push(`Variables must run {{1}}, {{2}}… with no gaps — found {{${n}}} at position ${i + 1}`);
  });
  // Positional, because buildTemplatePayload reads sampleValues by index: a
  // count of non-empty values ANYWHERE let ['', 'Asha'] pass for one variable,
  // and Meta then reviewed the 'there' fallback instead of the operator's word.
  vars.forEach((n, i) => {
    if (!String(sampleValues[i] || '').trim()) {
      errors.push(`Provide a sample value for {{${n}}} — Meta requires one to review the template`);
    }
  });
  const named = namedVariableMsg(body, headerFormat === 'TEXT' ? headerText : null);
  if (named) errors.push('Use numbered variables — {{1}}, {{2}}… — not named ones like {{first_name}}: this app cannot fill named ones.');
  if (/^\s*\{\{\s*\d+\s*\}\}/.test(body)) errors.push('Body cannot start with a variable');
  if (/\{\{\s*\d+\s*\}\}\s*$/.test(body)) errors.push('Body cannot end with a variable');

  const footer = String(footerText || '').trim();
  if (footer.length > LIMITS.templateFooter) errors.push(`Footer is ${footer.length} chars — max ${LIMITS.templateFooter}`);
  if (templateVars(footer).length) errors.push('Footer cannot contain variables');

  if (category && !['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) {
    errors.push(`Unknown category "${category}"`);
  }

  // ── Header ───────────────────────────────────────────────────────────────
  if (headerFormat) {
    if (!HEADER_FORMATS.includes(headerFormat)) {
      errors.push(`Unknown header format "${headerFormat}" — use TEXT, IMAGE, VIDEO or DOCUMENT`);
    } else if (headerFormat === 'TEXT') {
      const h = String(headerText || '').trim();
      if (!h) errors.push('Header text is required for a TEXT header');
      if (h.length > LIMITS.templateHeader) errors.push(`Header is ${h.length} chars — max ${LIMITS.templateHeader}`);
      const hv = templateVars(h);
      if (hv.length > 1) errors.push('A header can hold at most one variable, and it must be {{1}}');
      if (hv.length === 1 && hv[0] !== 1) errors.push('A header variable must be {{1}}');
      if (hv.length && !String(headerSample || '').trim()) {
        errors.push('Provide a sample value for the header variable — Meta requires one to review it');
      }
    } else if (!headerAssetId) {
      errors.push(`A ${headerFormat.toLowerCase()} header needs a file — choose a file or upload one`);
    }
  }

  // ── Buttons ──────────────────────────────────────────────────────────────
  // Meta returns a generic rejection for a bad mix, sometimes hours later. The
  // rules are documented and cheap to check here, where the operator can still
  // do something about it.
  const all = (addOptOut ? [{ type: 'QUICK_REPLY', text: OPT_OUT_LABEL }] : []).concat(buttons || []);
  if (all.length > MAX_BUTTONS) errors.push(`A template can have at most ${MAX_BUTTONS} buttons — this has ${all.length}`);
  const counts = {};
  for (const b of all) {
    const type = b?.type;
    if (!BUTTON_LIMITS[type]) { errors.push(`Unknown button type "${type || ''}"`); continue; }
    counts[type] = (counts[type] || 0) + 1;
    if (!String(b.text || '').trim()) errors.push(`Every button needs a label — one ${BUTTON_LABEL[type]} button has none`);
    if (String(b.text || '').length > LIMITS.templateButton) {
      errors.push(`Button label "${b.text}" is over ${LIMITS.templateButton} chars`);
    }
    if (type === 'URL') {
      const u = String(b.url || '').trim();
      if (!u) errors.push(`Button "${b.text || ''}" needs a URL`);
      else if (!/^https?:\/\//i.test(u)) errors.push(`Button URL "${u}" must start with http:// or https://`);
      // Meta needs a sample link to review a variable one, and this form has no field for it.
      if (/\{\{/.test(u)) errors.push(`Button "${b.text || ''}" has a variable in its URL link — use a fixed link here, or create the template in WhatsApp Manager.`);
    }
    if (type === 'PHONE_NUMBER' && !String(b.phone_number || '').trim()) {
      errors.push(`Button "${b.text || ''}" needs a phone number`);
    }
  }
  for (const [type, n] of Object.entries(counts)) {
    if (n > BUTTON_LIMITS[type]) {
      errors.push(`Meta allows at most ${BUTTON_LIMITS[type]} ${BUTTON_LABEL[type]} button${BUTTON_LIMITS[type] > 1 ? 's' : ''} — this has ${n}`);
    }
  }
  // Meta rejects a template whose quick replies are split by other button types.
  const qr = all.map((b, i) => (b?.type === 'QUICK_REPLY' ? i : -1)).filter(i => i >= 0);
  if (qr.length && qr[qr.length - 1] - qr[0] + 1 !== qr.length) {
    errors.push('Quick-reply buttons must sit together — move them next to each other (Meta rejects mixed orders).');
  }

  return errors;
}

// Pure and synchronous on purpose: the h:… handle is resolved by the route
// (ensureHandle does I/O) and arrives here as a string, so this stays a
// function every test can call directly with no network and no database.
function buildTemplatePayload({ displayName, bodyText, footerText, sampleValues = [], addOptOut,
                                category, language,
                                headerFormat, headerText, headerSample, headerHandle,
                                buttons = [] }) {
  const body   = String(bodyText || '').trim();
  const footer = String(footerText || '').trim();
  const vars   = templateVars(body);

  const bodyComponent = { type: 'BODY', text: body };
  // The example block is mandatory when the body has variables (error 2388023).
  if (vars.length) {
    bodyComponent.example = { body_text: [vars.map((_, i) => sanitizeParam(sampleValues[i]))] };
  }

  const components = [];

  // Meta requires HEADER first. A TEXT header carries text (and an example when
  // it has a variable); a media header carries no text at all — only the
  // single-use upload handle Meta reviews the template against.
  if (headerFormat === 'TEXT' && String(headerText || '').trim()) {
    const h = { type: 'HEADER', format: 'TEXT', text: String(headerText).trim() };
    if (templateVars(h.text).length) h.example = { header_text: [sanitizeParam(headerSample)] };
    components.push(h);
  } else if (headerFormat && headerFormat !== 'TEXT' && headerHandle) {
    components.push({ type: 'HEADER', format: headerFormat, example: { header_handle: [headerHandle] } });
  }

  components.push(bodyComponent);
  if (footer) components.push({ type: 'FOOTER', text: footer });

  // The opt-out goes first so it is the button a recipient reaches for. Meta
  // renders them in the order they are submitted.
  const allButtons = (addOptOut ? [{ type: 'QUICK_REPLY', text: OPT_OUT_LABEL.slice(0, LIMITS.templateButton) }] : [])
    .concat((buttons || []).map(b => {
      const out = { type: b.type, text: String(b.text || '').slice(0, LIMITS.templateButton) };
      if (b.type === 'URL')          out.url          = String(b.url || '').trim();
      if (b.type === 'PHONE_NUMBER') out.phone_number = String(b.phone_number || '').trim();
      return out;
    }));
  if (allButtons.length) components.push({ type: 'BUTTONS', buttons: allButtons });

  return {
    name:     slugify(displayName),
    language: language || 'en',
    category: category || 'MARKETING',
    components,
  };
}

// What this app can fill: a TEXT or media header, the body, a footer, and quick-reply, call and link buttons.
const SENDABLE_PARTS   = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'];
const SENDABLE_BUTTONS = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'];
const unsupportedMsg = what => `This template has ${what}, which this app cannot fill — pick or write one without it.`;

// The header {{1}} and each link button's {{1}} suffix, in send order, plus a sentence for any part nothing here can fill.
function sendShape(components = []) {
  const extraSlots = [];
  let unsupported = null;
  for (const c of components) {
    if (!SENDABLE_PARTS.includes(c.type)) unsupported ??= unsupportedMsg(`a ${String(c.type).toLowerCase().replace(/_/g, ' ')} section`);
    if (c.type === 'HEADER') {
      if (c.format && !HEADER_FORMATS.includes(c.format)) unsupported ??= unsupportedMsg(`a ${String(c.format).toLowerCase()} header`);
      if (c.format === 'TEXT' && templateVars(c.text).length) extraSlots.push({ key: 'header', label: `Header {{1}} — “${c.text}”` });
    }
    if (c.type === 'BUTTONS') {
      (c.buttons || []).forEach((b, i) => {
        if (!SENDABLE_BUTTONS.includes(b.type)) unsupported ??= unsupportedMsg(`a ${String(b.type).toLowerCase().replace(/_/g, '-')} button`);
        else if (b.type === 'URL' && templateVars(b.url).length) {
          extraSlots.push({ key: `button:${i}`, label: `Link “${b.text}” — what goes at {{1}} in ${b.url}` });
        }
      });
    }
  }
  return { extraSlots, unsupported };
}

// Graph's template shape → the flat one both the validator and the picker use.
function shapeTemplate(t) {
  const part = (type, extra = () => true) => (t.components || []).find(c => c.type === type && extra(c));
  return {
    ...sendShape(t.components),
    id:             t.id || null,
    name:           t.name,
    status:         t.status,
    category:       t.category,
    // Before a change: the category Meta moved it from. Different from category: a move Meta has announced.
    previousCategory: t.previous_category || null,
    correctCategory:  t.correct_category || null,
    language:       t.language,
    qualityScore:   t.quality_score?.score || null,
    // Graph returns the string "NONE" — not null — when a template was never
    // rejected, so passing it through lit up a red "Rejected: NONE" banner on
    // perfectly healthy APPROVED templates.
    rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
    bodyText:       part('BODY')?.text || null,
    headerText:     part('HEADER', c => c.format === 'TEXT')?.text || null,
    headerFormat:   part('HEADER')?.format || null,
    buttons:        part('BUTTONS')?.buttons || [],
  };
}

// Graph paginates message_templates at 200 a page. A WABA with a long history
// of templates would otherwise have its later pages silently dropped, and the
// picker would just look like it was missing templates nobody deleted.
// Bounded at 10 pages (2,000 templates) so a paging loop on Meta's side — or a
// WABA genuinely that large — cannot hang the request forever.
const MAX_TEMPLATE_PAGES = 10;

// No answer from Meta: no way there, a timeout, or a web page in its place.
// It is thrown with a mark, for a caller that tells it from a fault of this app.
const noAnswer = e => { throw Object.assign(e, { noAnswer: true }); };

// One Graph call for message_templates, followed across every page.  `name`
// filters to a single template (still possibly several language variants);
// omitting it lists the whole WABA, which is what the UI's picker needs.
// When Meta refuses: its words in `error`, and its whole error in `refusal`, for a caller that tells it by its number.
async function fetchTemplates(name) {
  if (!CFG.accessToken) return { error: 'Access Token not set' };
  const wabaId = await resolveWabaId().catch(noAnswer);
  if (!wabaId) {
    return { error: 'WABA_ID is not set. Copy it from Meta for Developers → your app → WhatsApp → API Setup ("WhatsApp Business Account ID"), put it in .env, and restart.' };
  }
  let url = `https://graph.facebook.com/${CFG.apiVersion}/${wabaId}/message_templates`
    + `?limit=200&fields=id,name,status,category,previous_category,correct_category,language,quality_score,rejected_reason,components`
    + (name ? `&name=${encodeURIComponent(name)}` : '');
  const all = [];
  for (let page = 0; page < MAX_TEMPLATE_PAGES && url; page++) {
    const data = await fetch(url, { headers: graphHeaders(), signal: AbortSignal.timeout(TIMEOUTS.graphMs) }).then(r => r.json()).catch(noAnswer);
    if (data.error) return { error: data.error.message || 'Meta gave no reason', refusal: data.error };
    all.push(...(data.data || []));
    url = data.paging?.next || null;
  }
  const templates = all.map(shapeTemplate);
  // Graph is our own account's truth, so every fetch is also a check for what Meta changed since the last one.
  if (observeTemplates(templates)) emit('template-events');
  // The template campaigns send follows Graph's category as it follows the webhook's: it sets the cost estimate and the routing.
  const sent = templates.find(t => t.name === S.config.templateName && langOf(t.language) === langOf(S.config.templateLanguage));
  if (sent?.category && S.config.templateCategory && sent.category !== S.config.templateCategory) {
    log('warn', `template "${sent.name}" is now ${sent.category} at Meta (was ${S.config.templateCategory} here) — the cost estimate now uses the ${sent.category} rate`);
    S.config.templateCategory = sent.category;
    require('./campaign').saveCampaign();   // lazily: campaign.js requires this module
    broadcast();
  }
  return { found: !!all.length, templates };
}

// Every 6 hours, and a minute after boot: a recategorisation is caught even when nobody opens the dashboard or subscribes the webhook.
const TEMPLATE_WATCH_MS = 6 * 60 * 60 * 1000;
function startTemplateWatch() {
  const check = () => {
    if (!CFG.accessToken) return;
    fetchTemplates().then(r => { if (r?.error) log('info', `Template check skipped: ${r.error}`); })
      .catch(e => log('info', `Template check skipped: ${e.message}`));
  };
  setTimeout(check, 60 * 1000).unref();
  setInterval(check, TEMPLATE_WATCH_MS).unref();
}

// Validate template — fetches status, category, language, body text from Meta
async function validateTemplate(templateName) {
  // An empty name would make fetchTemplates omit the &name= filter, list the
  // whole WABA, and adoptTemplate would then adopt the FIRST template's status
  // and body under a name nobody chose — enough to launch a run whose every
  // send posts template.name '' and fails with 132001.
  if (!String(templateName || '').trim()) return { found: false, name: templateName };
  const r = await fetchTemplates(templateName);
  if (r.error) return r;
  if (!r.found) return { found: false, name: templateName };
  return r;
}

// Called whenever the active template changes. Keeps any values already typed
// for slots that still exist, so re-picking a template does not wipe your input.
// Body slots first, then one per extra slot (header, link suffixes), which start blank so Start asks for them.
function resizeParamValues(count, extraSlots = []) {
  const prev = S.config.paramValues || [];
  const prevCount = S.config.paramCount ?? prev.length;
  const prevKeys = (S.config.extraSlots || []).map(x => x.key);
  const kept = key => (prevKeys.includes(key) ? prev[prevCount + prevKeys.indexOf(key)] : null);
  S.config.paramCount  = count;
  S.config.extraSlots  = extraSlots;
  S.config.paramValues = Array.from({ length: count }, (_, i) =>
    (i < prevCount && prev[i]) || { source: i === 0 ? 'name' : 'fixed', value: '' })
    .concat(extraSlots.map(x => kept(x.key) || { source: 'fixed', value: '' }));
}

// A campaign reads S.config.templateName (and templateLanguage) on every
// send, so changing either mid-run sends the rest of the list a different
// message. DELETE was already refused for this reason; adoption, /config and
// create are the same identity question asked from three different doors.
// Same-identity re-validation (a status refresh of the template already
// sending) is allowed — sameName/sameLang are vacuously true when the caller
// does not name a name or a language at all, which is how routes that never
// touch identity (like the 15s status poll's bare re-adopt) pass through.
function templateLocked(name, language) {
  if (!campaignActive() || !S.config.templateName) return null;
  const sameName = !name || name === S.config.templateName;
  const sameLang = !language || language === S.config.templateLanguage;
  return sameName && sameLang ? null
    : `A campaign is sending “${S.config.templateName}” right now — stop it before switching templates.`;
}

// When a template lookup succeeds, make it the active one: remember its status
// (gates Start) and how many variables its body needs (drives buildParams).
function adoptTemplate(name, result, language) {
  // templateLocked treats a missing language as "same" so a bare status poll
  // of the running template is not refused — but that leaves `language`
  // undefined below, where "no language given" means "prefer any APPROVED
  // variant", not "keep the one already sending". A GET with no ?language=
  // against the exact template mid-campaign must resolve to the identity
  // it is already checking, or the poll itself can switch the campaign's
  // language to whichever APPROVED variant Meta happened to list first.
  if (!language && campaignActive() && name === S.config.templateName) language = S.config.templateLanguage;

  // Defence in depth: /validate-template and /config already check this
  // before calling in, but /start (routes/campaign.js) calls straight through
  // to here, so the guard has to hold even when nothing upstream asked first.
  const lockMsg = templateLocked(name, language);
  if (lockMsg) return { ok: false, error: lockMsg };

  // Exact name first — Graph's own &name= filter should already guarantee
  // this, but a caller can hand in an unfiltered list (fetchTemplates() with
  // no name), and a fuzzy match here would adopt the wrong template's status
  // and body under a name the operator did not pick. With no language given,
  // prefer an APPROVED variant — the one that can actually send — over
  // whichever Graph happened to list first.
  const list = (result?.templates || []).filter(x => x.name === name);
  const t = language ? list.find(x => x.language === language)
                     : (list.find(x => x.status === 'APPROVED') || list[0]);
  if (!t) {
    // NOT_FOUND either way: the name matched nothing, or it matched but not
    // this language — an explicit language Meta has no variant for must not
    // silently fall back to a different one and send it. A fetch error
    // (result.error set) is the one case left alone: "could not ask Meta" is
    // not the same fact as "Meta says this does not exist".
    if (result && !result.error) S.config.templateStatus = 'NOT_FOUND';
    return;
  }
  // Read BEFORE templateName is overwritten: re-adopting the template that is
  // already active must not clobber the attachment the operator picked this
  // session. This function runs on every validate-template call and on the
  // 15-second status poll, and each of those used to reset headerAssetId to
  // the row's approval-time asset — null for a template created outside this
  // app — so the file chosen in the Attachment picker vanished within seconds
  // and the screen went back to "choose the file to send".
  const samePick = S.config.templateName === name;
  S.config.templateName     = name;
  // adoptTemplate is the single funnel through which Meta's shaped template
  // reaches S.config, which is what lets startRun keep its one-argument
  // signature: the body arrives here or not at all.
  S.config.templateBody     = t.bodyText || null;
  // Meta decides the shape, and ONLY Meta — components are fetched fresh on
  // every validate, so t.headerFormat is never stale the way a locally
  // remembered row can be. `?? row?.header_format` looks like a safer
  // fallback and is exactly backwards: when Meta's current copy has no
  // header, t.headerFormat is null, and `??` treats null as "ask the row
  // instead" — resurrecting a header a re-approved template no longer has.
  // `||` deliberately does not fall through here.
  S.config.headerFormat     = t.headerFormat || null;
  const row = getTemplateRow(name, t.language);
  // The row's only remaining job is WHICH file, and only when Meta says there
  // is a media header to send one for. A format that is not IMAGE/VIDEO/
  // DOCUMENT has nothing to attach, so any remembered pick is cleared — that
  // is what lets /start's "choose a file" check trust S.config.headerAssetId
  // rather than re-deriving the shape itself.
  if (!['IMAGE', 'VIDEO', 'DOCUMENT'].includes(S.config.headerFormat)) {
    S.config.headerAssetId = null;
  } else {
    // The row is a fallback, never an override: switching templates (or a
    // cleared selection — /api/config sets null on purpose) restores the
    // approval-time asset, but the operator's live choice for the active
    // template wins.
    S.config.headerAssetId = samePick && S.config.headerAssetId != null
      ? S.config.headerAssetId
      : row?.header_asset ?? null;
  }
  S.config.templateStatus   = t.status;
  S.config.templateCategory = t.category;
  S.config.templateLanguage = t.language;
  // This app only fills positional {{1}}, {{2}}… — a named variable in either
  // the body or a TEXT header must refuse at Start with a sentence, not send
  // the literal "{{first_name}}" text to a customer. Cleared here too, so
  // switching back to a positional template does not leave a stale refusal
  // from the last one adopted.
  S.config.templateUnsupported = namedVariableMsg(t.bodyText, t.headerText) || t.unsupported || null;
  resizeParamValues(templateVars(t.bodyText).length, t.extraSlots || []);
  CFG.templateName          = name;
  broadcast();
}

// ── Local template memory ──────────────────────────────────────────────────────
// Meta stays the source of truth for the status column — the approval poller
// keeps reading it from Graph. This row records what WE submitted, which
// GET /message_templates does not return in usable form: no display name, and
// no link back to the file on our disk. Without it, a template approved with an
// attachment cannot find its own attachment.
const upsertTemplate = db.prepare(`
  INSERT INTO templates (name, display_name, language, category, header_format, header_text,
                         header_asset, body_text, footer_text, buttons_json, var_count, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(name, language) DO UPDATE SET
    display_name  = excluded.display_name,
    category      = excluded.category,
    header_format = excluded.header_format,
    header_text   = excluded.header_text,
    header_asset  = excluded.header_asset,
    body_text     = excluded.body_text,
    footer_text   = excluded.footer_text,
    buttons_json  = excluded.buttons_json,
    var_count     = excluded.var_count,
    status        = excluded.status
`);
const selectTemplate     = db.prepare('SELECT * FROM templates WHERE name = ? AND language = ?');
const selectTemplateAny  = db.prepare('SELECT * FROM templates WHERE name = ? ORDER BY created_at DESC LIMIT 1');

function saveTemplateRow({ name, displayName, language, category, headerFormat, headerText,
                           headerAssetId, bodyText, footerText, buttons = [], varCount = 0, status }) {
  upsertTemplate.run(
    name, displayName ?? null, language || 'en', category || 'MARKETING',
    headerFormat ?? null, headerText ?? null, headerAssetId ?? null,
    bodyText || '', footerText ?? null,
    buttons.length ? JSON.stringify(buttons) : null,
    varCount, status ?? null, Date.now(),
  );
}

// The variant asked for; with no language, the newest row under the name.
const getTemplateRow = (name, language = null) =>
  (language ? selectTemplate.get(name, language) : selectTemplateAny.get(name)) || null;

// ── Delete ─────────────────────────────────────────────────────────────────────
// Meta's DELETE takes a template *name* and removes every language variant of
// it. There is no undo and no way to reuse the name for 30 days, so the caller
// is expected to have confirmed with the operator first.
// Meta's delete by name removes every language, so the local rows go with it and stop holding their header files (B16).
const dropTemplateRows = db.prepare('DELETE FROM templates WHERE name = ?');

async function deleteTemplate(name) {
  if (!name) return { ok: false, error: 'Template name is required' };
  if (!CFG.accessToken) return { ok: false, error: 'Access Token not configured' };
  const wabaId = await resolveWabaId();
  if (!wabaId) return { ok: false, error: 'WABA ID unavailable. Set WABA_ID or verify BUSINESS_ID.' };

  const url = `${wabaId}/message_templates?name=${encodeURIComponent(name)}`;
  try {
    const res  = await fetch(graphUrl(url), { method: 'DELETE', headers: graphHeaders(),
                                               signal: AbortSignal.timeout(TIMEOUTS.graphMs) });
    const data = await res.json();
    if (data.error) {
      const code = data.error.code || 0;
      const hint = explainError(code) || explainError(data.error.error_subcode);
      log('error', `Could not delete template "${name}" [${code}] ${data.error.message}`);
      return { ok: false, error: data.error.error_user_msg || data.error.message, hint };
    }
    const rows = dropTemplateRows.run(name).changes;
    log('warn', `Template "${name}" deleted from Meta — every language variant is gone${rows ? '; its header file is free to delete' : ''}`);
    // The deleted template cannot be the active one any more; clearing the
    // status is what stops /api/start from launching against a ghost.
    if (S.config.templateName === name) S.config.templateStatus = 'NOT_FOUND';
    broadcast();
    return { ok: true, name };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  slugify, templateVars, sanitizeParam, slotText, paramsFor, extraComponents, sendShape, renderBody, validateTemplateInput, buildTemplatePayload,
  shapeTemplate, fetchTemplates, validateTemplate, resizeParamValues, adoptTemplate, startTemplateWatch,
  templateLocked, namedVariableMsg, deleteTemplate, graphSend,
  BUTTON_LIMITS, MAX_BUTTONS, saveTemplateRow, getTemplateRow,
};
