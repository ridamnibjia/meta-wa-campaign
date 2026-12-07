'use strict';
// What Meta changed about each template, in order: fed by the webhooks and by the template list fetched from Graph.
const { db } = require('../lib/db');
const { tx } = require('./messages');
const { log } = require('../state');
const { istDateTime } = require('../lib/schedule');

// Graph says "en_US", these webhooks say "en-US": one spelling is stored so both sources find the same template.
const langOf = l => String(l || '').replace(/-/g, '_');
const KINDS = ['category', 'category_soon', 'status', 'quality'];

const latestQ = db.prepare(
  'SELECT id, to_value, effective_at FROM template_events WHERE name = ? AND language = ? AND kind = ? ORDER BY id DESC LIMIT 1');
const setEffectiveQ = db.prepare('UPDATE template_events SET effective_at = ? WHERE id = ?');
const insertQ = db.prepare(`INSERT INTO template_events
  (at, name, language, kind, from_value, to_value, effective_at, reason, template_id, source)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

// Returns the new row's id, or null when this is news already recorded (a replay, or the webhook and the poll both saw it).
function recordTemplateEvent({ name, language, kind, from = null, to = null, effectiveAt = null, reason = null, templateId = null, source }) {
  if (!name || !KINDS.includes(kind)) return null;
  const lang = langOf(language);
  const last = latestQ.get(name, lang, kind);
  // The poll knows no date for an announced move, so an undated copy of the same move is the same news; a date fills the gap.
  if (last && last.to_value === (to ?? null)) {
    if ((last.effective_at ?? null) === (effectiveAt ?? null) || effectiveAt == null) return null;
    if (last.effective_at == null) { setEffectiveQ.run(effectiveAt, last.id); return null; }
  }
  const r = insertQ.run(Date.now(), name, lang, kind, from, to, effectiveAt, reason,
                        templateId == null ? null : String(templateId), source);
  return Number(r.lastInsertRowid);
}

const seenQ = db.prepare('SELECT category, status, quality FROM template_seen WHERE name = ? AND language = ?');
const upsertSeenQ = db.prepare(`INSERT INTO template_seen (name, language, category, status, quality, at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(name, language) DO UPDATE SET category = excluded.category, status = excluded.status,
                                            quality = excluded.quality, at = excluded.at`);
const setRowCategoryQ = db.prepare('UPDATE templates SET category = ? WHERE name = ? AND language = ?');

// Statuses and ratings that need the operator, logged as warnings; the rest are good news or routine.
const BAD_STATUS = ['REJECTED', 'PAUSED', 'DISABLED', 'FLAGGED', 'PENDING_DELETION', 'ARCHIVED', 'LIMIT_EXCEEDED'];
const BAD_QUALITY = ['YELLOW', 'RED'];

// Graph's list against what this server saw last: a first sighting is a baseline, unless Graph names a previous category.
function observeTemplates(list) {
  const found = [];
  tx(() => {
    for (const t of list || []) {
      if (!t?.name) continue;
      const lang = langOf(t.language);
      const prev = seenQ.get(t.name, lang);
      const add = (kind, from, to, reason = null) => {
        const id = recordTemplateEvent({ name: t.name, language: lang, kind, from, to, reason, templateId: t.id, source: 'poll' });
        if (id) found.push({ kind, name: t.name, language: lang, from, to });
      };
      if (prev) {
        if (t.category && prev.category && t.category !== prev.category) add('category', prev.category, t.category);
        if (t.status && prev.status && t.status !== prev.status) add('status', prev.status, t.status, t.rejectedReason || null);
        if (t.qualityScore && prev.quality && t.qualityScore !== prev.quality) add('quality', prev.quality, t.qualityScore);
      } else if (t.previousCategory && t.category && t.previousCategory !== t.category) {
        add('category', t.previousCategory, t.category);
      }
      if (t.correctCategory && t.category && t.correctCategory !== t.category) add('category_soon', t.category, t.correctCategory);
      if (t.category && (!prev || t.category !== prev.category)) setRowCategoryQ.run(t.category, t.name, lang);
      upsertSeenQ.run(t.name, lang, t.category || prev?.category || null, t.status || prev?.status || null,
                      t.qualityScore || prev?.quality || null, Date.now());
    }
  });
  for (const e of found) {
    const label = `template "${e.name}" (${e.language})`;
    if (e.kind === 'category_soon') log('warn', `${label} will be moved by Meta from ${e.from} to ${e.to} — from then each message costs the ${e.to} rate; you can ask Meta to review it`);
    else if (e.kind === 'category') log('warn', `${label} was moved by Meta from ${e.from} to ${e.to} — each message now costs the ${e.to} rate; you can ask Meta to review it`);
    else if (e.kind === 'status') log(BAD_STATUS.includes(e.to) ? 'warn' : 'info', `${label} is now ${e.to} (was ${e.from})`);
    else log(BAD_QUALITY.includes(e.to) ? 'warn' : 'info', `${label} quality is now ${e.to} (was ${e.from})`);
  }
  return found.length;
}

// The webhook's view of a template, kept in step so the next poll does not report the same change as news.
const seenSetQ = {
  category: db.prepare('UPDATE template_seen SET category = ?, at = ? WHERE name = ? AND language = ?'),
  status:   db.prepare('UPDATE template_seen SET status = ?, at = ? WHERE name = ? AND language = ?'),
  quality:  db.prepare('UPDATE template_seen SET quality = ?, at = ? WHERE name = ? AND language = ?'),
};
const noteSeen = (field, name, language, value) => { if (value) seenSetQ[field].run(value, Date.now(), name, langOf(language)); };
const lastSeen = (name, language) => seenQ.get(name, langOf(language)) || null;

// Meta documents no per-account link and no appeal API: this page, then Go to Business Support › Template Category Updates.
const MANAGER_URL = 'https://business.facebook.com/latest/whatsapp_manager/message_templates';
const APPEAL_STEPS = 'In WhatsApp Manager open Message Templates, click Go to Business Support, then Template Category Updates, select the template and click Request Review. Meta allows 60 days from the change.';

const recentQ = db.prepare('SELECT * FROM template_events ORDER BY id DESC LIMIT ?');
const unseenCountQ = db.prepare('SELECT count(*) AS n FROM template_events WHERE seen_at IS NULL');
const markSeenQ = db.prepare('UPDATE template_events SET seen_at = ? WHERE id = ? AND seen_at IS NULL');
const markAllSeenQ = db.prepare('UPDATE template_events SET seen_at = ? WHERE seen_at IS NULL');

const shape = r => ({
  id: r.id, at: r.at, name: r.name, language: r.language, kind: r.kind, from: r.from_value, to: r.to_value,
  effectiveAt: r.effective_at, reason: r.reason, templateId: r.template_id, source: r.source, seen: r.seen_at != null,
});

const recentTemplateEvents = (limit = 50) => recentQ.all(Math.min(Math.max(Number(limit) || 50, 1), 500)).map(shape);
const unseenTemplateEvents = () => unseenCountQ.get().n;

// Dismissing hides the banner only; the history keeps every row.
function markTemplateEventsSeen(ids) {
  const at = Date.now();
  if (!Array.isArray(ids)) return markAllSeenQ.run(at).changes;
  let n = 0;
  tx(() => { for (const id of ids.slice(0, 500)) if (Number.isInteger(Number(id))) n += markSeenQ.run(at, Number(id)).changes; });
  return n;
}

// One sentence per event for log lines and the CSV of the history; the screen builds its own with the reader's clock.
function describeTemplateEvent(e) {
  const label = `"${e.name}" (${e.language})`;
  if (e.kind === 'category_soon') return `${label} will be moved to ${e.to}${e.effectiveAt ? ` on ${istDateTime(e.effectiveAt)}` : ' soon'}`;
  if (e.kind === 'category') return `${label} moved from ${e.from || '?'} to ${e.to}`;
  if (e.kind === 'quality') return `${label} quality ${e.from ? `${e.from} → ` : ''}${e.to}`;
  return `${label} ${e.from ? `${e.from} → ` : ''}${e.to}${e.reason ? ` (${e.reason})` : ''}`;
}

module.exports = { recordTemplateEvent, observeTemplates, noteSeen, lastSeen, recentTemplateEvents, unseenTemplateEvents,
                   markTemplateEventsSeen, describeTemplateEvent, langOf, BAD_STATUS, BAD_QUALITY, MANAGER_URL, APPEAL_STEPS };
