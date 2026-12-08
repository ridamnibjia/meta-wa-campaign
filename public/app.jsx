// Shell: API client, session gate, socket, hash router, shared state.
// Views live in /views and read state through useApp().

// `credentials: 'same-origin'` is what carries the session cookie. Without it
// every call after login would come back 401.
const req = async (path, opts = {}) => {
  const r = await fetch(path, { credentials: 'same-origin', ...opts });
  if (r.status === 401) {
    // The session expired or the server restarted. Bounce to the login screen
    // rather than letting every view render its own broken empty state.
    window.dispatchEvent(new CustomEvent('wa:signed-out'));
    throw new Error('Not signed in');
  }
  return r.json();
};

const api = {
  get:    p       => req(p),
  post:   (p, d)  => req(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d || {}) }),
  del:    p       => req(p, { method: 'DELETE' }),
  patch:  (p, d)  => req(p, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d || {}) }),
  upload: (p, fd) => req(p, { method: 'POST', body: fd }),
  // A GET the page makes by itself: the server checks the session but does not count it as use, so a forgotten tab still signs out.
  poll:   p       => req(p, { headers: { 'X-Background': '1' } }),
};

// Pure slot logic, fenced so test.js can run it as plain JS.
// <param-slots>
// The exact string services/campaign.js:USER_PAUSE writes; test.js holds the two equal.
const OPERATOR_PAUSE = 'Paused by user';
const defaultSlot = i => ({ source: i === 0 ? 'name' : 'fixed', value: '' });
const resizeSlots = (slots, count) => Array.from({ length: count }, (_, i) => (slots && slots[i]) || defaultSlot(i));
// The server's copy until the operator edits; a page load must never stand in for an edit.
const slotsToShow = ({ count, server, local, dirty }) => resizeSlots(dirty ? local : server, count);
const shouldAutosave = ({ dirty, count, authed }) => !!dirty && count > 0 && !!authed;
// The server refuses edits while a campaign sends, except under the operator's own Pause.
const paramsEditable = ss => !['running', 'waiting', 'paused'].includes(ss.phase)
  || (ss.phase === 'paused' && ss.pauseReason === OPERATOR_PAUSE);
// </param-slots>

const AppContext = React.createContext(null);
const useApp = () => React.useContext(AppContext);

// ── Router ─────────────────────────────────────────────────────────────────────
// ponytail: the hash is the router. Four screens do not need history state,
// route params or a library.
const ROUTES = [
  { path: '',         label: 'Dashboard', icon: '◧' },
  { path: 'campaign', label: 'Campaign',  icon: '➤' },
  { path: 'inbox',    label: 'Inbox',     icon: '✉' },
  { path: 'history',  label: 'History',   icon: '▤' },
  { path: 'storage',  label: 'Storage',   icon: '▦' },
  { path: 'contacts', label: 'Contacts',  icon: '☰' },
  { path: 'settings', label: 'Settings',  icon: '⚙' },
  { path: 'diagnostics', label: 'Diagnostics', icon: '⚕' },
];

function useRoute() {
  const [route, setRoute] = useState(() => window.location.hash.replace(/^#\/?/, ''));
  useEffect(() => {
    const on = () => setRoute(window.location.hash.replace(/^#\/?/, ''));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  // The query string belongs to the view, not to the router: Contacts keeps its
  // search, filter and page number in the hash so a link to page 3 of the
  // disabled contacts is a link somebody can send. Without stripping it here,
  // "contacts?q=asha" is a tab name nothing matches and the shell falls back to
  // the dashboard the moment anything is typed.
  return [route.split('/')[0].split('?')[0], route];
}

const go = path => { window.location.hash = '#/' + path; };

// ── Login ──────────────────────────────────────────────────────────────────────
function LoginScreen({ onIn, setupRequired }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async e => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const d = await r.json();
      if (d.ok) return onIn();
      setError(d.error || 'Could not sign in');
    } catch { setError('Network error — is the server running?'); }
    finally { setBusy(false); }
  };

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-base">WA Campaign</CardTitle>
          <CardDescription>This dashboard can send messages and spend money. Sign in to continue.</CardDescription>
        </CardHeader>
        <CardContent>
          {setupRequired ? (
            <Alert variant="destructive" title="No password is set on the server">
              Add <code className="font-mono">APP_PASSWORD=…</code> to <code className="font-mono">.env</code> on the
              server and restart it. Until then the API stays locked — which is deliberate, since this URL is public.
            </Alert>
          ) : (
            <form onSubmit={submit} className="space-y-3">
              <Field label="Password">
                <Input type="password" value={password} autoFocus autoComplete="current-password"
                       onChange={e => setPassword(e.target.value)} placeholder="••••••••" />
              </Field>
              {error && <p className="text-xs font-medium text-destructive">{error}</p>}
              <Button type="submit" className="w-full" disabled={busy || !password}>
                {busy ? 'Checking…' : 'Sign in'}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ── Shell ──────────────────────────────────────────────────────────────────────
// Module scope for the same reason as Step in campaign.jsx: a component defined
// inside a render is a new type every time, and React remounts new types.
const NavLink = ({ r, on, unread }) => (
  <button onClick={() => go(r.path)}
    className={cn('flex shrink-0 items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors md:w-full md:shrink',
      on ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground')}>
    <span className="w-4 text-center opacity-70">{r.icon}</span>
    <span className="flex-1 text-left">{r.label}</span>
    {r.path === 'inbox' && unread > 0 && <Badge variant="destructive">{unread}</Badge>}
  </button>
);

// Unseen template changes from Meta, on every screen until dismissed; the full history is on the Campaign screen.
function TemplateAlerts() {
  const { tmplEvents, dismissTmplEvents, ss } = useApp();
  const unseen = (tmplEvents.events || []).filter(e => !e.seen);
  if (!unseen.length) return null;
  const worst = unseen.some(e => templateEventLine(e).tone === 'destructive') ? 'destructive' : 'warning';
  // Templates, not events: three changes to one template is still one template.
  const templates = new Set(unseen.map(e => `${e.name}\u0000${e.language}`)).size;
  return (
    <div className="mb-4">
      <Alert variant={worst} title={`Meta changed ${templates === 1 ? 'a template' : `${templates} templates`}`}
        action={<Button size="sm" variant="outline" onClick={() => dismissTmplEvents()}>Dismiss</Button>}>
        <ul className="space-y-1">
          {unseen.slice(0, 4).map(e => <li key={e.id}>{templateEventLine(e, ss.pricing?.rates, ss.pricing?.currency).text}</li>)}
          {unseen.length > 4 && <li>…and {unseen.length - 4} more on the Campaign screen.</li>}
        </ul>
        {unseen.some(e => e.kind === 'category' || e.kind === 'category_soon') && tmplEvents.appealSteps && (
          <p className="mt-2">{tmplEvents.appealSteps}</p>
        )}
        {tmplEvents.manageUrl && (
          <a className="mt-2 inline-block font-medium text-primary underline" href={tmplEvents.manageUrl} target="_blank" rel="noopener noreferrer">
            Open WhatsApp Manager ↗
          </a>
        )}
      </Alert>
    </div>
  );
}

function Shell({ children }) {
  const { ss, account, connected, dark, setDark, signOut } = useApp();
  const [tab] = useRoute();
  const unread = ss.inboxUnread || 0;

  return (
    <div className="flex min-h-full flex-col md:flex-row">
      <aside className="flex shrink-0 flex-col gap-1 border-b border-border bg-card p-3 md:h-screen md:w-56 md:border-b-0 md:border-r md:sticky md:top-0">
        <div className="mb-2 flex items-center gap-2 px-2 py-1">
          {/* The business name comes from Meta, not from a constant here: this
              dashboard is self-hosted and the person running it should see whose
              WhatsApp account it is pointed at. It falls back to the generic
              name whenever credentials are missing or the fetch failed, because
              an empty header would read as a broken page. */}
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-primary text-sm font-bold text-primary-foreground">
            {(account?.verifiedName || 'W').trim().charAt(0).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold leading-tight"
               title={account?.verifiedName ? `${account.verifiedName} — WhatsApp campaign` : 'WA Campaign'}>
              {account?.verifiedName || 'WA Campaign'}
            </p>
            <p className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', connected ? 'bg-success' : 'bg-destructive')} />
              {account?.verifiedName ? 'WhatsApp campaign · ' : ''}{connected ? 'Live' : 'Reconnecting'}
            </p>
          </div>
        </div>
        <nav className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
          {ROUTES.map(r => <NavLink key={r.path} r={r} on={tab === r.path} unread={unread} />)}
        </nav>
        {/* Sign out and the theme toggle used to be `hidden` below md, which
            meant there was no way to reach either from a phone — reachable
            only by finding a desktop. A row on mobile, the column on md. */}
        <div className="mt-auto flex gap-1 pt-3 md:flex-col">
          <Button variant="ghost" size="sm" className="justify-start" onClick={() => setDark(!dark)}>
            {dark ? '☀ Light' : '☾ Dark'}
          </Button>
          <Button variant="ghost" size="sm" className="justify-start text-muted-foreground" onClick={signOut}>
            ⏻ Sign out
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-4 md:p-6"><TemplateAlerts />{children}</main>
    </div>
  );
}

// ── App ────────────────────────────────────────────────────────────────────────
function App() {
  const [session, setSession] = useState({ checked: false, authed: false, setupRequired: false });
  const [dark, setDark] = useState(() => localStorage.getItem('wa-theme') === 'dark');
  const [tab] = useRoute();

  // Server state
  const [ss, setSS] = useState({
    phase: 'idle', accepted: 0, delivered: 0, read: 0, failed: 0, skipped: 0,
    dailyCount: 0, dailyCap: null, total: 0, currentContact: null, pauseReason: null,
    configured: false, config: {}, pricing: { currency: '₹', rate: 0, estimate: 0, spent: 0, billable: 0, rates: {} },
    inboxUnread: 0, warmup: null, funnel: null,
  });
  const [connected, setConnected] = useState(false);
  const [account,  setAccount]  = useState(null);
  const [contacts, setContacts] = useState({ count: 0, sample: [], file: '' });
  const [templates, setTemplates] = useState([]);
  const [picked,   setPicked]   = useState('');
  // A template name alone no longer picks one variant: two languages of the
  // same name are two distinct choices, and adopting "whichever matches the
  // name" silently sent the wrong body to every contact on a run started in
  // the other language.
  const [pickedLang, setPickedLang] = useState('');
  // Mirror `picked`/`pickedLang` for loadTemplates below, which must stay a
  // stable (deps-`[]`) callback — it is itself a dependency of the
  // initial-load effect, and giving it either as a dependency would re-run
  // that whole effect (re-fetching account info, fail log, the inbox list)
  // on every template pick. Refs read the latest value with no dependency,
  // and — unlike reading `picked` via `setPicked(cur => ...)` — without
  // needing a second setState call nested inside that updater: an updater
  // function must be pure, and `setPickedLang(...)` from inside one is a
  // side effect React does not promise to run exactly once.
  const pickedRef = useRef('');
  const pickedLangRef = useRef('');
  useEffect(() => { pickedRef.current = picked; }, [picked]);
  useEffect(() => { pickedLangRef.current = pickedLang; }, [pickedLang]);
  const [params,   setParamsRaw] = useState([]);
  const [tmplErr,  setTmplErr]  = useState(null);
  // Set only by the locked branch of /api/validate-template (contract C4) — a
  // campaign sending a different template right now. Cleared the moment a
  // validate call succeeds again.
  const [tmplLockMsg, setTmplLockMsg] = useState(null);
  const [logs,     setLogs]     = useState([]);
  const [failLog,  setFailLog]  = useState([]);
  const [threads,  setThreads]  = useState([]);
  const reloadTmpl = useRef(() => {});
  const reloadTmplEvt = useRef(() => {});

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('wa-theme', dark ? 'dark' : 'light');
  }, [dark]);

  // ── Session ─────────────────────────────────────────────────────
  const checkSession = useCallback(async () => {
    try {
      const r = await (await fetch('/api/session', { credentials: 'same-origin' })).json();
      setSession({ checked: true, authed: !!r.authenticated, setupRequired: !!r.setupRequired });
    } catch { setSession({ checked: true, authed: false, setupRequired: false }); }
  }, []);

  useEffect(() => { checkSession(); }, [checkSession]);

  // Any 401 anywhere in the app lands here.
  useEffect(() => {
    const on = () => setSession(s => ({ ...s, authed: false }));
    window.addEventListener('wa:signed-out', on);
    return () => window.removeEventListener('wa:signed-out', on);
  }, []);

  const signOut = useCallback(async () => {
    await api.post('/api/logout').catch(() => {});
    setSession(s => ({ ...s, authed: false }));
  }, []);

  // Matched on name AND language: two variants share the option list's `name`,
  // and matching on name alone would silently adopt whichever one happened to
  // be first. Falls back to a name-only match while pickedLang has not caught
  // up yet (the instant after loadTemplates sets one and before the other).
  const active = templates.find(t => t.name === picked && t.language === pickedLang)
              || (!pickedLang && templates.find(t => t.name === picked)) || null;

  // {{1}}, {{2}}… in the selected template's approved body. These are the only
  // parts of an approved message Meta lets you change without a new review.
  const vars = useMemo(() => {
    const found = [...String(active?.bodyText || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1]));
    return [...new Set(found)].sort((a, b) => a - b);
  }, [active?.bodyText]);
  // The header {{1}} and link suffixes, as the server shaped them; they follow the body slots in one list.
  const extras = useMemo(() => active?.extraSlots || [], [active?.extraSlots]);
  const slotCount = vars.length + extras.length;

  // Edits are versioned: dirty while the newest edit is not yet confirmed by the server.
  const editVer = useRef(0), ackVer = useRef(0);
  const serverSlots = JSON.stringify(ss.config?.paramValues || []);
  const serverRef = useRef([]);
  serverRef.current = JSON.parse(serverSlots);
  const [paramsError, setParamsError] = useState(null);
  // A refusal is about the campaign that was sending; once the values unlock it no longer applies.
  const valuesOpen = paramsEditable(ss);
  useEffect(() => { if (valuesOpen) setParamsError(null); }, [valuesOpen]);
  const setParams = useCallback(fn => { editVer.current++; setParamsRaw(fn); }, []);

  // Seeded from the server, so opening the dashboard shows (and never overwrites) what a campaign sends.
  useEffect(() => {
    setParamsRaw(prev => slotsToShow({ count: slotCount, server: serverRef.current, local: prev,
                                       dirty: editVer.current > ackVer.current }));
  }, [slotCount, serverSlots]);

  const saveParams = useCallback(async (ver, values) => {
    const r = await api.post('/api/params', { paramValues: values }).catch(() => ({ error: 'Network error' }));
    if (r.ok) { ackVer.current = Math.max(ackVer.current, ver); setParamsError(null); return r; }
    // No answer, or a server fault: the edit stays unsaved on screen, and Start or a test send tries it again.
    if (r.ok !== false) {
      const error = `The values were not saved (${r.error || 'no answer from the server'}) — they will be sent again before anything goes out.`;
      setParamsError(error);
      return { ok: false, error };
    }
    // Refused (a live campaign): drop the local edit and show what is really being sent.
    ackVer.current = editVer.current;
    setParamsError(r.error);
    setParamsRaw(resizeSlots(serverRef.current, slotCount));
    return r;
  }, [slotCount]);

  // Debounced, and only after a real edit.
  useEffect(() => {
    if (!shouldAutosave({ dirty: editVer.current > ackVer.current, count: slotCount, authed: session.authed })) return;
    const ver = editVer.current;
    const id = setTimeout(() => saveParams(ver, params), 400);
    return () => clearTimeout(id);
  }, [params, slotCount, session.authed, saveParams]);

  // Send/Start may land before the debounce: push an unsaved edit first, and nothing otherwise.
  const flushParams = useCallback(
    () => (editVer.current > ackVer.current && slotCount ? saveParams(editVer.current, params) : Promise.resolve({ ok: true })),
    [slotCount, params, saveParams]);

  const loadTemplates = useCallback(async (preferName, preferLang, background = false) => {
    const r = await (background ? api.poll : api.get)('/api/templates').catch(() => ({ error: 'Network error' }));
    if (r.error) { setTmplErr(r.error); return; }
    setTmplErr(null);
    setTemplates(r.templates);
    const wantName = preferName || pickedRef.current;
    // A caller that names no language (the 15s poll, the socket refresh)
    // means "keep what is on screen" — pickedLangRef.current — not "any
    // language", which would silently switch a deliberately-picked variant
    // back to whichever one happens to sort first under this name.
    const wantLang = preferLang !== undefined ? preferLang : pickedLangRef.current;
    // Exact name+language first; a name match under any OTHER language next
    // (keeps the selection alive when the preferred language is not the one
    // on screen); the previous default — first approved, else first — last.
    const t = (wantName && r.templates.find(x => x.name === wantName && x.language === wantLang))
           || (wantName && r.templates.find(x => x.name === wantName))
           || r.templates.find(x => x.status === 'APPROVED') || r.templates[0] || null;
    // Two plain sets, not one nested inside the other's updater: reading
    // `picked` via `pickedRef` up front means neither call needs to be a
    // functional update, so neither is a side effect running inside React's
    // own state-reducer pass for a DIFFERENT hook.
    setPicked(t?.name || '');
    setPickedLang(t?.language || '');
  }, []);

  useEffect(() => { reloadTmpl.current = loadTemplates; }, [loadTemplates]);

  const [tmplEvents, setTmplEvents] = useState({ events: [], unseen: 0, manageUrl: null, appealSteps: null });
  const loadTmplEvents = useCallback(async (background = false) => {
    const r = await (background ? api.poll : api.get)('/api/template-events').catch(() => null);
    if (r && Array.isArray(r.events)) setTmplEvents(r);
  }, []);
  const dismissTmplEvents = useCallback(async ids => {
    await api.post('/api/template-events/seen', ids ? { ids } : {}).catch(() => null);
    loadTmplEvents();
  }, [loadTmplEvents]);
  useEffect(() => { reloadTmplEvt.current = loadTmplEvents; }, [loadTmplEvents]);

  const loadInbox = useCallback(async () => {
    const r = await api.get('/api/inbox').catch(() => null);
    if (r) setThreads(r.threads || []);
  }, []);

  // ── Socket ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!session.authed) return;
    const sock = io();
    sock.on('connect',    () => setConnected(true));
    sock.on('disconnect', () => setConnected(false));
    sock.on('connect_error', () => setConnected(false));
    sock.on('state', s  => setSS(s));
    sock.on('log',   e  => setLogs(p => [...p.slice(-400), e]));
    sock.on('logs',  ls => setLogs(ls.slice(-400)));
    sock.on('templates', () => reloadTmpl.current(undefined, undefined, true));
    sock.on('template-events', () => reloadTmplEvt.current(true));
    sock.on('inbox', s => { setThreads(s.threads || []); });
    return () => sock.disconnect();
  }, [session.authed]);

  // ── Initial load ────────────────────────────────────────────────
  useEffect(() => {
    if (!session.authed) return;
    api.get('/api/state').then(s => {
      setSS(s);
      if (s.total > 0) setContacts(x => ({ ...x, count: s.total }));
      loadTemplates(s.config?.templateName, s.config?.templateLanguage);
    }).catch(() => loadTemplates());

    api.get('/api/faillog').then(d => setFailLog(d || [])).catch(() => {});
    loadTmplEvents();
    api.get('/api/account-info').then(a => { if (!a.error) setAccount(a); }).catch(() => {});
    loadInbox();
  }, [session.authed, loadTemplates, loadInbox, loadTmplEvents]);

  // Tell the server which template to send, and let it count the variables.
  // Language rides along (contract C2) so two variants of one name adopt the
  // right body rather than whichever Graph happened to return first.
  useEffect(() => {
    if (!picked || !session.authed) return;
    // A quick second pick before the first request resolves put two fetches
    // in flight; if the FIRST one's response arrived last it overwrote the
    // second pick's correct lock state with its own stale one. The cleanup
    // below runs when this effect re-fires (React calls the PREVIOUS run's
    // cleanup before the new one starts), so a response landing after its own
    // pick has moved on is dropped rather than applied.
    let stale = false;
    // ok:false here is only ever the C4 lock — a campaign sending a different
    // template right now — since every other outcome (found, not found, a
    // fetch error) has no `ok` field at all.
    api.post('/api/validate-template', { name: picked, ...(pickedLang ? { language: pickedLang } : {}) })
      .then(r => { if (!stale) setTmplLockMsg(r && r.ok === false ? r.error : null); })
      .catch(() => {});
    return () => { stale = true; };
  }, [picked, pickedLang, session.authed]);

  // Poll Meta while anything in the list is still under review.
  useEffect(() => {
    if (!session.authed || !templates.some(t => t.status === 'PENDING')) return;
    const id = setInterval(() => loadTemplates(undefined, undefined, true), 15000);
    return () => clearInterval(id);
  }, [templates, loadTemplates, session.authed]);

  // ── Actions ─────────────────────────────────────────────────────
  const uploadCSV = useCallback(async file => {
    const fd = new FormData(); fd.append('csv', file);
    const r = await api.upload('/api/upload-csv', fd).catch(() => ({ ok: false, error: 'Upload failed' }));
    // The server's error is already a sentence — a parse failure names the row,
    // and a refusal because a campaign is still running names the campaign.
    // Prefixing it with "Could not read that CSV" made the second one a lie.
    // Kept on screen as a persistent Alert in Step 1 rather than an alert():
    // a modal the operator dismisses is gone the moment they reach for the
    // dropzone again, and a parse failure is exactly the kind of thing worth
    // re-reading before trying a second file.
    if (!r.ok) { setContacts(c => ({ ...c, uploadError: r.error || 'Could not read that CSV' })); return; }
    // The breakdown answers "my file has 971 rows, why does this say 775?"
    // without making the operator dig through the Live log: duplicates are
    // merged (one person, one message), unreadable rows are reported, and
    // "new" is how many numbers this server had never seen. guessedCountry and
    // guessedPhone (contract C3) are guesses the parser made rather than facts
    // read off a header, so the same breakdown says which ones were guessed.
    // shortPlus (item 6b) rides beside guessedCountry the same way — a number
    // this likely to be wrong is worth a second look even though it was never
    // rewritten.
    setContacts({ count: r.count, sample: r.sample, file: file.name, usNumbers: r.usNumbers || 0,
                  breakdown: { duplicates: r.duplicates || 0, skipped: r.skipped || 0,
                               newCount: r.newCount ?? null, guessedCountry: r.guessedCountry || 0,
                               guessedPhone: r.guessedPhone || null, shortPlus: r.shortPlus || 0,
                               excelDecimal: r.excelDecimal || 0, sciNotation: r.sciNotation || 0 } });
    setFailLog([]);
  }, []);

  const ctx = {
    api, session, signOut, dark, setDark, connected,
    ss, account, setAccount, contacts, setContacts, templates, setTemplates, picked, setPicked,
    pickedLang, setPickedLang, tmplLockMsg,
    params, setParams, paramsError, tmplErr, logs, setLogs, failLog, setFailLog,
    threads, setThreads, active, vars, extras, flushParams, loadTemplates, loadInbox, uploadCSV,
    tmplEvents, loadTmplEvents, dismissTmplEvents,
  };

  if (!session.checked) {
    return <div className="grid min-h-full place-items-center text-sm text-muted-foreground">Loading…</div>;
  }
  if (!session.authed) {
    return <LoginScreen setupRequired={session.setupRequired} onIn={checkSession} />;
  }

  const View = { '': Dashboard, campaign: Campaign, inbox: Inbox, history: History,
                 storage: Storage, contacts: Contacts, settings: SettingsView,
                 diagnostics: Diagnostics }[tab] || Dashboard;

  return (
    <AppContext.Provider value={ctx}>
      <Shell><View /></Shell>
    </AppContext.Provider>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
