// shadcn/ui's component shapes, hand-written because shadcn needs a bundler and
// this app deliberately has none. Same prop names and variant names, so porting
// to the real thing later is mechanical.
const { useState, useEffect, useRef, useCallback, useMemo } = React;

const cn = (...xs) => xs.filter(Boolean).join(' ');

// Why a contact is switched off. The server stores the machine-readable reason;
// these are the words an operator reads. It lives here rather than in a view
// because two of them render it, and this file is the first script on the page.
const REASON_LABEL = {
  opt_out:     'opted out',
  manual:      'disabled by you',
  failed_hard: 'undeliverable',
};

// ── Dates, always in IST ───────────────────────────────────────────────────────
// Every retry time and finish time on every screen goes through these two. The
// screens used to print a bare clock ("next 01:55 pm") in the BROWSER's zone:
// a 131049 retry is a day out, so the time meant tomorrow and read as overdue —
// the campaign looked stuck and the owner pressed Stop on the people the ladder
// was about to reach. And a laptop set to another zone printed a different
// hour from the server's log.
//
// IST by arithmetic, not by toLocaleString: the zone is +05:30 with no daylight
// saving, so shifting the instant and reading UTC fields IS India's wall clock,
// whatever the browser is set to. The same arithmetic as the server's
// lib/schedule.js:istDateTime, character for character — test.js runs this
// block and holds the two to the same output.
//
// whenIST says "today"/"tomorrow" because it runs at RENDER time, against the
// clock it is read by. The server never does — its strings are stored and go
// stale across midnight.
// A person's id for a reader: +digits for a phone, @username (or "username user") for a WhatsApp user ID.
// Fenced so test.js checks it against lib/phone.js's isBsuid; never print a bare + in front of a key.
// <identity>
const isBsuidKey = k => /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/.test(String(k || ''));
const idLabel = (key, username) => (isBsuidKey(key) ? (username ? `@${username}` : 'username user') : `+${key}`);
// </identity>

// <ist-dates>
// The business's offset from /locale.js (TZ_OFFSET in .env); IST when the page has none.
const IST_MS = typeof window !== 'undefined' && Number.isFinite(window.WA_LOCALE?.tzOffsetMs) ? window.WA_LOCALE.tzOffsetMs : 5.5 * 3600000;
const IST_DAY_NAMES   = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const IST_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const istClockOf = ist => {
  const h = ist.getUTCHours();
  return `${h % 12 || 12}:${String(ist.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
const clockIST = ms => istClockOf(new Date(Number(ms) + IST_MS));
const istDayNumber = ms => Math.floor((ms + IST_MS) / 86400000);
// "Wed 21 Oct, 1:55 pm" — absolute, for anything that is a record rather than
// a countdown.
const stampIST = ms => {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const ist = new Date(Number(ms) + IST_MS);
  return `${IST_DAY_NAMES[ist.getUTCDay()]} ${ist.getUTCDate()} ${IST_MONTH_NAMES[ist.getUTCMonth()]}, ${istClockOf(ist)}`;
};
// "today, 1:55 pm" / "tomorrow, 1:55 pm" / "Wed 21 Oct, 1:55 pm".
const whenIST = (ms, now = Date.now()) => {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const days = istDayNumber(Number(ms)) - istDayNumber(now);
  if (days === 0) return `today, ${istClockOf(new Date(Number(ms) + IST_MS))}`;
  if (days === 1) return `tomorrow, ${istClockOf(new Date(Number(ms) + IST_MS))}`;
  return stampIST(ms);
};
// "9 Dec 2026" — a plain date in the business's zone.
const dayIST = ms => {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  const t = new Date(Number(ms) + IST_MS);
  return `${t.getUTCDate()} ${IST_MONTH_NAMES[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
};
// </ist-dates>
// The rest of the business's settings for copy: its zone's name, its night and the country a bare number is guessed into.
const LOCALE = { tzLabel: 'IST', countryCode: '91', quietStart: 23, quietEnd: 5, ...(window.WA_LOCALE || {}) };
const hourLabel = h => `${h % 12 || 12}:00 ${h < 12 ? 'am' : 'pm'}`;
const QUIET_SENTENCE = `between ${hourLabel(LOCALE.quietEnd)} and ${hourLabel(LOCALE.quietStart)} ${LOCALE.tzLabel}`;
const PHONE_HINT = LOCALE.countryCode ? `+${LOCALE.countryCode}…` : '+<country code>…';

// ── Card ───────────────────────────────────────────────────────────────────────
const Card = ({ className, children, ...p }) => (
  <div className={cn('rounded-lg border border-border bg-card text-card-foreground shadow-sm', className)} {...p}>{children}</div>
);
// `row` rather than a flex-row class in className: Tailwind gives both
// utilities the same specificity, so which one wins depends on stylesheet
// order — a coin flip that silently centred half the card headers.
const CardHeader = ({ className, row, children }) => (
  <div className={cn('p-5 pb-3', row ? 'flex items-center justify-between gap-3' : 'flex flex-col space-y-1.5', className)}>
    {children}
  </div>
);
const CardTitle = ({ className, children }) => (
  <h3 className={cn('text-sm font-semibold leading-none tracking-tight', className)}>{children}</h3>
);
const CardDescription = ({ className, children }) => (
  <p className={cn('text-xs text-muted-foreground', className)}>{children}</p>
);
const CardContent = ({ className, children }) => (
  <div className={cn('p-5 pt-0', className)}>{children}</div>
);

// ── Button ─────────────────────────────────────────────────────────────────────
const BTN_VARIANTS = {
  default:     'bg-primary text-primary-foreground hover:bg-primary/90',
  destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  outline:     'border border-border bg-background hover:bg-accent hover:text-accent-foreground',
  secondary:   'bg-secondary text-secondary-foreground hover:bg-secondary/80',
  ghost:       'hover:bg-accent hover:text-accent-foreground',
  link:        'text-primary underline-offset-4 hover:underline',
};
const BTN_SIZES = { default: 'h-9 px-4 py-2', sm: 'h-8 px-3 text-xs', lg: 'h-11 px-6', icon: 'h-9 w-9' };

const Button = ({ variant = 'default', size = 'default', className, children, ...p }) => (
  <button
    className={cn(
      'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
      'disabled:pointer-events-none disabled:opacity-50',
      BTN_VARIANTS[variant], BTN_SIZES[size], className
    )}
    {...p}
  >{children}</button>
);

// ── Badge ──────────────────────────────────────────────────────────────────────
const BADGE_VARIANTS = {
  default:     'border-transparent bg-primary text-primary-foreground',
  secondary:   'border-transparent bg-secondary text-secondary-foreground',
  destructive: 'border-transparent bg-destructive text-destructive-foreground',
  success:     'border-transparent bg-success text-success-foreground',
  warning:     'border-transparent bg-warning text-warning-foreground',
  outline:     'text-foreground border-border',
};
const Badge = ({ variant = 'default', className, children }) => (
  <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold', BADGE_VARIANTS[variant], className)}>{children}</span>
);

// Meta's template statuses mapped once, so every view labels them the same way.
const STATUS_VARIANT = { APPROVED: 'success', PENDING: 'warning', IN_APPEAL: 'warning', REJECTED: 'destructive', PAUSED: 'warning', DISABLED: 'destructive' };

// ── Form controls ──────────────────────────────────────────────────────────────
const FIELD = 'flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors ' +
              'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
              'disabled:cursor-not-allowed disabled:opacity-50';

const Input    = ({ className, ...p }) => <input className={cn(FIELD, 'h-9', className)} {...p} />;
const Textarea = ({ className, ...p }) => <textarea className={cn(FIELD, 'min-h-[80px]', className)} {...p} />;
const Select   = ({ className, children, ...p }) => (
  <select className={cn(FIELD, 'h-9 cursor-pointer', className)} {...p}>{children}</select>
);
const Label = ({ className, children, ...p }) => (
  <label className={cn('text-xs font-medium leading-none text-foreground', className)} {...p}>{children}</label>
);

const Field = ({ label, hint, children }) => (
  <div className="space-y-1.5">
    {label && <Label>{label}</Label>}
    {children}
    {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
  </div>
);

const Switch = ({ checked, onChange, label }) => (
  <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2 text-sm">
    <span className={cn('relative h-5 w-9 shrink-0 rounded-full transition-colors', checked ? 'bg-primary' : 'bg-input')}>
      <span className={cn('absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-background shadow transition-transform',
                          checked ? 'translate-x-4' : 'translate-x-0')} />
    </span>
    {label && <span className="text-muted-foreground">{label}</span>}
  </button>
);

// ── Dialog ─────────────────────────────────────────────────────────────────────
// Native <dialog>: Esc-to-close, focus trapping, inert background and top-layer
// stacking come from the browser. A div overlay would need all four hand-built.
const Dialog = ({ open, onClose, title, description, children, footer, className }) => {
  const ref = useRef(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog ref={ref} onClose={onClose} onClick={e => { if (e.target === ref.current) onClose(); }}
      className={cn('backdrop:bg-black/50 rounded-lg border border-border bg-card p-0 text-card-foreground shadow-lg',
                    'w-[min(36rem,92vw)] max-h-[85vh] overflow-hidden', className)}>
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <div className="flex items-start gap-4 border-b border-border p-5">
            <div className="flex-1 space-y-1">
              <h2 className="text-base font-semibold">{title}</h2>
              {description && <p className="text-xs text-muted-foreground">{description}</p>}
            </div>
            <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">✕</Button>
          </div>
          <div className="flex-1 overflow-y-auto p-5">{children}</div>
          {footer && <div className="flex justify-end gap-2 border-t border-border p-4">{footer}</div>}
        </div>
      )}
    </dialog>
  );
};

// ── Misc ───────────────────────────────────────────────────────────────────────
const Empty = ({ icon, title, children }) => (
  <div className="flex flex-col items-center justify-center gap-1 px-6 py-12 text-center">
    {icon && <div className="mb-1 text-2xl opacity-60">{icon}</div>}
    <p className="text-sm font-medium">{title}</p>
    {children && <p className="max-w-sm text-xs text-muted-foreground">{children}</p>}
  </div>
);

const Separator = ({ className }) => <div className={cn('h-px w-full bg-border', className)} />;

const Alert = ({ variant = 'default', title, children, action }) => {
  const tone = {
    default:     'border-border bg-muted/50',
    warning:     'border-warning/40 bg-warning/10',
    destructive: 'border-destructive/40 bg-destructive/10',
    success:     'border-success/40 bg-success/10',
  }[variant];
  return (
    <div className={cn('flex items-start gap-3 rounded-lg border p-4 text-sm', tone)}>
      <div className="flex-1 space-y-1">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className="text-xs text-muted-foreground">{children}</div>}
      </div>
      {action}
    </div>
  );
};

// Common Meta template language codes, offered as suggestions; any other code Meta supports can still be typed.
const TEMPLATE_LANGUAGES = [
  ['en', 'English'], ['en_US', 'English (US)'], ['en_GB', 'English (UK)'], ['hi', 'Hindi'], ['bn', 'Bengali'],
  ['gu', 'Gujarati'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['pa', 'Punjabi'], ['ta', 'Tamil'],
  ['te', 'Telugu'], ['ur', 'Urdu'], ['ar', 'Arabic'], ['ar_AE', 'Arabic (UAE)'], ['he', 'Hebrew'], ['fa', 'Persian'],
  ['tr', 'Turkish'], ['es', 'Spanish'], ['es_MX', 'Spanish (Mexico)'], ['es_ES', 'Spanish (Spain)'], ['pt_BR', 'Portuguese (Brazil)'],
  ['pt_PT', 'Portuguese (Portugal)'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['nl', 'Dutch'], ['ru', 'Russian'],
  ['uk', 'Ukrainian'], ['pl', 'Polish'], ['id', 'Indonesian'], ['ms', 'Malay'], ['th', 'Thai'], ['vi', 'Vietnamese'],
  ['fil', 'Filipino'], ['zh_CN', 'Chinese (simplified)'], ['zh_HK', 'Chinese (Hong Kong)'], ['zh_TW', 'Chinese (Taiwan)'],
  ['ja', 'Japanese'], ['ko', 'Korean'], ['sw', 'Swahili'], ['zu', 'Zulu'], ['af', 'Afrikaans'],
];
const languageName = code => TEMPLATE_LANGUAGES.find(([c]) => c === code)?.[1] || code;
// Right-to-left scripts: their text boxes and previews get dir="rtl" so punctuation and variables land where a reader expects.
const RTL_LANGUAGES = ['ar', 'he', 'fa', 'ur', 'ps', 'prs'];
const isRtl = code => RTL_LANGUAGES.includes(String(code || '').split('_')[0]);

// What Meta changed about a template, as one sentence with its date: shared by the banner and the history list.
const TEMPLATE_BAD = ['REJECTED', 'PAUSED', 'DISABLED', 'FLAGGED', 'PENDING_DELETION', 'ARCHIVED', 'LIMIT_EXCEEDED', 'YELLOW', 'RED'];
function templateEventLine(e, rates = {}, currency = '₹') {
  const who = `“${e.name}” (${e.language || 'all languages'})`;
  const rate = c => (rates && Number(rates[c]) > 0 ? ` (${money(rates[c], currency)} each)` : '');
  // A webhook arrives as Meta acts; the six-hourly poll only says when this server noticed.
  const stamp = e.source === 'poll' ? `noticed ${stampIST(e.at)}` : stampIST(e.at);
  if (e.kind === 'category_soon' && e.effectiveAt && e.effectiveAt <= Date.now()) {
    return { tone: 'warning', text: `${who} was due to move from ${e.from || 'its category'} to ${e.to} on ${stampIST(e.effectiveAt)}. Each message now costs the ${e.to} rate${rate(e.to)}. You can ask Meta to review it.` };
  }
  if (e.kind === 'category_soon') {
    const when = e.effectiveAt ? whenIST(e.effectiveAt) : 'soon';
    return { tone: 'warning', text: `${who} will be moved from ${e.from || 'its category'} to ${e.to} ${/^(today|tomorrow|soon)/.test(when) ? when : `on ${when}`}. From then each message costs the ${e.to} rate${rate(e.to)}. You can ask Meta to review it.` };
  }
  if (e.kind === 'category') {
    return { tone: 'warning', text: `Meta moved ${who} from ${e.from || 'its old category'} to ${e.to} (${stamp}). Each message now costs the ${e.to} rate${rate(e.to)}. If the message really is ${e.from || 'what you submitted'}, ask Meta to review it.` };
  }
  if (e.kind === 'quality') {
    const bad = TEMPLATE_BAD.includes(e.to);
    return { tone: bad ? 'warning' : 'success', text: `${who} quality is now ${e.to}${e.from ? ` (was ${e.from})` : ''} — ${stamp}.${e.to === 'RED' ? ' People are blocking or reporting it; Meta pauses a template that stays low.' : ''}` };
  }
  const bad = TEMPLATE_BAD.includes(e.to);
  return { tone: bad ? 'destructive' : e.to === 'APPROVED' ? 'success' : 'default',
           text: `${who} is now ${e.to}${e.from ? ` (was ${e.from})` : ''} — ${stamp}.${e.reason ? ` Meta says: ${e.reason}.` : ''}` };
}

// A labelled number, used across the dashboard and campaign views.
const Stat = ({ label, value, tone, hint }) => (
  <Card className="p-4">
    <p className="text-xs font-medium text-muted-foreground">{label}</p>
    <p className={cn('mt-1 text-2xl font-bold tabular-nums tracking-tight', tone)}>{value}</p>
    {hint && <p className="mt-0.5 text-[11px] text-muted-foreground">{hint}</p>}
  </Card>
);

const Progress = ({ value, className }) => {
  // One clamp, read by both the bar's width and its own aria-valuenow — a
  // caller passing an out-of-range value (150, -10) must not report an
  // aria-valuenow outside aria-valuemin/max while the bar itself reads 100%/0%.
  const pct = Math.min(100, Math.max(0, value));
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}
         className={cn('h-2 w-full overflow-hidden rounded-full bg-secondary', className)}>
      <div className="h-full rounded-full bg-primary transition-all duration-500" style={{ width: `${pct}%` }} />
    </div>
  );
};

// ── Where every contact in the list ended up ───────────────────────────────────
// The stat tiles on the dashboard and in History answer "how is it going". This
// answers a different question they could not: given the CSV I uploaded, what
// happened to each person in it — and these numbers add up, which the tiles
// deliberately do not (see CLAUDE.md: never add a message count to a queue
// count). It lives here rather than in a view because two screens render it.
//
// `failed` and `retrying` used to sit side by side with no way to tell whether
// one contained the other (it does not), and there was nowhere at all for the
// contacts nothing would even attempt. Those are broken out by reason now:
// "Meta will not deliver to this number" and "asked us to stop" are different
// facts and different things to do about them.
//
// Every row comes from services/messages.js:funnelForRun, where each contact is
// put in exactly one bucket. Read is shown inside Delivered rather than beside
// it, because a message that was read was also delivered — the only figure on
// this card that is a subset rather than a slice.
const FUNNEL_ROWS = [
  { key: 'delivered',   label: 'Delivered',        tone: 'text-success',
    hint: 'Arrived on the recipient\'s phone. This is what Meta bills for.' },
  { key: 'sent',        label: 'Sent, no answer yet',
    hint: 'Meta accepted it. Delivery is usually confirmed within seconds, but it can be refused later.' },
  // The only row whose meaning depends on whether anything is still walking the
  // queue, so its wording is a function rather than a string. A stopped or
  // superseded run leaves these rows exactly as they are and nothing ever picks
  // them up — telling the operator "the campaign is not finished until these are
  // done" about a campaign that ended is the report lying to them. The skip
  // report already draws this distinction (routes/campaign.js:detailFor); this
  // is the same fact on the other screen.
  // "Waiting to retry", not "Queued for another try": these people are on a
  // ladder with a date on every rung (each row below names it), and "queued"
  // read as stuck.
  { key: 'retrying',    label: 'Waiting to retry', tone: 'text-warning',
    hint: live => (live
      ? 'Failed for a reason that may pass. Each one says which try is next, when, and why — the campaign is not finished until these are done.'
      : 'Failed for a reason that may pass, but this campaign is no longer running, so no further attempt will be made. Put them in a later campaign.') },
  { key: 'pending',     label: 'Not attempted yet',
    hint: 'Still in the queue, in CSV order.' },
  // Closed out by Stop or Reset. Its own row rather than inside "retrying" or
  // "failed": nothing is waiting on them (a stopped campaign never resumes),
  // and Meta did not refuse them — the campaign ended first. Every row of a
  // run lands in exactly one bucket, so leaving this out would make the card
  // miss its own total by exactly the people Stop left un-messaged.
  { key: 'stopped',     label: 'Not sent — campaign stopped', tone: 'text-warning',
    hint: 'The campaign was stopped (or reset) before these people got their first or next try. Nobody will try them now — put them in a later campaign if you still want to reach them. Nothing was billed for them.' },
  // Two populations under one label, and the difference matters: some used
  // every attempt Settings allowed, and some were never retried at all because their Meta code is
  // not on the retry whitelist. Each contact's row says which.
  { key: 'failed',      label: 'Failed, given up on', tone: 'text-destructive',
    hint: 'Either every attempt was used, or the code was one the app never retries. Open the list — each row says which, and how many times it was tried. Nothing was billed.' },
  { key: 'unreachable', label: 'Could not be reached', tone: 'text-destructive',
    hint: 'Meta could not deliver to these numbers. The reasons it names: the number is not on WhatsApp, the new terms of WhatsApp are not accepted on that phone, or the WhatsApp there is too old. Switched off automatically, so later runs skip them.' },
  // No longer only the never-attempted half: a contact messaged in THIS run
  // who answered with 131050 (turned marketing off inside WhatsApp, mid-run)
  // lands here too, and that one WAS attempted — "never attempted" would be
  // wrong for them specifically, not just imprecise.
  { key: 'optedOut',    label: 'Opted out or switched off',
    // Not "sent this message and opted out in response" — that would also be
    // true of someone WhatsApp delivered this run's message to who then opted
    // out, and that contact stays in `delivered` (bucketOf never rewrites a
    // resolved wamid). Three populations land here: disabled before the queue
    // reached them (nothing sent), disabled before a queued retry could go out
    // (an earlier attempt was refused), and refused THIS run with 131050
    // (attempted, and WhatsApp refused it). "Before anything went out" is false
    // for the last two, so the hint says only what all three share.
    hint: 'Tapped “Stop promotions” earlier, turned your marketing off inside WhatsApp, or switched off by you. Either nothing was sent to them, or WhatsApp refused the send — none of them received this run\'s message.' },
];

// How many times this contact was actually put on the wire. `attempts` counts
// RETRIES, so for most rows the answer is one more than the column — but not for
// all of them, and the two exceptions are the ones an operator would misread:
//
//   skipped_reason 'disabled' — switched off BEFORE the queue reached them.
//     Nothing was sent and nothing was billed, so the honest number is zero.
//     This is how a contact lands in `optedOut`, and it is also one of the two
//     populations inside `unreachable` (disabled by an earlier run's hard
//     failure, never attempted here).
//   bucket 'retrying' — the next attempt has not happened yet, so the tries so
//     far are `attempts`, not `attempts + 1`.
//
// routes/campaign.js:/campaign/skips already draws exactly these distinctions.
// This is the same rule on the other screen, and it must not disagree with it.
// A disabled row with attempts > 0 was reached by the ladder BEFORE the
// opt-out landed — the loop parks it as 'disabled' when the retry comes due —
// so its tries are `attempts` exactly, like a retrying row: the next attempt
// never happened. Zero only for the common case, switched off before any send.
//   bucket 'stopped' — closed out by Stop or Reset, so the next try never
//     happened either. The server keeps `attempts` as the tries actually made
//     for these rows (the send in flight at the Stop included), so it is read
//     exactly, like a retrying row: zero means never sent.
// Fenced so test.js can run it: the wording below is where "tried once" went
// missing, and it is plain JS.
// <funnel-tries>
const triesFor = r =>
  (r.skipped_reason === 'disabled' || r.bucket === 'pending') ? (r.attempts || 0)
  : (r.bucket === 'retrying' || r.bucket === 'stopped') ? (r.attempts || 0)
  : (r.attempts || 0) + 1;

// The tries phrase on one contact's row, or null when another part of the row
// already says it. ONE function, so the once case cannot drop its count on one
// branch: a waiting row on a finished run printed "tried 2×" for two tries and
// nothing at all for one, which read as never tried. A live waiting row shows
// "Try N of M" instead; a stopped row has its own sentence.
const triesLabel = (r, live) => {
  const n = triesFor(r);
  const said = n === 1 ? 'tried once' : `tried ${n}×`;
  if (r.bucket === 'failed' || r.bucket === 'unreachable') {
    return n === 0 ? 'never attempted' : n === 1 ? 'tried once · not retried' : said;
  }
  if (r.bucket === 'stopped' || (r.bucket === 'retrying' && live && r.retry)) return null;
  if (r.bucket === 'retrying') return n === 0 ? null : said;
  return n > 1 ? said : null;
};
// </funnel-tries>

// The same words in the downloaded report as on the card. Derived from the rows
// rather than typed twice, so a relabelled bucket cannot mean one thing on
// screen and another in the file someone forwards to a colleague.
const FUNNEL_LABEL = Object.fromEntries(FUNNEL_ROWS.map(r => [r.key, r.label]));

// One contact inside an opened bucket. The sentence explaining what happened is
// composed on the SERVER (services/messages.js:recipientsForRun) rather than
// reassembled from skipped_reason and status here — the log, the API and this
// list telling three versions of one story is exactly what the drill-down exists
// to stop.
// "the campaign was stopped on Tue 22 Sep, 7:36 pm" — or reset. A stopped row
// is read days later, and without the when it does not explain itself.
const stoppedPhrase = stop => (stop?.at
  ? `the campaign was ${stop.note === 'Reset' ? 'reset' : 'stopped'} on ${stampIST(stop.at)}`
  : 'the campaign was stopped');

const FunnelContact = ({ r, live, stop }) => (
  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-xs">
    <span className="font-medium">{r.name || r.phone}</span>
    <span className="font-mono text-muted-foreground">+{r.phone}</span>
    {r.wasRead && <Badge variant="secondary">read</Badge>}
    {r.code ? <Badge variant="outline">code {r.code}</Badge> : null}
    {/* `attempts` counts RETRIES, so the number of tries is one more. Shown on
        every given-up row rather than only when it is above one, because "we
        tried this person six times" and "we tried once and the code was never
        retryable" are the two completely different stories inside one bucket,
        and the operator could not tell them apart. */}
    {/* triesFor, not attempts + 1: a contact switched off before the queue
        reached them was never put on the wire at all, and "tried once" about
        someone nothing was sent to is the report inventing an attempt. That is
        the other population inside `unreachable` — disabled by an earlier run's
        hard failure — sitting beside contacts this run really did try. */}
    {triesLabel(r, live) && <span className="text-muted-foreground">{triesLabel(r, live)}</span>}
    {/* The scheduled time is shown only while something is still walking the
        queue. On a stopped run the column still holds a deadline nothing will
        act on, and printing "next 01:21" beside a campaign that ended an hour
        ago is the one thing this card must not do. */}
    {/* "Try 2 of 4 · next tomorrow, 1:55 pm · Meta's per-person marketing
        limit". The position is the server's (it knows the ladders); the date is
        rendered here, at read time, so "tomorrow" is never stale. */}
    {r.bucket === 'retrying' && r.retry_after
      ? (live
          ? <Badge variant="warning">
              {r.retry ? `Try ${r.retry.n} of ${r.retry.of} · ` : ''}next {whenIST(r.retry_after)}
            </Badge>
          : <Badge variant="outline">never tried again</Badge>)
      : null}
    {r.bucket === 'retrying' && live && r.retry && (
      <span className="text-muted-foreground">
        {r.retry.reason}{r.retry.overall !== r.retry.n ? ` · ${r.retry.overall} tries in all` : ''}
      </span>
    )}
    {r.bucket === 'stopped' && (
      <span className="text-muted-foreground">
        {triesFor(r) > 0
          ? `Tried ${triesFor(r)}×, then ${stoppedPhrase(stop)}`
          : `Never sent — ${stoppedPhrase(stop)}`}
      </span>
    )}
    {r.bucket === 'optedOut' && r.disabledReason
      ? <Badge variant="outline">{REASON_LABEL[r.disabledReason] || r.disabledReason}</Badge> : null}
    {r.explanation && (
      <span className="w-full text-[11px] text-muted-foreground">{r.explanation}</span>
    )}
  </div>
);

// <csv-cell>
// Names and Meta's explanations are not ours: a leading = + - @ (even after whitespace) would run in Excel (C5).
function csvCell(v) {
  const clean = String(v ?? '').replace(/[\u0000-\u001f]/g, ' ');
  const safe = /^\s*[=+\-@]/.test(clean) && !/^[+-]?\d+(\.\d+)?$/.test(clean) ? `'${clean}` : clean;
  return `"${safe.replace(/"/g, '""')}"`;
}
// </csv-cell>

// The numbers on this card are clickable when the caller supplies the contact
// rows — which History does and the live Dashboard does not, because the state
// broadcast fires on every message and must not carry the whole list with it.
//
// The filter is `r.bucket === key`, and `bucket` is stamped by the SAME SQL CASE
// the counts are made of. Re-deriving it here from skipped_reason and status
// would be a second copy of the rule, and a list that quietly stops matching the
// number above it is worse than no list at all.
//
// `live` is whether anything is still walking this run's queue. It changes only
// the retrying row, and it has to be passed in rather than guessed from the
// numbers: a row parked on the ladder looks identical whether a loop is about to
// pick it up or the campaign was stopped an hour ago. Defaults true so the live
// Dashboard — which only ever renders the current run — says nothing new.
//
// `stop` is the run's { at, note } when the operator stopped or reset it, so a
// stopped row can say when.
function Funnel({ funnel, recipients, title, live = true, stop = null }) {
  const [open, setOpen] = useState(null);
  const [q, setQ] = useState('');
  if (!funnel || !funnel.total) return null;
  const f = funnel;
  const pct = n => (f.total ? Math.round((n / f.total) * 100) : 0);
  // The one assertion this card makes out loud. If a future bucket goes
  // unrendered the total stops matching and the operator can see that it does,
  // rather than quietly reading a list that is missing people.
  const shown = FUNNEL_ROWS.reduce((n, r) => n + (f[r.key] || 0), 0);
  const drillable = Array.isArray(recipients) && recipients.length > 0;

  const rowsFor = key => (recipients || []).filter(r => r.bucket === key);
  const openRows = open ? rowsFor(open) : [];
  const term = q.trim().toLowerCase();
  const digits = term.replace(/\D/g, '');
  const filtered = term
    ? openRows.filter(r => (r.name || '').toLowerCase().includes(term) || (digits && r.phone.includes(digits)))
    : openRows;

  // Built in the browser from the rows already on screen — no endpoint, no
  // server-side export, and it can only ever contain what the operator is
  // looking at. Quotes are doubled per RFC 4180 so a name with a comma in it
  // survives the round trip into a spreadsheet.
  //
  // The leading ﻿ is a UTF-8 byte-order mark, and it is the difference
  // between "Priyā" and "PriyÄ" when the file is double-clicked: Excel on
  // Windows decodes a CSV as the system codepage unless a BOM tells it
  // otherwise. This list is names and phone numbers of real customers, so
  // mangling them is not cosmetic.
  //
  // Attempts is `attempts + 1` for the same reason the row on screen says so —
  // the column counts retries, and a contact tried once has had zero.
  const esc = csvCell;
  const row = (r, bucket) => [
    r.name, '+' + r.phone, FUNNEL_LABEL[bucket] || bucket,
    r.wasRead ? 'yes' : '', r.code ?? '', triesFor(r), r.explanation ?? '',
  ].map(esc).join(',');
  const HEAD = 'Name,Phone,Outcome,Read,Meta code,Times tried,What happened\n';

  const csvFor = key => '﻿' + HEAD + rowsFor(key).map(r => row(r, key)).join('\n') + '\n';

  // The whole campaign in one file: the counts an operator quotes to someone
  // else, then every contact behind them. Two shapes in one CSV on purpose —
  // a spreadsheet reads ragged rows without complaint, and the alternative is
  // handing over two files that can be separated from each other.
  //
  // The summary is `f`, the same funnel object the card above renders, so the
  // downloaded file and the screen cannot disagree. The contact rows are
  // `recipients`, already stamped server-side with the bucket the counts were
  // made of — nothing here re-derives an outcome.
  //
  // Times tried is `attempts + 1`: the column counts RETRIES, so a contact
  // tried once has had zero of them.
  const fullReport = () => {
    const lines = [
      'Campaign report', '',
      'Metric,Contacts',
      `${esc('Total in your CSV')},${f.total}`,
      ...FUNNEL_ROWS.map(r => `${esc(r.label)},${f[r.key] || 0}`),
      `${esc('  of which read (already counted in Delivered)')},${f.read || 0}`,
      '', 'Every contact', HEAD.trim(),
    ];
    for (const r of (recipients || [])) lines.push(row(r, r.bucket));
    return '﻿' + lines.join('\n') + '\n';
  };

  // A Blob, not a data: URI. The whole CSV used to be percent-encoded into the
  // href of an anchor that was rendered whether or not anyone clicked it — so a
  // group of twenty thousand contacts built a multi-megabyte string on every
  // render, and browsers cap data: URLs well below where that lands. Built on
  // click, handed over, and revoked, so nothing is held.
  const downloadCsv = (name, text) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Deferred: revoking synchronously can beat the download starting in Safari.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle>{title || 'Every contact in this campaign'} — {num(f.total)} from your CSV</CardTitle>
          {/* Only where the contact rows are actually loaded, which is History.
              The live Dashboard renders this same card from the state broadcast,
              and that broadcast deliberately does not carry the list. */}
          {drillable && (
            <Button size="sm" variant="outline"
              onClick={() => downloadCsv('campaign-report.csv', fullReport())}>
              Download full report
            </Button>
          )}
        </div>
        <CardDescription>
          Each person appears once, and the rows add up to {num(f.total)}.
          Read is counted inside Delivered, not beside it.
          {drillable && ' Click any row to see exactly who is in it, or download the whole campaign as a spreadsheet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-1">
        {FUNNEL_ROWS.map(r => {
          const n = f[r.key] || 0;
          const isOpen = open === r.key;
          const canOpen = drillable && n > 0;
          const body = (
            <>
              <span className={cn('w-16 shrink-0 text-right text-lg font-bold tabular-nums', n && r.tone)}>{num(n)}</span>
              <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{pct(n)}%</span>
              <span className="min-w-0 flex-1">
                <span className="text-sm font-medium">{r.label}</span>
                {r.key === 'delivered' && f.read > 0 && (
                  <span className="ml-2 text-xs text-muted-foreground">of which {num(f.read)} read</span>
                )}
                {/* A hint is a string, except the retrying row's, which is a
                    function of whether the campaign is still running. */}
                <span className="block text-[11px] leading-snug text-muted-foreground">
                  {typeof r.hint === 'function' ? r.hint(live) : r.hint}
                </span>
              </span>
              {canOpen && <span className="shrink-0 text-xs text-muted-foreground">{isOpen ? '▾' : '▸'}</span>}
            </>
          );
          return (
            <div key={r.key} className={cn('rounded-md', isOpen && 'border border-border', !n && 'opacity-45')}>
              {canOpen ? (
                <button type="button" aria-expanded={isOpen}
                  onClick={() => { setOpen(isOpen ? null : r.key); setQ(''); }}
                  className="flex w-full items-baseline gap-3 rounded-md px-2 py-1.5 text-left hover:bg-accent">
                  {body}
                </button>
              ) : (
                <div className="flex items-baseline gap-3 px-2 py-1.5">{body}</div>
              )}
              {isOpen && (
                <div className="border-t border-border">
                  <div className="flex flex-wrap items-center gap-2 p-2">
                    <Input className="h-8 min-w-[10rem] flex-1 text-xs" value={q}
                           placeholder="Search a name or number in this group"
                           onChange={e => setQ(e.target.value)} />
                    <span className="text-[11px] text-muted-foreground">
                      {num(filtered.length)} of {num(openRows.length)}
                    </span>
                    <button type="button" onClick={() => downloadCsv(`${r.key}-contacts.csv`, csvFor(r.key))}
                       className="text-[11px] font-medium text-primary underline underline-offset-2">
                      Download CSV
                    </button>
                  </div>
                  {/* Capped height, not capped rows: an operator looking for one
                      person in eight hundred needs all eight hundred reachable,
                      and the search above is how they get there. */}
                  <div className="max-h-72 divide-y divide-border overflow-y-auto">
                    {filtered.length === 0
                      ? <p className="px-3 py-4 text-center text-xs text-muted-foreground">Nothing matches that.</p>
                      : filtered.map(c => <FunnelContact key={c.phone} r={c} live={live} stop={stop} />)}
                  </div>
                  {/* The count above the list and the length of the list are the
                      same query. If they ever differ, say so rather than let the
                      operator find out by counting. */}
                  {openRows.length !== n && (
                    <Alert variant="warning" title="This list does not match its count">
                      {num(n)} counted, {num(openRows.length)} listed — please report it.
                    </Alert>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {shown !== f.total && (
          <Alert variant="warning" title="These rows do not add up">
            {num(shown)} shown against {num(f.total)} in the run. Something reached a bucket this
            screen does not render — please report it.
          </Alert>
        )}
        <p className="pt-1 text-[11px] text-muted-foreground">
          Read only counts recipients who have read receipts switched on, so it undercounts.
          Delivered is the number to judge a campaign by. A recipient whose phone is offline stays
          in “Sent, no answer yet” and moves to Delivered when they come back online — Meta holds
          it for up to 30 days.
        </p>
      </CardContent>
    </Card>
  );
}

// ── Formatting ─────────────────────────────────────────────────────────────────
const num = n => (n || 0).toLocaleString();

// Mirrors formatMoney in src/lib/pricing.js. The server sends raw numbers and
// the currency symbol; both sides must round the same way or the estimate on
// screen will not match the one in the logs.
const money = (amount, currency = '₹') =>
  currency + (Number(amount) || 0).toLocaleString(currency === '₹' ? 'en-IN' : 'en-US',
    { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const timeAgo = ts => {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60)     return 'just now';
  if (s < 3600)   return `${Math.floor(s / 60)}m ago`;
  if (s < 86400)  return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
