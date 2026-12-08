// The three-step send flow, ported from the previous single-file dashboard.
// Behaviour is unchanged; only the styling and the file it lives in are new.

// Offered as a download from the upload step. Every row carries a country code,
// because that is the one thing that makes the parser unambiguous — see
// CSV-FORMAT.md. Kept here rather than as a served file so the example the user
// downloads is always the example the surrounding copy describes.
const CSV_TEMPLATE = [
  'Name,Mobile Phone',
  'Asha,+91 90000 00001',
  'Rahul,+919000000002',
  'Marco,+39 333 000 0004',
  'Sarah,+1 415 555 0123',
].join('\n') + '\n';

// Mirrors templateVars() in src/services/templates.js. Duplicated rather than
// shared because these .jsx files are transpiled in the browser with no bundler
// and no way to require from src/. If the regex changes there, change it here.
const templateVarsIn = text => [...new Set(
  [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1]))
)].sort((a, b) => a - b);

// What a contact would actually receive: {{1}} filled with a real-looking name.
// `values` resolves {{1}}, {{2}}… positionally. `header` is a media_assets row
// ({ id, kind, filename }) or null.
const Preview = ({ body, footer, optOut, sample, values, header, buttons = [] }) => body ? (
  <div className="rounded-lg bg-[#e4ded6] p-3 dark:bg-[#0b141a]">
    <div className="max-w-[94%] rounded-r-lg rounded-bl-lg bg-white p-2.5 shadow-sm dark:bg-[#202c33]">
      {header?.kind === 'image' && (
        <img src={`/api/media/asset/${header.id}`} alt=""
             className="mb-1.5 max-h-44 w-full rounded object-cover" />
      )}
      {header && header.kind !== 'image' && (
        <div className="mb-1.5 flex items-center gap-2 rounded bg-[#f0f2f5] p-2 text-[12.5px] dark:bg-[#111b21]">
          <span>{header.kind === 'video' ? '▶' : '📄'}</span>
          <span className="truncate">{header.filename}</span>
        </div>
      )}
      <div dir="auto" className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-[#111b21] dark:text-[#e9edef]">
        {body.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => values?.[n - 1] ?? (sample || 'Rahul'))}
      </div>
      {footer && <div className="mt-1 text-[11.5px] text-[#8696a0]">{footer}</div>}
      <div className="mt-0.5 text-right text-[10.5px] text-[#8696a0]">12:00</div>
      {optOut && <div className="mt-1.5 border-t border-[#e9edef] pt-1.5 text-center text-[13.5px] font-medium text-[#00a5f4] dark:border-[#2a3942]">Stop promotions</div>}
      {buttons.filter(b => b.text).map((b, i) => (
        <div key={i} className="mt-1 border-t border-[#e9edef] pt-1 text-center text-[13.5px] font-medium text-[#00a5f4] dark:border-[#2a3942]">{b.text}</div>
      ))}
    </div>
  </div>
) : null;

// The full parsed list, so a CSV can be checked before hundreds of messages go out.
function ContactListDialog({ open, onClose }) {
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState('');

  useEffect(() => {
    if (!open) return;
    setQ(''); setRows(null);
    api.get('/api/contacts').then(r => setRows(r.contacts || [])).catch(() => setRows([]));
  }, [open]);

  // Name match is plain substring; number match strips formatting off the query
  // first. A query with no digits must not fall through to matching every number.
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t || !rows) return rows;
    const digits = t.replace(/\D/g, '');
    return rows.filter(c => c.name.toLowerCase().includes(t) || (digits && c.dialStr.includes(digits)));
  }, [rows, q]);

  return (
    <Dialog open={open} onClose={onClose} title="Contacts from your CSV"
      description="Struck-through numbers have opted out and are skipped at send time."
      footer={<span className="mr-auto text-xs text-muted-foreground">{rows ? `${num(shown.length)} of ${num(rows.length)} shown` : ''}</span>}>
      <Input value={q} placeholder="Search a name or number" onChange={e => setQ(e.target.value)} className="mb-3" />
      {rows === null && <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>}
      {shown?.length === 0 && <Empty icon="⌕" title={rows.length ? 'No contact matches that' : 'No contacts loaded'} />}
      <div className="divide-y divide-border">
        {(shown || []).map(c => (
          <div key={c.dialStr} className={cn('flex items-center justify-between gap-3 py-2 text-sm', c.disabled && 'opacity-50')}>
            <span className={cn('font-medium', c.disabled && 'line-through')}>{c.name}</span>
            <span className="flex items-center gap-2">
              <span className={cn('font-mono text-xs text-muted-foreground', c.disabled && 'line-through')}>+{c.dialStr}</span>
              {c.disabled ? <Badge variant="outline">{REASON_LABEL[c.disabledReason] || 'disabled'}</Badge>
                : c.sent ? <Badge variant="secondary">sent</Badge> : null}
            </span>
          </div>
        ))}
      </div>
    </Dialog>
  );
}

const KIND_FOR_FORMAT = { IMAGE: 'image', VIDEO: 'video', DOCUMENT: 'document' };

// Module scope for the same reason Step is — see the note below.
// `locked` is a campaign in progress: the file it is sending is shown, and
// nothing here can change it — the server refuses the change anyway
// (routes/settings.js), and a picker that looked live would invite a click
// that can only fail.
function MediaPicker({ format, assetId, onPick, disabled, disabledReason, locked }) {
  const [library, setLibrary] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  const [over, setOver] = useState(false);

  const kind = KIND_FOR_FORMAT[format];
  const load = () => api.get('/api/media').then(r => setLibrary(r.assets || [])).catch(() => setLibrary([]));
  useEffect(() => { if (kind) load(); }, [kind]);

  // Raw fetch, not api.post: this is multipart, and letting the browser set the
  // Content-Type is the only way the boundary is correct.
  const send = async file => {
    if (!file) return;
    setBusy(true); setErr(null);
    const fd = new FormData();
    fd.append('file', file);
    try {
      const r = await fetch('/api/media/upload', { method: 'POST', body: fd, credentials: 'same-origin' });
      const j = await r.json();
      if (!j.ok) { setErr(j.error); return; }
      await load();
      onPick(j.asset.id);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  if (!kind) return null;
  if (disabled) return <Alert variant="warning" title="Media headers unavailable">{disabledReason}</Alert>;

  const shown  = library.filter(a => a.kind === kind);
  const picked = library.find(a => a.id === assetId);

  if (locked) {
    return (
      <div className="space-y-2">
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
          {picked ? <>▤ <span className="font-medium">{picked.filename}</span></> : 'No file attached'}
        </p>
        <p className="text-[11px] text-muted-foreground">
          Locked while this campaign is running, waiting or paused, so everyone on the list gets the
          same file. Stop the campaign to change it.
        </p>
        {picked && kind === 'image' && (
          <img src={`/api/media/asset/${picked.id}`} alt={picked.filename}
               className="max-h-40 rounded-lg border border-border object-contain" />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div
        className={cn('rounded-lg border-2 border-dashed p-4 text-center text-sm',
          over ? 'border-primary bg-primary/5' : 'border-border text-muted-foreground')}
        onDragOver={e => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={e => { e.preventDefault(); setOver(false); send(e.dataTransfer.files[0]); }}>
        {busy ? 'Uploading…' : <>
          Drop a {kind} here, or{' '}
          <label className="cursor-pointer rounded text-primary underline focus-within:ring-2 focus-within:ring-ring">
            choose a file
            {/* sr-only, not hidden: a file input people tab to needs to stay in
                the accessibility tree and paint a visible focus ring on the
                label wrapping it, which display:none removes it from. */}
            <input type="file" className="sr-only"
                   onChange={e => { send(e.target.files[0]); e.target.value = ''; }} />
          </label>
        </>}
      </div>
      {err && <Alert variant="destructive" title="That file was not accepted">{err}</Alert>}
      {shown.length > 0 && (
        <Select value={assetId || ''} onChange={e => onPick(e.target.value ? Number(e.target.value) : null)}>
          <option value="">No file chosen</option>
          {shown.map(a => (
            <option key={a.id} value={a.id}>
              {a.filename} · {(a.file_size / 1048576).toFixed(1)} MB
            </option>
          ))}
        </Select>
      )}
      {picked && kind === 'image' && (
        <img src={`/api/media/asset/${picked.id}`} alt={picked.filename}
             className="max-h-40 rounded-lg border border-border object-contain" />
      )}
    </div>
  );
}

// One row per button. Kept flat rather than a nested editor component: three
// fields and a delete is not enough surface to justify the indirection.
function ButtonEditor({ buttons, onChange }) {
  const set = (i, patch) => onChange(buttons.map((b, j) => j === i ? { ...b, ...patch } : b));
  return (
    <div className="space-y-2">
      {buttons.map((b, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <Select className="w-36 shrink-0" value={b.type}
            onChange={e => set(i, { type: e.target.value, url: '', phone_number: '' })}>
            <option value="QUICK_REPLY">Quick reply</option>
            <option value="URL">Website link</option>
            <option value="PHONE_NUMBER">Call us</option>
          </Select>
          <Input className="w-40" maxLength={25} placeholder="Button label"
                 value={b.text || ''} onChange={e => set(i, { text: e.target.value })} />
          {b.type === 'URL' && (
            <Input className="min-w-[12rem] flex-1" placeholder="https://example.com/sale"
                   value={b.url || ''} onChange={e => set(i, { url: e.target.value })} />
          )}
          {b.type === 'PHONE_NUMBER' && (
            <Input className="min-w-[12rem] flex-1 font-mono" placeholder={`${PHONE_HINT.replace('…', '')} 90000 00000`}
                   value={b.phone_number || ''} onChange={e => set(i, { phone_number: e.target.value })} />
          )}
          <Button variant="ghost" size="sm" onClick={() => onChange(buttons.filter((_, j) => j !== i))}>Remove</Button>
        </div>
      ))}
      {/* 9, not 10: the opt-out quick reply occupies one of Meta's ten slots. */}
      {buttons.length < 9 && (
        <Button variant="outline" size="sm"
          onClick={() => onChange([...buttons, { type: 'QUICK_REPLY', text: '' }])}>+ Add a button</Button>
      )}
    </div>
  );
}

// Module scope, NOT inside Campaign(). A component declared inside another
// component gets a fresh function identity on every render, so React sees a
// different component type, throws the old subtree away and mounts a new one —
// which destroys the focused <input> after every single keystroke.
// ── Who did not get the message, and what you can do about it ─────────────────
// Grouped by disposition rather than by error code: "try these again" and "give
// up on these" are different actions, and an operator reading a list of numeric
// codes has to make that call themselves every time.
const SKIP_GROUPS = [
  // The only group whose meaning depends on whether the campaign is still going:
  // the same rows are "queued for another go" during a run and "left un-messaged"
  // after a Stop. Same data, opposite thing for the operator to do about it.
  // A run nothing walks any more still shows its old waiting rows this way —
  // a list a later upload superseded. Stop no longer leaves any: it closes
  // them out into 'stopped' below.
  { key: 'waiting',   title: 'Waiting to retry',
    blurb: 'Still in this campaign. A failure that was about the moment put them back in the queue — each row says which try is next, when, and why, and the run does not finish until they are done.',
    stoppedTitle: 'Left un-messaged — no campaign is running this list',
    stoppedBlurb: 'These were waiting for another attempt, but nothing is walking this list any more, so it will not come. Put them in a later CSV if you still want to reach them.' },
  // Closed out by Stop or Reset. Stop is final, so there is no "resume" to
  // offer — the honest sentence is who they are and what to do instead.
  { key: 'stopped',   title: 'Not sent — campaign stopped',
    blurb: 'The campaign was stopped (or reset) before these people got their first or next try. Nobody will try them now; a stopped campaign does not continue. Put them in a later CSV if you still want to reach them. Nothing was billed for them.' },
  { key: 'retry',     title: 'Worth trying again another day',
    // Deliberately does NOT suggest re-sending this as UTILITY. That category is
    // for transactional messages the customer is expecting; promotional copy
    // under it is category misuse and costs the quality rating.
    blurb: 'These used up every attempt and still failed for a reason nothing on your side controls — usually the per-person marketing cap, which resets on a scale of days. Put them in a later campaign; there is nothing to fix here.' },
  { key: 'usPause',   title: 'US numbers — Meta does not deliver marketing templates to them',
    blurb: 'Meta has paused marketing templates to US phone numbers (+1 with a US area code) since 1 April 2025. These were tried once and not retried, because no retry lifts the pause. They stay switched on: a genuine utility message (an order update, an invoice), or your reply within 24 hours of their message, still reaches them. Promotions sent as utility are re-categorised by Meta.' },
  { key: 'fix',       title: 'Fix something first',
    blurb: 'These failed because of a setting on your side. Retrying unchanged repeats the failure; correcting the cause makes the whole list sendable.' },
  // Two populations, not one: most of these are a property of the NUMBER
  // (131026 — not on WhatsApp, or blocked on quality grounds), but 131050 is
  // the PERSON turning your marketing off inside WhatsApp — permanent in the
  // same sense (no retry changes the answer) but nothing wrong with the
  // number. The per-row sentence (explainError, server-composed) says which
  // one this contact actually is; the group copy only has to be true for both.
  { key: 'permanent', title: 'Switched off — the number cannot receive WhatsApp messages, or the person turned off your marketing',
    blurb: 'Either a property of the number, or something the person did inside WhatsApp — the sentence on each row below says which. Either way they have been disabled so later runs skip them automatically.' },
  { key: 'disabled',  title: 'Switched off before the run',
    blurb: 'Nobody attempted these — they were already disabled when the queue was built.' },
  { key: 'unclassified', title: 'Not yet classified',
    blurb: 'Meta returned a code this app has no entry for, so it is shown raw rather than sorted for you — guessing "retry" costs you re-sends, and guessing "give up" quietly drops a customer. Look the code up in Meta\'s error reference, then add it to META_ERRORS in src/lib/errors.js.' },
];

function SkipReport({ phase, retrying = 0 }) {
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(null);

  // Reloads when the run finishes or is stopped, which is when the report is
  // worth reading. Polling it mid-run would be a lot of noise for a list that
  // is still growing. `retrying` is a dependency too: a contact going onto or
  // coming off the retry ladder changes this list without changing the phase.
  // The first load is the operator opening the screen; a reload a phase change pushed is not them using it.
  const opened = useRef(false);
  useEffect(() => {
    (opened.current ? api.poll : api.get)('/api/campaign/skips').then(setData).catch(() => setData(null));
    opened.current = true;
  }, [phase, retrying]);

  if (!data || !data.total) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Not messaged yet — {num(data.total)} of {num(data.progress?.total || 0)}</CardTitle>
        <CardDescription>
          Nothing here has been billed. Every contact says how many times it was
          attempted, what Meta answered, and what that means.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 p-5 pt-0">
        {SKIP_GROUPS.filter(g => (data.groups[g.key] || []).length).map(g => {
          const rows  = data.groups[g.key];
          const title = !data.active && g.stoppedTitle ? g.stoppedTitle : g.title;
          const blurb = !data.active && g.stoppedBlurb ? g.stoppedBlurb : g.blurb;
          return (
            <div key={g.key} className="rounded-md border border-border">
              <button className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left"
                      aria-expanded={open === g.key}
                      onClick={() => setOpen(open === g.key ? null : g.key)}>
                <span className="text-sm font-medium">{title}</span>
                <span className="flex items-center gap-2">
                  <Badge variant="secondary">{num(rows.length)}</Badge>
                  <span className="text-xs text-muted-foreground">{open === g.key ? '▾' : '▸'}</span>
                </span>
              </button>
              {open === g.key && (
                <div className="border-t border-border">
                  <p className="px-3 py-2 text-xs text-muted-foreground">{blurb}</p>
                  <div className="max-h-56 divide-y divide-border overflow-y-auto">
                    {rows.map(r => (
                      <div key={r.phone} className="px-3 py-1.5 text-xs">
                        <p className="flex items-center gap-2 font-medium">
                          <span>{r.name}</span>
                          <span className="font-mono text-muted-foreground">+{r.phone}</span>
                          {r.code ? <Badge variant="outline">code {r.code}</Badge> : null}
                          {/* Only while a campaign is actually walking the queue.
                              After a Stop there is no next attempt to name. */}
                          {r.retryAt && data.active ? <Badge variant="secondary">next {whenIST(r.retryAt)}</Badge> : null}
                        </p>
                        {/* The server composes this sentence so the log, the API
                            and this list cannot tell three versions of it. */}
                        <p className="text-muted-foreground">{r.detail}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

// ── The controls, where you can always reach them ──────────────────────────────
// Pause, Resume and Stop used to live only in step 3, at the bottom of a column
// that grows a template composer, a preview and a skip report above it. On a
// running campaign that is a scroll away from the one control an operator wants
// in a hurry — and "I could not find Stop" is measured in messages sent.
//
// Sticky rather than fixed: it scrolls with the page until it reaches the top
// and then stays, so it costs nothing on an idle screen and is never covering
// content. It renders only while a campaign is actually under way, for the same
// reason — nothing to stop, nothing to show.
//
// Module scope, like Step below: a component declared inside another component
// is a new type on every render, and React remounts new types.
//
// While the loop waits on the ladder, "756 of 756" is not the headline. It was,
// over "In progress", for three days — every contact had been tried once, the
// bar was full, and nothing said what the campaign was still doing or until
// when, so it read as hung. The bar stays (it measures first attempts, and it
// only ever goes up); the words around it say the first pass is done, who is
// still waiting, the next try and the finish, each with its date.
function CampaignBar({ ss, phase, onPause, onResume, onStop }) {
  const { total = 0, currentIdx = 0, retrying = 0, nextRetry, finish, dailyCount = 0, dailyCap,
          capCount, capWindow } = ss;
  const done = Math.min(currentIdx, total);
  const pct  = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const paused = phase === 'paused';

  // A night pause is the loop's own and ends by itself at 05:00 — named, with
  // the time, because "Paused" at 23:00 reads as broken.
  const night = paused && ss.nightPauseUntil;
  const [tone, label] = night ? ['warning', 'Night pause'] : {
    running: ['success', 'Sending'],
    waiting: ['warning', 'In progress — retrying'],
    paused:  ['warning', 'Paused'],
  }[phase] || ['outline', phase];

  return (
    <div className="sticky top-0 z-20 -mx-4 mb-4 border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:-mx-6 md:px-6">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2">
        <Badge variant={tone}>{label}</Badge>
        {/* The template this run is actually sending — the one control an
            operator wants confirmed in a hurry is Stop, and the second is
            "stop WHICH one" on a screen that can compose a different template
            while this one sends. */}
        {ss.config?.templateName && (
          <span className="truncate text-sm text-muted-foreground">“{ss.config.templateName}”</span>
        )}
        {night ? (
          <span className="text-sm">
            <span className="font-medium">Night pause</span>
            <span className="text-muted-foreground"> — sending resumes {whenIST(ss.nightPauseUntil)}</span>
            {retrying > 0 && nextRetry && <span className="text-muted-foreground"> · {num(retrying)} waiting to retry, next {whenIST(nextRetry.at)}</span>}
          </span>
        ) : phase === 'waiting' ? (
          <span className="text-sm">
            <span className="font-medium">First pass done</span>
            <span className="text-muted-foreground"> — everyone on the list has been tried once. </span>
            <span className="font-medium tabular-nums">{num(retrying)} waiting to retry</span>
            {nextRetry && <span className="text-muted-foreground"> · next {whenIST(nextRetry.at)}</span>}
            {finish && <span className="text-muted-foreground"> · done by about {whenIST(finish.at)}</span>}
          </span>
        ) : (
          <span className="text-sm font-medium tabular-nums">{num(done)} of {num(total)}</span>
        )}
        <span className="text-xs text-muted-foreground">
          {num(dailyCount)} sent today
          {/* dailyCap is null when there is no ceiling at all — a finished
              warm-up and no cap of your own. num(null) renders "0", which reads
              as a limit that blocks every send. The count the cap is actually
              compared against (contract C1) is capCount, not dailyCount: while
              a warm-up rung governs, that count is a rolling 24h window and can
              differ from today's IST-day total, so the caption says which. */}
          {dailyCap == null ? ' · no daily cap'
            : ` · ${num(capCount ?? dailyCount)} / ${num(dailyCap)} ${capWindow === '24h' ? 'in the last 24 hours' : 'today'}`}
          {phase !== 'waiting' && retrying > 0 && ` · ${num(retrying)} waiting to retry${nextRetry ? `, next ${whenIST(nextRetry.at)}` : ''}`}
        </span>
        <div className="ml-auto flex gap-2">
          {/* A night pause ends by itself at 05:00 and the server refuses Resume
              on it; Pause is what the operator can still do — it holds the run
              past 05:00 until they resume it. */}
          {paused && !night && <Button size="sm" onClick={onResume}>Resume</Button>}
          {/* Any pause that is not the operator's own (a halt, the breaker, a cap) also offers Pause: it is the one way to unlock the variables. */}
          {(!paused || night || ss.pauseReason !== OPERATOR_PAUSE)
            && <Button size="sm" variant="outline" onClick={onPause}>Pause</Button>}
          <Button size="sm" variant="destructive" onClick={onStop}>Stop</Button>
        </div>
        <div className="w-full"><Progress value={pct} /></div>
      </div>
    </div>
  );
}

const Step = ({ n, title, state, right, children }) => (
  <Card>
    <CardHeader row className="gap-3">
      <span className={cn('grid h-6 w-6 shrink-0 place-items-center rounded-full text-xs font-bold',
        state === 'done' ? 'bg-success text-success-foreground'
        : state === 'now' ? 'bg-primary text-primary-foreground'
        : 'bg-secondary text-muted-foreground')}>
        {state === 'done' ? '✓' : n}
      </span>
      <CardTitle className="flex-1">{title}</CardTitle>
      {right}
    </CardHeader>
    <CardContent className="space-y-3">{children}</CardContent>
  </Card>
);

// Every change Meta made to a template, newest first; the picked template's changes open by default.
function TemplateHistory({ picked, pickedLang }) {
  const { tmplEvents, dismissTmplEvents, ss } = useApp();
  const events = tmplEvents.events || [];
  const mine = events.filter(e => e.name === picked && (!pickedLang || !e.language || e.language.toLowerCase() === pickedLang.toLowerCase()));
  if (!events.length) return null;
  const shown = mine.length ? mine : events;
  return (
    <details className="rounded-lg border border-border p-3 text-xs" open={mine.some(e => !e.seen)}>
      <summary className="cursor-pointer font-medium">
        Changes Meta made {mine.length ? 'to this template' : 'to your templates'} ({shown.length})
      </summary>
      <ul className="mt-2 space-y-1.5">
        {shown.slice(0, 30).map(e => {
          const line = templateEventLine(e, ss.pricing?.rates, ss.pricing?.currency);
          return (
            <li key={e.id} className={cn('rounded-md px-2 py-1', !e.seen && 'bg-warning/10')}>
              {line.text}{e.source === 'poll' ? ' (found when the template list was checked)' : ''}
            </li>
          );
        })}
      </ul>
      {shown.some(e => e.kind === 'category' || e.kind === 'category_soon') && tmplEvents.appealSteps && (
        <p className="mt-2 text-muted-foreground">{tmplEvents.appealSteps}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {tmplEvents.manageUrl && (
          <a className="font-medium text-primary underline" href={tmplEvents.manageUrl} target="_blank" rel="noopener noreferrer">Open WhatsApp Manager ↗</a>
        )}
        {shown.some(e => !e.seen) && (
          <Button size="sm" variant="ghost" onClick={() => dismissTmplEvents(shown.filter(e => !e.seen).map(e => e.id))}>Mark as read</Button>
        )}
      </div>
    </details>
  );
}

function Campaign() {
  const {
    ss, contacts, setContacts, templates, picked, setPicked, pickedLang, setPickedLang,
    tmplLockMsg, params, setParams, paramsError,
    tmplErr, active, vars, extras, flushParams, loadTemplates, uploadCSV, logs, setLogs,
    failLog, setFailLog,
  } = useApp();

  const [showAll,  setShowAll]  = useState(false);
  const [dragging, setDragging] = useState(false);
  // The directory — every contact any upload has ever introduced. Its count is
  // what makes "reuse the list already here" offerable without a CSV in hand.
  const [dir,      setDir]      = useState(null);
  const [staging,  setStaging]  = useState(false);
  const [writing,  setWriting]  = useState(false);
  // The C4 lock sentence from a submit that succeeded on Meta but was not
  // adopted — a campaign elsewhere is sending a different template. Distinct
  // from compose.errors: that list is Meta saying no to the submission
  // itself, and this is Meta saying yes while the picker says not yet.
  const [templateNotice, setTemplateNotice] = useState(null);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(null);   // template name pending confirmation
  const [test, setTest] = useState({ to: '', sending: false, results: null });
  const [compose, setCompose] = useState({
    displayName: '', bodyText: '', footerText: '', sampleValues: ['Rahul'],
    headerFormat: '', headerText: '', headerSample: '', headerAssetId: null, buttons: [],
    addOptOut: true, category: 'MARKETING', language: 'en', submitting: false, errors: [],
  });
  const [settings, setSettings] = useState({ delaySec: 2, dailyCap: 0 });

  // `??`, not `||`: a dailyCap of 0 is a real setting — "no cap of mine" — and
  // `||` would swap it back for the default here and then POST that default on
  // Start, silently re-capping an account the operator had just uncapped.
  useEffect(() => {
    const c = ss.config || {};
    setSettings(p => ({ delaySec: c.delaySec || p.delaySec, dailyCap: c.dailyCap ?? p.dailyCap }));
  }, [ss.config?.delaySec, ss.config?.dailyCap]);

  // Re-fetched when the staged count moves, because an upload grows the
  // directory and the button should say the new number.
  useEffect(() => {
    api.get('/api/contacts/directory?size=1')
      .then(r => setDir(r.counts || null)).catch(() => {});
  }, [contacts.count]);

  const useExistingList = async () => {
    setStaging(true);
    const r = await api.post('/api/stage-contacts')
      .catch(() => ({ ok: false, error: 'Network error — is the server running?' }));
    setStaging(false);
    if (!r.ok) return alert('Could not stage the list: ' + r.error);
    setContacts({ count: r.count, sample: r.sample, file: 'contact list on this server', usNumbers: r.usNumbers || 0 });
    setFailLog([]);
  };

  // The preview needs an asset's kind and filename, which only the library
  // knows — S.config carries the id alone.
  const [assetIndex, setAssetIndex] = useState({});
  useEffect(() => {
    api.get('/api/media')
      .then(r => setAssetIndex(Object.fromEntries((r.assets || []).map(a => [a.id, a]))))
      .catch(() => {});
  }, [compose.headerAssetId, ss.config?.headerAssetId]);
  const composeHeader = compose.headerAssetId ? assetIndex[compose.headerAssetId] || null : null;
  const activeHeader  = ss.config?.headerAssetId ? assetIndex[ss.config.headerAssetId] || null : null;

  const { phase, configured, pricing = {} } = ss;
  const cur = pricing.currency || '₹';
  const sampleName = contacts.sample?.[0]?.name || compose.sampleValues[0] || 'Rahul';
  const composeVars = templateVarsIn(compose.bodyText);
  const approved  = active?.status === 'APPROVED';
  // 'waiting' is the loop asleep between retry attempts. It is running as far as
  // every control here is concerned — Pause and Stop apply, Send does not — but
  // it gets its own wording, because "Sending" over a four-hour sleep reads as a
  // hang rather than as the ladder doing its job.
  const isWaiting = phase === 'waiting';
  const isRunning = phase === 'running' || isWaiting;
  const isPaused  = phase === 'paused';
  const isActive  = isRunning || isPaused;
  const slotsOpen = paramsEditable(ss);

  // Unfilled fixed slots stay visible as {{n}} in the preview rather than
  // borrowing the sample name — otherwise a blank price reads as a real one.
  const previewValues = vars.map((n, i) => params[i]?.source === 'fixed' ? (params[i].value || `{{${n}}}`) : sampleName);
  const unfilled = vars.filter((n, i) => params[i]?.source === 'fixed' && !params[i].value.trim()).map(n => `{{${n}}}`)
    .concat(extras.filter((x, k) => { const p = params[vars.length + k]; return !p || (p.source === 'fixed' && !p.value.trim()); }).map(x => x.label));
  // A media template with no file chosen would send a header component with no
  // media id, which Meta rejects per contact. Block the start instead.
  const needsAttachment = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(ss.config?.headerFormat)
                          && !ss.config?.headerAssetId;
  const ready = configured && contacts.count > 0 && approved && phase === 'idle'
                && !unfilled.length && !needsAttachment && !ss.config?.templateUnsupported;

  const blockedBy =
    // Heads the chain: a template this app cannot fill is not sendable no
    // matter what else is true, and it is a fact about the template Meta just
    // approved, not about anything the operator did on this screen.
    ss.config?.templateUnsupported ? ss.config.templateUnsupported :
    !configured        ? 'Credentials missing on the server — check .env, or open Settings' :
    !contacts.count    ? 'Upload a CSV to get started' :
    !active            ? 'Pick or write a message template' :
    active.status === 'PENDING' ? 'Meta is still reviewing this template — checking every 15s' :
    !approved          ? `That template is ${active.status} — pick an approved one or write a new one` :
    unfilled.length    ? `Fill in ${unfilled.join(', ')} above` :
    needsAttachment    ? 'This template has a media header — choose the file to send' :
    // The same rule the server enforces in campaignBlocker(), said earlier. The
    // server is the one that counts: a second tab could otherwise start a
    // parallel walk over one queue and message people twice.
    // Never rendered while a campaign is active (the line below is gated on
    // !isActive) — the visible blocked state is the Step 1 alert, which says
    // who the campaign is waiting on and until when.
    isActive           ? 'A campaign is already running — stop it, or let it finish, first' : null;

  // The server's campaignBlocker() sentence, said where the operator meets the
  // block: what the campaign is waiting on, until about when, and what Stop
  // costs. Dates rendered here, at read time, in IST.
  const waitingLabel = ss.lastRun?.label || ss.config?.templateName || 'This campaign';
  const waitingCount = ss.retrying || 0;
  const waitingSentence = isWaiting && waitingCount > 0
    ? `${waitingLabel} is waiting to retry ${num(waitingCount)} ${waitingCount === 1 ? 'person' : 'people'}`
      + (ss.finish ? ` until about ${whenIST(ss.finish.at)}` : ss.nextRetry ? ` — next try ${whenIST(ss.nextRetry.at)}` : '')
      + `. Stop it to start a new campaign — ${waitingCount === 1 ? 'that person' : `those ${num(waitingCount)}`} will not be messaged.`
    : null;

  // ── Actions ─────────────────────────────────────────────────────
  const submitTemplate = async () => {
    setCompose(c => ({ ...c, submitting: true, errors: [] }));
    setTemplateNotice(null);
    const r = await api.post('/api/template/create', {
      displayName: compose.displayName, bodyText: compose.bodyText, footerText: compose.footerText,
      sampleValues: compose.sampleValues, addOptOut: compose.addOptOut,
      category: compose.category, language: compose.language,
      headerFormat:  compose.headerFormat || null,
      headerText:    compose.headerText   || null,
      headerSample:  compose.headerSample || null,
      headerAssetId: compose.headerAssetId,
      buttons:       compose.buttons,
    }).catch(() => ({ ok: false, errors: ['Network error — is the server running?'] }));
    // adopted:false is the ONE branch that uses a singular `error` rather than
    // an `errors` array, and it is not a rejection: Meta accepted the
    // template (it is saved and under review), it just was not SELECTED
    // because a campaign is sending a different one right now. Reading
    // `r.errors` here fell through to "Unknown error" about a submission
    // that had, in fact, gone through — the compose form's error list is for
    // Meta saying no, not for this.
    if (r.adopted === false) {
      setCompose(c => ({ ...c, submitting: false, errors: [] }));
      setWriting(false);
      setTemplateNotice(r.error);
      await loadTemplates();   // list refreshed; selection left alone on purpose
      return;
    }
    setCompose(c => ({ ...c, submitting: false, errors: r.ok ? [] : (r.errors || ['Unknown error']) }));
    // Both the name AND the language just submitted — a create that adds a
    // second language to an existing name must adopt THAT variant, not
    // whichever one the picker had open before this compose session started.
    if (r.ok) { setWriting(false); await loadTemplates(r.name, compose.language); }
  };

  const confirmDelete = async () => {
    const name = deleting;
    setDeleting(null);
    const r = await api.del(`/api/template/${encodeURIComponent(name)}`).catch(() => ({ ok: false, error: 'Network error' }));
    if (!r.ok) return alert('Could not delete: ' + (r.error || 'unknown error') + (r.hint ? '\n\n' + r.hint : ''));
    await loadTemplates();
  };

  const sendTest = async () => {
    const numbers = test.to.split(/[,\s]+/).filter(Boolean);
    if (!numbers.length) return;
    setTest(t => ({ ...t, sending: true, results: null }));
    try {
      // templateLanguage rides along (contract C2): two variants share a name,
      // and the server has to be told which one this session picked.
      const cfgR = await api.post('/api/config', { templateName: picked, templateLanguage: pickedLang });
      if (!cfgR.ok) return alert(cfgR.error);
      // An unsaved edit must not be tested with the old values.
      const saved = await flushParams();
      if (!saved.ok) return alert(saved.error);
      const r = await api.post('/api/test-send', { numbers })
        .catch(() => ({ ok: false, results: [{ input: numbers[0], ok: false, error: 'Network error' }] }));
      setTest(t => ({ ...t, results: r.results || [{ ok: false, error: r.error }] }));
    } catch (e) {
      alert('Network error — the test send did not go out.');
    } finally {
      setTest(t => ({ ...t, sending: false }));
    }
  };

  const doStart = async () => {
    setStarting(true);
    try {
      const cfgR = await api.post('/api/config', { delaySec: settings.delaySec, dailyCap: settings.dailyCap,
                                                    templateName: picked, templateLanguage: pickedLang });
      // A refusal here is the C4 lock — a campaign elsewhere is already
      // sending a different template — and must stop the start outright
      // rather than press on to /api/start with the wrong template adopted.
      if (!cfgR.ok) return alert(cfgR.error);
      // An edit that did not save must not start a campaign with the old values.
      const saved = await flushParams();
      if (!saved.ok) return alert(saved.error);
      const r = await api.post('/api/start');
      if (!r.ok) alert('Could not start: ' + r.error);
    } catch (e) {
      alert('Network error — could not start the campaign.');
    } finally {
      setStarting(false);
    }
  };
  const doPause  = async () => {
    const r = await api.post('/api/pause').catch(() => ({ ok: false, error: 'Network error — nothing was paused' }));
    if (!r.ok) alert(r.error);
  };
  // /api/resume refuses a loop-owned pause (daily cap, quiet hours, a halt the
  // operator has not fixed yet) with a sentence naming why — fire-and-forget
  // silently dropped it, and the operator pressed Resume with nothing to show
  // they had.
  const doResume = async () => {
    const r = await api.post('/api/resume').catch(() => ({ ok: false, error: 'Network error — nothing was resumed' }));
    if (!r.ok) alert(r.error);
  };
  // Stop is final, and the dialog says what it costs before it happens: both
  // counts, by name. "It stays where it is — Resume picks up" was true once and
  // is the opposite of what Stop does now; Pause is the "carry on later" button.
  const doStop   = async () => {
    const untried = ss.funnel?.pending || 0, waiting = ss.retrying || 0;
    const left = [
      untried && `${num(untried)} ${untried === 1 ? 'person has' : 'people have'} not had their first message yet`,
      waiting && `${num(waiting)} ${waiting === 1 ? 'is' : 'are'} waiting to retry`,
    ].filter(Boolean);
    if (!confirm('Stop this campaign for good?\n\n'
      + (left.length ? `${left.join(', and ')}. None of them will be messaged — they will be listed as “Not sent — campaign stopped”.\n\n` : '')
      + 'A stopped campaign cannot be continued. To carry on later, press Pause instead.')) return;
    const r = await api.post('/api/stop').catch(() => ({ ok: false, error: 'Network error — nothing was stopped' }));
    if (!r.ok) alert(r.error);
  };
  const doReset  = async () => {
    if (!confirm('Clear contacts, stats and logs? This cannot be undone.'
      + (isActive ? '\n\nThe campaign in progress is stopped for good: anyone it has not reached yet will not be messaged, and History lists them as “Not sent — campaign stopped”.' : ''))) return;
    const r = await api.post('/api/reset').catch(() => ({ ok: false, error: 'Network error — nothing was reset' }));
    if (!r.ok) return alert(r.error);
    setContacts({ count: 0, sample: [], file: '' }); setLogs([]); setFailLog([]);
  };

  const ready2 = templates.filter(t => t.status === 'APPROVED');

  return (
    <>
      {isActive && (
        <CampaignBar ss={ss} phase={phase} onPause={doPause} onResume={doResume} onStop={doStop} />
      )}
      <div className="mx-auto grid max-w-6xl gap-4 lg:grid-cols-2">
      <div className="space-y-4">

        {/* ── 1. Contacts ──────────────────────────────────────── */}
        <Step n={1} title="Upload contacts" state={contacts.count ? 'done' : 'now'}
              right={contacts.count ? <Badge variant="secondary">{num(contacts.count)} numbers</Badge> : null}>
          {/* A new upload opens a new run and REPLACES the queue, so it is
              refused while one is in flight — the server refuses it too. The
              dropzone says so up front rather than letting the click fail. */}
          {isActive && (
            <Alert variant="warning" title={waitingSentence ? 'A campaign is waiting to retry' : 'A campaign is still running'}>
              {waitingSentence
                ? <>{waitingSentence} Writing and submitting a new template is fine meanwhile.</>
                : <>Uploading a list now would abandon the queue it is walking. Let it finish, or stop it first.
                    Writing and submitting a new template is fine meanwhile.</>}
            </Alert>
          )}
          {/* Persistent, not alert(): a modal the operator dismisses is gone by
              the time they reach for the dropzone again, and a parse failure
              is exactly the kind of thing worth re-reading before a second
              try. Cleared the moment a later upload succeeds. */}
          {contacts.uploadError && (
            <Alert variant="destructive" title="That CSV could not be read">{contacts.uploadError}</Alert>
          )}
          <label
            onDragOver={e => { e.preventDefault(); if (!isActive) setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); if (isActive) return; const f = e.dataTransfer.files[0]; if (f?.name.endsWith('.csv')) uploadCSV(f); }}
            className={cn('flex min-h-[104px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed p-4 text-center transition-colors focus-within:ring-2 focus-within:ring-ring',
              isActive ? 'pointer-events-none border-input opacity-50'
                : dragging ? 'cursor-pointer border-primary bg-primary/5'
                : 'cursor-pointer border-input hover:border-primary hover:bg-primary/5')}>
            {contacts.count ? <>
              <span className="text-3xl font-bold tracking-tight text-success">{num(contacts.count)}</span>
              <span className="text-xs text-muted-foreground">
                {contacts.file ? `${contacts.file} — click to replace` : 'already loaded on the server — click to replace'}
              </span>
            </> : <>
              <span className="text-sm font-semibold">Drop your CSV here</span>
              <span className="text-xs text-muted-foreground">or click to choose · Google Contacts export works as-is</span>
            </>}
            {/* sr-only, nested inside the label: focus-within on the label
                above only sees a DESCENDANT's focus, and hidden/display:none
                would also drop the input out of the tab order entirely. */}
            <input type="file" accept=".csv" className="sr-only" disabled={isActive}
                   onChange={e => { const f = e.target.files[0]; e.target.value = ''; if (f) uploadCSV(f); }} />
          </label>

          {/* The other way in: the contacts already on this server. Every
              upload grows the directory, so a repeat campaign does not need
              the original file — anyone switched off (opted out, or not on
              WhatsApp) is staged as a skipped row exactly as a CSV stages
              them, and the funnel reports them the same way. */}
          {!isActive && dir?.total > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button variant="outline" size="sm" disabled={staging} onClick={useExistingList}>
                {staging ? 'Staging…'
                  : <>↻ Reuse the {num(dir.total)} contacts on this server{dir.disabled > 0 ? ` · ${num(dir.disabled)} switched off, skipped` : ''}</>}
              </Button>
              <a className="text-xs font-medium text-primary underline underline-offset-2"
                 href="/api/contacts/directory/export.csv" download>
                Download the list as CSV
              </a>
            </div>
          )}

          {/* Format guidance, shown before the first upload — after one, the
              parsed list below is the better answer to "did it work?".
              The template is a data URI rather than a served file so it can
              never drift from the example numbers documented here. */}
          {!contacts.count && (
            <div className="rounded-md border border-border bg-muted/40 p-3 text-[11px] leading-relaxed text-muted-foreground">
              <p>
                Two columns are enough — one whose header contains <code className="font-mono">Name</code> and
                one containing <code className="font-mono">Mobile</code>. Extra columns are ignored.
              </p>
              <p className="mt-1.5 font-medium text-foreground">
                Write every number with its country code — <code className="font-mono">{PHONE_HINT}</code>, <code className="font-mono">+1…</code>, <code className="font-mono">+44…</code>
              </p>
              <p className="mt-0.5">
                Spaces, dashes and brackets are fine. {/* What lib/phone.js does: India guesses a bare 10-digit number, elsewhere only a leading 0 is replaced. */}
                {!LOCALE.countryCode
                  ? 'A number with no country code is refused — this server guesses no country.'
                  : LOCALE.countryCode === '91'
                    ? 'A number with no country code is assumed to be +91, which is wrong for everyone else.'
                    : `A number starting with 0 is assumed to be +${LOCALE.countryCode} (the 0 is dropped); any other number without its country code is refused or dialled as written.`}
              </p>
              <a className="mt-2 inline-block font-medium text-primary underline underline-offset-2"
                 download="contacts-template.csv"
                 href={'data:text/csv;charset=utf-8,' + encodeURIComponent(CSV_TEMPLATE)}>
                Download a template CSV
              </a>
            </div>
          )}

          {/* The sample only exists right after an upload — a list still on the
              server from an earlier session has none, so this hangs off count. */}
          {contacts.count > 0 && (
            <>
              {/* Where every row of the file went. A hand-maintained sheet
                  routinely lists the same customer several times; merged rows
                  are correct (one person, one message) but a silent 971→775
                  reads as the app losing contacts. */}
              {contacts.breakdown && (
                <p className="text-[11px] text-muted-foreground">
                  {num(contacts.count)} unique number{contacts.count === 1 ? '' : 's'}
                  {contacts.breakdown.duplicates > 0 && <> · {num(contacts.breakdown.duplicates)} duplicate row{contacts.breakdown.duplicates === 1 ? '' : 's'} merged</>}
                  {contacts.breakdown.skipped > 0 && <> · {num(contacts.breakdown.skipped)} row{contacts.breakdown.skipped === 1 ? '' : 's'} unreadable</>}
                  {contacts.breakdown.newCount != null && <> · {num(contacts.breakdown.newCount)} new to this server</>}
                </p>
              )}
              {/* guessedPhone is a sentence fragment already ("their values
                  under \"Mobile\""), not a bare header name — it slots
                  straight into this sentence. Shown whenever the parser had
                  to guess rather than read a named phone column. */}
              {contacts.breakdown?.guessedPhone && (
                <p className="text-[11px] text-muted-foreground">
                  No column header names a phone number, so the numbers were read from {contacts.breakdown.guessedPhone}.
                </p>
              )}
              {/* Amber, not muted: this is a guess the parser made about a
                  whole country, not a housekeeping fact like a merged
                  duplicate — and it is wrong for every non-Indian audience. */}
              {contacts.breakdown?.guessedCountry > 0 && (
                <p className="text-[11px] font-medium text-warning">
                  {num(contacts.breakdown.guessedCountry)} number{contacts.breakdown.guessedCountry === 1 ? '' : 's'} had no
                  country code and {contacts.breakdown.guessedCountry === 1 ? 'was' : 'were'} assumed to be +{LOCALE.countryCode} — check the
                  list below if some of these people are in another country.
                </p>
              )}
              {/* Not a guess — dialled exactly as written, since the same shape
                  is also a real Singapore, New Zealand or Maldives number —
                  but it is the single most common way an Indian mobile's 91
                  goes missing, so it gets the same amber treatment rather than
                  being silent about it. */}
              {contacts.breakdown?.shortPlus > 0 && (
                <p className="text-[11px] font-medium text-warning">
                  {num(contacts.breakdown.shortPlus)} number{contacts.breakdown.shortPlus === 1 ? ' starts' : 's start'} with
                  + but {contacts.breakdown.shortPlus === 1 ? 'has' : 'have'} only 10 digits — dialled exactly as written.
                  If {contacts.breakdown.shortPlus === 1 ? 'it is an Indian mobile, write it' : 'they are Indian mobiles, write them'} as
                  +91 followed by the 10 digits.
                </p>
              )}
              {/* Meta's US marketing pause, said at upload rather than found in the report afterwards. */}
              {contacts.usNumbers > 0 && (
                <p className="text-[11px] font-medium text-warning">
                  {num(contacts.usNumbers)} number{contacts.usNumbers === 1 ? ' is' : 's are'} in the US. Meta does not deliver
                  marketing templates to US numbers — with a MARKETING template {contacts.usNumbers === 1 ? 'it' : 'they'} will
                  be refused and not retried. Genuine utility messages and your replies still reach {contacts.usNumbers === 1 ? 'it' : 'them'}.
                </p>
              )}
              {/* B10: Excel's number formats — ".0" dropped and counted, scientific notation refused with the fix. */}
              {contacts.breakdown?.excelDecimal > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  {num(contacts.breakdown.excelDecimal)} number{contacts.breakdown.excelDecimal === 1 ? '' : 's'} ended in ".0"
                  (Excel's decimal format) — the ".0" was dropped.
                </p>
              )}
              {contacts.breakdown?.sciNotation > 0 && (
                <p className="text-[11px] font-medium text-warning">
                  {num(contacts.breakdown.sciNotation)} row{contacts.breakdown.sciNotation === 1 ? '' : 's'} not loaded: Excel
                  wrote the number as scientific notation (like 9.19E+11), which has lost digits. Format the phone column as
                  Text, re-enter {contacts.breakdown.sciNotation === 1 ? 'it' : 'them'} and upload again.
                </p>
              )}
              <div className="divide-y divide-border">
                {(contacts.sample || []).slice(0, 3).map((c, i) => (
                  <div key={i} className="flex justify-between py-1.5 text-xs">
                    <span className="font-medium">{c.name}</span>
                    <span className="font-mono text-muted-foreground">+{c.dialStr}</span>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  {contacts.count > 3 && contacts.sample?.length ? `and ${num(contacts.count - 3)} more` : ''}
                </span>
                <Button variant="link" size="sm" onClick={() => setShowAll(true)}>View all {num(contacts.count)}</Button>
              </div>

              {/* Cost estimate — the whole reason this screen knows about pricing. */}
              <div className="rounded-md border border-border bg-muted/40 p-3">
                <div className="flex items-baseline justify-between">
                  <span className="text-xs text-muted-foreground">Estimated cost</span>
                  <span className="text-lg font-bold tabular-nums">≈ {money(pricing.estimate, cur)}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {num(pricing.billable)} billable × {money(pricing.rate, cur)} per delivered {String(pricing.category || '').toLowerCase() || 'marketing'} message
                  {contacts.count > pricing.billable && <> · {num(contacts.count - pricing.billable)} skipped as disabled</>}
                </p>
              </div>
            </>
          )}
          <ContactListDialog open={showAll} onClose={() => setShowAll(false)} />
        </Step>

        {/* ── 2. Message ───────────────────────────────────────── */}
        <Step n={2} title="Message" state={approved ? 'done' : contacts.count ? 'now' : 'todo'}
              right={active && <Badge variant={STATUS_VARIANT[active.status] || 'destructive'}>{active.status}</Badge>}>
          {!writing ? (
            <>
              <Field label="Template" hint={
                // Locked heads the hint too — it is WHY the picker below is
                // greyed out, and the pending/ready counts under it would
                // otherwise read as live guidance for a control nothing can
                // act on right now.
                isActive ? 'Locked while a campaign is sending'
                : active?.status === 'PENDING'
                  ? 'Meta usually approves within minutes. This list refreshes on its own — no need to reload.'
                  : `${ready2.length} template${ready2.length === 1 ? '' : 's'} ready to send right now.`}>
                <div className="flex gap-2">
                  {/* Value carries language too (contract C2): two variants
                      share a `name`, and a bare-name value could not tell the
                      picker apart. Split on the FIRST colon — names and
                      language codes are never anything but [a-z0-9_]. */}
                  <Select value={`${picked}:${pickedLang}`} disabled={isActive} className="flex-1"
                    onChange={e => {
                      const i = e.target.value.indexOf(':');
                      setPicked(e.target.value.slice(0, i));
                      setPickedLang(e.target.value.slice(i + 1));
                    }}>
                    {templates.length === 0 && <option value=":">No templates found</option>}
                    {templates.map(t => (
                      <option key={t.name + t.language} value={`${t.name}:${t.language}`}>
                        {t.name} · {languageName(t.language)} · {t.status}
                      </option>
                    ))}
                  </Select>
                  {picked && (
                    <Button variant="outline" size="icon" title={`Delete "${picked}" from Meta`}
                            onClick={() => setDeleting(picked)}>🗑</Button>
                  )}
                </div>
              </Field>

              {tmplErr && <Alert variant="destructive" title="Could not load templates">{tmplErr}</Alert>}
              {tmplLockMsg && <Alert variant="destructive" title="Could not switch templates">{tmplLockMsg}</Alert>}
              {/* Not a rejection — Meta accepted this one. warning, not
                  destructive, and the title says so before the verbatim
                  server sentence explains why it was not picked. */}
              {templateNotice && (
                <Alert variant="warning" title="Submitted for review — not selected yet">{templateNotice}</Alert>
              )}
              {active?.rejectedReason && <Alert variant="destructive" title="Rejected by Meta">{active.rejectedReason}</Alert>}
              <TemplateHistory picked={picked} pickedLang={pickedLang} />

              {vars.length + extras.length > 0 && (
                <div className="space-y-2">
                  <Label>Variables</Label>
                  {!slotsOpen && (
                    <p className="text-[11px] text-muted-foreground">Locked while the campaign sends — Pause it to change a value.</p>
                  )}
                  {paramsError && <Alert variant="destructive" title="Values not changed">{paramsError}</Alert>}
                  {vars.map((n, i) => (
                    <div key={n} className="flex items-center gap-2">
                      <span className="w-10 shrink-0 font-mono text-xs text-muted-foreground">{`{{${n}}}`}</span>
                      <Select className="w-32 shrink-0" value={params[i]?.source || 'fixed'} disabled={!slotsOpen}
                        onChange={e => setParams(p => p.map((x, j) => j === i ? { ...x, source: e.target.value, value: '' } : x))}>
                        <option value="name">Contact name</option>
                        <option value="fixed">Fixed value</option>
                      </Select>
                      <Input className="flex-1" disabled={!slotsOpen || params[i]?.source !== 'fixed'}
                        placeholder={params[i]?.source === 'fixed' ? 'e.g. 30% off' : ''}
                        value={params[i]?.source === 'fixed' ? params[i].value : 'from the CSV'}
                        onChange={e => setParams(p => p.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
                    </div>
                  ))}
                  {extras.map((x, k) => { const i = vars.length + k; return (
                    <div key={x.key} className="space-y-1">
                      <p className="text-[11px] text-muted-foreground">{x.label}</p>
                      <div className="flex items-center gap-2">
                        <Select className="w-32 shrink-0" value={params[i]?.source || 'fixed'} disabled={!slotsOpen}
                          onChange={e => setParams(p => p.map((y, j) => j === i ? { ...y, source: e.target.value, value: '' } : y))}>
                          <option value="name">Contact name</option>
                          <option value="fixed">Fixed value</option>
                        </Select>
                        <Input className="flex-1" disabled={!slotsOpen || params[i]?.source !== 'fixed'}
                          placeholder={x.key === 'header' ? 'e.g. Diwali offer' : 'e.g. diwali-sale'}
                          value={params[i]?.source === 'fixed' ? (params[i]?.value || '') : 'from the CSV'}
                          onChange={e => setParams(p => p.map((y, j) => j === i ? { ...y, value: e.target.value } : y))} />
                      </div>
                    </div>
                  ); })}
                </div>
              )}

              {['IMAGE', 'VIDEO', 'DOCUMENT'].includes(ss.config?.headerFormat) && (
                <Field label="Attachment"
                       hint="This template was approved with a file of this type. Meta approved the SHAPE of the header, not the file — each new campaign can send a different one, with no re-approval.">
                  <MediaPicker format={ss.config.headerFormat} assetId={ss.config.headerAssetId} locked={isActive}
                               onPick={async id => {
                                 const r = await api.post('/api/config', { headerAssetId: id }).catch(() => ({ ok: false, error: 'Network error — the attachment was not changed' }));
                                 if (r && r.ok === false) alert(r.error);
                               }} />
                </Field>
              )}

              <Preview body={active?.bodyText} optOut={(active?.buttons || []).length > 0}
                       sample={sampleName} values={previewValues} header={activeHeader} />

              <Button variant="outline" size="sm" onClick={() => { setWriting(true); setTemplateNotice(null); }}>+ Write a new template instead</Button>
            </>
          ) : (
            <>
              <Field label="Header (optional)" hint="An image, video or document shown above your message. Meta reviews the file you attach here as the example; you can send a different one later without re-approval.">
                <Select value={compose.headerFormat}
                  onChange={e => setCompose(c => ({ ...c, headerFormat: e.target.value, headerAssetId: null }))}>
                  <option value="">No header</option>
                  <option value="TEXT">Text</option>
                  <option value="IMAGE">Image</option>
                  <option value="VIDEO">Video</option>
                  <option value="DOCUMENT">Document</option>
                </Select>
              </Field>
              {compose.headerFormat === 'TEXT' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Header text" hint="Max 60 characters. One variable at most, and it must be {{1}}.">
                    <Input value={compose.headerText} maxLength={60}
                           onChange={e => setCompose(c => ({ ...c, headerText: e.target.value }))} />
                  </Field>
                  <Field label="Sample for the header variable">
                    <Input value={compose.headerSample}
                           onChange={e => setCompose(c => ({ ...c, headerSample: e.target.value }))} />
                  </Field>
                </div>
              )}
              <MediaPicker format={compose.headerFormat} assetId={compose.headerAssetId}
                           onPick={id => setCompose(c => ({ ...c, headerAssetId: id }))}
                           disabled={!!compose.headerFormat && compose.headerFormat !== 'TEXT' && !ss.mediaHeadersAvailable}
                           disabledReason="APP_ID is not set on the server. Media headers need Meta's Resumable Upload API, which keys on the app id — set APP_ID in .env and restart." />

              <Field label="Template name" hint="Lowercase letters, digits and underscores. Meta rewrites anything else.">
                <Input value={compose.displayName} placeholder="diwali_offer_2026"
                       onChange={e => setCompose(c => ({ ...c, displayName: e.target.value }))} />
              </Field>
              <Field label="Message body" hint="Use {{1}} where a name or value goes. It cannot start or end with a variable.">
                <Textarea rows={4} value={compose.bodyText} dir={isRtl(compose.language) ? 'rtl' : 'auto'} placeholder="Hi {{1}}, our Diwali sale is live…"
                          onChange={e => setCompose(c => ({ ...c, bodyText: e.target.value }))} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Footer (optional)">
                  <Input value={compose.footerText} maxLength={60}
                         onChange={e => setCompose(c => ({ ...c, footerText: e.target.value }))} />
                </Field>
                <Field label="Sample values" hint="Meta requires an example for every variable to review the template.">
                  <div className="space-y-2">
                    {composeVars.map((n, i) => (
                      <div key={n} className="flex items-center gap-2">
                        <span className="w-10 shrink-0 font-mono text-xs text-muted-foreground">{`{{${n}}}`}</span>
                        <Input className="flex-1" value={compose.sampleValues[i] || ''}
                               onChange={e => setCompose(c => {
                                 const v = [...c.sampleValues];
                                 v[i] = e.target.value;
                                 return { ...c, sampleValues: v };
                               })} />
                      </div>
                    ))}
                    {!composeVars.length && (
                      <p className="text-xs text-muted-foreground">
                        This body has no variables yet — add {'{{1}}'} where a name or value goes.
                      </p>
                    )}
                  </div>
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Category">
                  <Select value={compose.category} onChange={e => setCompose(c => ({ ...c, category: e.target.value }))}>
                    <option value="MARKETING">Marketing</option>
                    <option value="UTILITY">Utility</option>
                  </Select>
                </Field>
                <Field label="Language" hint={`${languageName(compose.language)} · Meta's code, e.g. hi or pt_BR. Each language is its own approval; one name can hold several.`}>
                  <Input value={compose.language} list="wa-template-languages" spellCheck={false}
                         onChange={e => setCompose(c => ({ ...c, language: e.target.value.trim() }))} />
                  <datalist id="wa-template-languages">
                    {TEMPLATE_LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                  </datalist>
                </Field>
              </div>
              <Switch checked={compose.addOptOut} onChange={v => setCompose(c => ({ ...c, addOptOut: v }))}
                      label="Add a “Stop promotions” button (strongly recommended)" />
              <Field label="Buttons (optional)" hint="Meta allows up to 10 quick replies, 2 links and 1 call button, and quick replies must sit together. The Stop promotions button counts as a quick reply.">
                <ButtonEditor buttons={compose.buttons}
                              onChange={b => setCompose(c => ({ ...c, buttons: b }))} />
              </Field>
              <Preview body={compose.bodyText} footer={compose.footerText}
                       optOut={compose.addOptOut} sample={compose.sampleValues[0]}
                       values={compose.sampleValues} buttons={compose.buttons}
                       header={composeHeader} />
              {compose.errors.length > 0 && (
                <Alert variant="destructive" title="Meta will not accept this yet">
                  <ul className="list-disc space-y-0.5 pl-4">{compose.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
                </Alert>
              )}
              <div className="flex gap-2">
                <Button onClick={submitTemplate} disabled={compose.submitting}>
                  {compose.submitting ? 'Submitting…' : 'Submit for approval'}
                </Button>
                <Button variant="ghost" onClick={() => setWriting(false)}>Cancel</Button>
              </div>
            </>
          )}
        </Step>

        {/* ── 3. Send ──────────────────────────────────────────── */}
        <Step n={3} title="Send" state={isRunning ? 'now' : phase === 'done' ? 'done' : 'todo'}>
          <Field label="Test on your own number first"
                 hint="Sent outside the warm-up ceiling. Confirms Meta accepts sends from this number and template — watch the message arrive on your phone.">
            <div className="flex gap-2">
              <Input className="flex-1 font-mono" value={test.to} placeholder={`${PHONE_HINT.replace('…', '')} 98765 43210`}
                     onChange={e => setTest(t => ({ ...t, to: e.target.value }))} />
              <Button variant="outline" onClick={sendTest} disabled={!approved || test.sending || !test.to}>
                {test.sending ? 'Sending…' : 'Send test'}
              </Button>
            </div>
          </Field>
          {test.results && (
            <div className="space-y-1">
              {test.results.map((r, i) => (
                <p key={i} className={cn('text-xs', r.ok ? 'text-success' : 'text-destructive')}>
                  {r.ok ? '✓' : '✕'} {r.input || r.dialStr} {r.ok ? 'accepted' : `— ${r.error}`}
                </p>
              ))}
            </div>
          )}

          <Separator />

          {!isRunning && !isPaused && (
            <Button className="w-full" size="lg" onClick={doStart} disabled={!ready || starting}>
              {starting ? 'Starting…' : ready ? `Send to ${num(pricing.billable)} contacts · ≈ ${money(pricing.estimate, cur)}` : 'Send'}
            </Button>
          )}
          {isWaiting && (
            <Alert variant="warning" title={`First pass done — ${num(ss.retrying || 0)} waiting to retry`}>
              {ss.nextRetry ? `Next try ${whenIST(ss.nextRetry.at)}. ` : ''}
              {ss.finish ? `If Meta keeps refusing, the last retries are due about ${whenIST(ss.finish.at)}. ` : ''}
              {/* The counts are the operator's (Settings › Retries), so they are
                  read from config rather than written into the sentence. */}
              These failed for a reason that may pass. Transient faults — a network blip, a rate
              limit, a Meta hiccup — retry every three hours, up to {num(ss.config?.retriesDefault ?? 5)} times.
              The per-person marketing cap (131049) retries once a day, up
              to {num(ss.config?.retries131049 ?? 3)} times, because Meta itself asks for 24 hours between
              attempts and blocks harder when you retry sooner. Campaigns send only {QUIET_SENTENCE};
              anything due at night waits for {hourLabel(LOCALE.quietEnd)}. The campaign is not finished until
              then, and it carries on by itself across a restart.
            </Alert>
          )}
          {/* Pause / Resume / Stop are not repeated here. They live in the bar
              pinned to the top of this screen, which is reachable without
              scrolling past a template composer and a skip report — two copies
              of a Stop button is two places to keep in step, and the one at the
              bottom of the page is the one nobody could find. */}
          {blockedBy && !isActive && <p className="text-center text-xs text-muted-foreground">{blockedBy}</p>}
          <Button variant="ghost" size="sm" className="w-full text-muted-foreground" onClick={doReset}>Reset everything</Button>
        </Step>
      </div>

      {/* ── Right: live monitor ────────────────────────────────── */}
      <div className="space-y-4">
        {isPaused && ss.pauseReason && (
          <Alert variant="warning"
                 title={ss.nightPauseUntil ? `Night pause — sending resumes ${whenIST(ss.nightPauseUntil)}` : 'Paused'}
                 action={ss.nightPauseUntil ? null : <Button size="sm" onClick={doResume}>Resume</Button>}>
            {ss.pauseReason}
          </Alert>
        )}

        <Card>
          <CardHeader row>
            <CardTitle>Live log</CardTitle>
            {logs.length > 0 && <Button variant="link" size="sm" onClick={() => setLogs([])}>Clear</Button>}
          </CardHeader>
          <CardContent className="p-0">
            {logs.length === 0
              ? <Empty icon="◌" title="Nothing yet">Activity appears the moment you hit send.</Empty>
              : (
                <div className="max-h-[28rem] divide-y divide-border overflow-y-auto font-mono text-[11px]">
                  {logs.slice().reverse().map((e, i) => (
                    <div key={i} className="flex gap-2 px-5 py-1.5">
                      <span className="shrink-0 text-muted-foreground">{e.time}</span>
                      <span className={cn('shrink-0 font-semibold', {
                        info: 'text-muted-foreground', success: 'text-success',
                        warn: 'text-warning', error: 'text-destructive',
                      }[e.level])}>{e.level}</span>
                      <span className="min-w-0 break-words">{e.msg}</span>
                    </div>
                  ))}
                </div>
              )}
          </CardContent>
        </Card>

        <SkipReport phase={ss.phase} retrying={ss.retrying} />

        {failLog.length > 0 && (
          <Card>
            <CardHeader><CardTitle>Failures</CardTitle>
              <CardDescription>Most recent {failLog.length}. Failed messages are not billed.</CardDescription></CardHeader>
            <CardContent className="p-0">
              <div className="max-h-72 divide-y divide-border overflow-y-auto">
                {failLog.slice().reverse().map((f, i) => (
                  <div key={i} className="px-5 py-2 text-xs">
                    <p className="font-medium">{f.name} <span className="font-mono text-muted-foreground">+{f.phone}</span></p>
                    <p className="text-destructive">[{f.code}] {f.error}</p>
                    {f.hint && <p className="text-muted-foreground">↳ {f.hint}</p>}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      <Dialog open={!!deleting} onClose={() => setDeleting(null)}
        title={`Delete “${deleting}” from Meta?`}
        description="This removes every language variant of the template from your WhatsApp Business Account."
        footer={<>
          <Button variant="ghost" onClick={() => setDeleting(null)}>Cancel</Button>
          <Button variant="destructive" onClick={confirmDelete}>Delete permanently</Button>
        </>}>
        <p className="text-sm text-muted-foreground">
          There is no undo. Meta also blocks reusing the same template name for about 30 days,
          so pick a different name if you plan to submit a replacement.
        </p>
      </Dialog>
      </div>
    </>
  );
}
