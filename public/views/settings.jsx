// Everything that used to be buried in "Advanced": pacing, pricing, warm-up,
// contacts and credentials.
function SettingsView() {
  const { ss, account, setAccount } = useApp();
  const { warmup: warm, pricing = {} } = ss;

  const [settings, setSettings] = useState({ delaySec: 2, dailyCap: 0 });
  const [prices,   setPrices]   = useState({ MARKETING: 0, UTILITY: 0, AUTHENTICATION: 0, currency: '₹' });
  const [creds,    setCreds]    = useState({ phoneId: '', token: '', wabaId: '' });
  // { card, message, retry } while the server wants the password for a guarded change (token, IDs, forwarding number).
  const [confirm,  setConfirm]  = useState(null);
  // { msg, ok } | null — ok picks the badge's tone, so a network failure does
  // not flash the same green pill a real save does.
  const [saved,    setSaved]    = useState(null);
  // Strings, not numbers: the server validates (whole number, 0–10) and says
  // why it refused — a field that clamped or parsed here would hide that.
  const [retries,  setRetries]  = useState({ retriesDefault: '5', retries131049: '3' });
  useEffect(() => {
    const c = ss.config || {};
    setRetries({ retriesDefault: String(c.retriesDefault ?? 5), retries131049: String(c.retries131049 ?? 3) });
  }, [ss.config?.retriesDefault, ss.config?.retries131049]);

  // Forwarding (Settings › Forwarding). Strings for the same reason as the
  // retries: the server validates and says why it refused.
  const [fwd, setFwd] = useState({ to: '', remindMins: '120' });
  useEffect(() => {
    const c = ss.config || {};
    setFwd({ to: c.forwardTo ? `+${c.forwardTo}` : '', remindMins: String(c.forwardRemindMins ?? 120) });
  }, [ss.config?.forwardTo, ss.config?.forwardRemindMins]);
  // The live line under the card — window open until when, how much waits.
  // Polled rather than broadcast: buildState runs once per message sent and
  // has no business counting a queue only this card reads.
  const [fwdStatus, setFwdStatus] = useState(null);
  // A failed poll must not leave the last good status on screen — a green
  // "forwarding" from ten minutes ago is exactly the wrong thing to keep.
  const loadFwd = (background = false) => (background ? api.poll : api.get)('/api/forwarding')
    .then(setFwdStatus)
    .catch(e => setFwdStatus({ loadError: e?.message || 'the server did not answer' }));
  useEffect(() => {
    loadFwd();
    const t = setInterval(() => loadFwd(true), 20000);
    return () => clearInterval(t);
  }, [ss.config?.forwardEnabled, ss.config?.forwardTo]);

  // Only the counts are read here — the list itself lives on the Contacts page.
  // size=1 because this asks a question about totals, not about rows: the
  // response carries `counts` regardless of how many contacts come with it.
  const [counts, setCounts] = useState({ total: 0, enabled: 0, disabled: 0 });

  // The first load is the operator opening Settings; a reload an opt-out pushed is not them using it.
  const countsOpened = useRef(false);
  useEffect(() => {
    (countsOpened.current ? api.poll : api.get)('/api/contacts/directory?size=1')
      .then(d => setCounts(d.counts || { total: 0, enabled: 0, disabled: 0 }))
      .catch(() => {});
    countsOpened.current = true;
  }, [ss.disabledCount]);

  // `??` on the cap: 0 is a real setting — "no cap of mine" — and `||` would
  // swap it back for the default every time the server broadcast arrived.
  useEffect(() => {
    const c = ss.config || {};
    setSettings(p => ({ delaySec: c.delaySec || p.delaySec, dailyCap: c.dailyCap ?? p.dailyCap }));
  }, [ss.config?.delaySec, ss.config?.dailyCap]);

  useEffect(() => {
    if (!pricing.rates) return;
    setPrices({ ...pricing.rates, currency: pricing.currency || '₹' });
  }, [pricing.rates?.MARKETING, pricing.rates?.UTILITY, pricing.rates?.AUTHENTICATION, pricing.currency]);

  useEffect(() => {
    if (account) setCreds(c => ({ ...c, phoneId: account.phoneNumberId || '', wabaId: account.wabaId || '' }));
  }, [account]);

  const flash = (msg, ok = true) => { setSaved({ msg, ok }); setTimeout(() => setSaved(null), 2500); };
  // A guarded change asks for the password inside its own card, then sends the same change again with it.
  const postGuarded = async (card, body, retry) => {
    const r = await api.post('/api/config', body).catch(() => ({ ok: false, error: 'Network error — nothing was saved' }));
    setConfirm(r.needsPassword ? { card, message: r.error, retry } : c => (c?.card === card ? null : c));
    return r;
  };
  const withPassword = password => (password ? { password } : {});

  const savePacing = async () => {
    const r = await api.post('/api/config', { delaySec: settings.delaySec, dailyCap: settings.dailyCap })
      .catch(() => ({ ok: false, error: 'Network error — nothing was saved' }));
    flash(r.ok ? 'Pacing saved' : r.error, r.ok);
  };
  const saveRetries = async () => {
    // Said here before the round trip, in the server's own words: a blank or
    // fractional field is refused, never saved as "no change".
    const bad = Object.entries(retries).find(([, v]) => !/^\d{1,2}$/.test(String(v).trim()) || Number(v) > 10);
    if (bad) {
      return flash(`${bad[0] === 'retries131049' ? 'Retries for Meta\'s per-person marketing limit (131049)' : 'Retries for ordinary failures'} must be a whole number from 0 to 10. Use 0 to never retry them.`, false);
    }
    const r = await api.post('/api/config', retries)
      .catch(() => ({ ok: false, error: 'Network error — nothing was saved' }));
    flash(r.ok ? 'Retries saved' : r.error, r.ok);
  };
  // Save sends the form. The switch sends only itself when turning OFF — a
  // half-typed number must not be what stops someone switching forwarding
  // off — and the form too when turning ON, so a number typed and not yet
  // saved is what it switches on with.
  const saveForwarding = async (patch = {}, password) => {
    const body = patch.forwardEnabled === false ? patch
      : { forwardTo: fwd.to, forwardRemindMins: fwd.remindMins, ...patch, ...withPassword(password) };
    const r = await postGuarded('fwd', body, pw => saveForwarding(patch, pw));
    if (!r.needsPassword) flash(r.ok ? 'Forwarding saved' : r.error, r.ok);
    loadFwd();
  };
  const cancelForwarding = () => {
    setConfirm(null);
    setFwd({ to: ss.config?.forwardTo ? `+${ss.config.forwardTo}` : '', remindMins: String(ss.config?.forwardRemindMins ?? 120) });
  };
  const savePrices = async () => {
    const r = await api.post('/api/config', { prices })
      .catch(() => ({ ok: false, error: 'Network error — nothing was saved' }));
    flash(r.ok ? 'Rates saved for this session' : r.error, r.ok);
  };
  const saveCreds = async password => {
    const body = { phoneNumberId: creds.phoneId, accessToken: creds.token, wabaId: creds.wabaId, ...withPassword(password) };
    const r = await postGuarded('creds', body, saveCreds);
    if (r.needsPassword) return;
    // r.ok first: a network failure has no `configured` field, and reading its absence said "still incomplete" about a save that never arrived.
    flash(r.ok ? (r.configured ? 'Credentials saved' : 'Saved — still incomplete') : r.error, r.ok);
    if (!r.ok) return;
    setCreds(c => ({ ...c, token: '' }));
    // account is fetched once at sign-in, and the form re-seeds from it on every visit and on Cancel.
    setAccount(a => ({ ...(a || {}), phoneNumberId: r.phoneNumberId || '', wabaId: r.wabaId || '' }));
  };
  const cancelCreds = () => {
    setConfirm(null);
    setCreds({ phoneId: account?.phoneNumberId || '', token: '', wabaId: account?.wabaId || '' });
  };

  const eta  = Math.max(1, Math.round((ss.total || 0) * settings.delaySec / 60));
  const days = Math.ceil((ss.total || 0) / Math.max(1, settings.dailyCap));

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
          <p className="text-xs text-muted-foreground">Changes apply to this session. Restarting reverts to .env.</p>
        </div>
        {saved && <Badge variant={saved.ok ? 'success' : 'destructive'}>{saved.msg}</Badge>}
      </div>

      {/* Pricing */}
      <Card>
        <CardHeader>
          <CardTitle>Pricing</CardTitle>
          <CardDescription>
            Meta bills per delivered template message, by category. These default to your
            <span className="font-mono"> .env </span> values. Meta revises its rate card without notice — check
            yours in WhatsApp Manager and correct these if the estimates look wrong.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Currency">
              <Input value={prices.currency} maxLength={4}
                     onChange={e => setPrices(p => ({ ...p, currency: e.target.value }))} />
            </Field>
            {['MARKETING', 'UTILITY', 'AUTHENTICATION'].map(k => (
              <Field key={k} label={k[0] + k.slice(1).toLowerCase()}>
                <Input type="number" step="0.001" min="0" value={prices[k]}
                       onChange={e => setPrices(p => ({ ...p, [k]: e.target.value }))} />
              </Field>
            ))}
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={savePrices}>Save rates</Button>
            <p className="text-xs text-muted-foreground">
              Current campaign: {num(pricing.billable)} billable × {money(pricing.rate, pricing.currency)} ≈ {money(pricing.estimate, pricing.currency)}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Pacing */}
      <Card>
        <CardHeader><CardTitle>Pacing</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Delay between sends" hint="Seconds · 2 is safe">
              {/* Raw value, not `parseInt(v) || 1`: that fallback silently
                  turned a typed 0 (or anything unparseable) into 1 before it
                  ever reached the server, so the operator never saw
                  /api/config's own "must be 1 or more" sentence — they just
                  watched their 0 mysteriously become a 1. The server already
                  validates on Save; let it be the one that says so. */}
              <Input type="number" min="1" max="60" value={settings.delaySec}
                     onChange={e => setSettings(p => ({ ...p, delaySec: e.target.value }))} />
            </Field>
            <Field label="Daily cap" hint={
              // Warm-up checked FIRST: while it is active and not graduated it
              // holds the real ceiling regardless of what this field says, and
              // "no cap of yours" printed over a number the ladder is still
              // capping read as a promise this field could not keep.
              warm?.enabled && !warm?.graduated ? `Warm-up holds today at ${num(warm.cap)} — whichever is lower wins`
              : settings.dailyCap === 0 ? 'No cap of yours — Meta\'s messaging tier is the only limit'
              : account?.tierCap ? `Your tier allows ${num(account.tierCap)}` : 'Messages per day'}>
              {/* min 0, and 0 means no cap. Nothing here is per-account: a new
                  install still walks the warm-up ladder whatever this says, and
                  the tier above is Meta's number, not one written down here. */}
              <Input type="number" min="0" value={settings.dailyCap}
                     onChange={e => setSettings(p => ({ ...p, dailyCap: Math.max(0, parseInt(e.target.value) || 0) }))} />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">
            Set the cap to <strong>0</strong> to remove your own limit. Meta still enforces its own
            messaging tier{account?.tierCap ? ` — currently ${num(account.tierCap)} unique recipients a day` : ''},
            and sends it later refuses stop counting against the day.
          </p>
          {ss.total > 0 && settings.dailyCap > 0 && (
            <p className="text-xs text-muted-foreground">
              {num(ss.total)} contacts ≈ {eta} minute{eta === 1 ? '' : 's'} of sending, spread over {days} day{days === 1 ? '' : 's'} at this cap.
            </p>
          )}
          <Button size="sm" onClick={savePacing}>Save pacing</Button>
        </CardContent>
      </Card>

      {/* Retries. Two counts on purpose (owner decision): ordinary failures and
          Meta's per-person marketing cap are different problems, on different
          clocks, and one number for both would either hammer the cap or give up
          on a network blip too soon. 131048 is not here — its 4h/12h/24h park
          is about the whole number and is not the operator's to shorten. */}
      <Card>
        <CardHeader><CardTitle>Retries</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Ordinary failures — retry this many times"
                   hint="Every 3 hours · 0 to 10 · 0 means never retry these">
              <Input type="number" min="0" max="10" step="1" value={retries.retriesDefault}
                     onChange={e => setRetries(p => ({ ...p, retriesDefault: e.target.value }))} />
            </Field>
            <Field label="Meta's per-person marketing limit (131049) — retry this many times"
                   hint="Once a day · 0 to 10 · 0 means never retry these">
              <Input type="number" min="0" max="10" step="1" value={retries.retries131049}
                     onChange={e => setRetries(p => ({ ...p, retries131049: e.target.value }))} />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">
            <strong>Ordinary failures</strong> are the ones about the moment — a network blip, a
            rate limit, a fault on Meta's side. They are tried again every three hours.
          </p>
          <p className="text-xs text-muted-foreground">
            <strong>131049</strong> means the person has had as much marketing as Meta allows them
            this period — from every business, not just you. Meta asks for at least 24 hours between
            tries and warns that trying sooner can extend the block by up to another day, so these are
            retried once a day whatever number you choose. A higher number does not make the limit
            lift sooner; it only means more days of trying. To reach someone stuck here reliably, get
            them to reply first — inside the 24-hour reply window the limit does not apply.
          </p>
          <p className="text-xs text-muted-foreground">
            Changing either number during a campaign is fine: it applies from each person's{' '}
            <strong>next</strong> failure. Retries already scheduled keep their time, and someone who
            has already had more tries than a lowered number is given up on if their next one fails.
            Campaigns send only {QUIET_SENTENCE} — anything due at night waits for {hourLabel(LOCALE.quietEnd)}.
          </p>
          <Button size="sm" onClick={saveRetries}>Save retries</Button>
        </CardContent>
      </Card>

      {/* Forwarding: never a template (owner decision) — service messages inside the forwarding number's own 24-hour window. */}
      <Card>
        <CardHeader row>
          <div className="space-y-1">
            <CardTitle>Forward messages to a phone</CardTitle>
            <CardDescription>
              Every message a dealer sends this number — text, photo, PDF, voice note, location —
              is copied to one person's own WhatsApp, with who sent it and when. Never sent as a
              template: forwards are service messages, like your inbox replies.
            </CardDescription>
          </div>
          <Switch checked={!!ss.config?.forwardEnabled}
                  onChange={forwardEnabled => saveForwarding({ forwardEnabled })} label="On" />
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Forward to (WhatsApp number)" hint={`With country code, e.g. ${PHONE_HINT.replace('…', '')} 98xxx xxxxx`}>
              <Input className="font-mono" value={fwd.to} placeholder={PHONE_HINT}
                     onChange={e => setFwd(p => ({ ...p, to: e.target.value }))} />
            </Field>
            <Field label="Remind them before forwarding pauses"
                   hint="Minutes before the 24 hours run out · 120 = 2 hours · 0 = no reminder · up to 720">
              <Input type="number" min="0" max="720" step="1" value={fwd.remindMins}
                     onChange={e => setFwd(p => ({ ...p, remindMins: e.target.value }))} />
            </Field>
          </div>
          {confirm?.card === 'fwd' && <PasswordConfirm message={confirm.message} onConfirm={confirm.retry} onCancel={cancelForwarding} />}
          <ForwardingStatus st={fwdStatus} />
          <ServiceHistory months={fwdStatus?.service} />
          <p className="text-xs text-muted-foreground">
            <strong>Why it pauses:</strong> WhatsApp only lets this number send that person
            non-template messages for 24 hours after <em>they</em> last messaged this number. When the
            24 hours run out, new messages wait here — nothing is lost — and all go out, oldest first,
            the moment they send anything ("ok" is enough). The reminder goes out while forwarding
            still works; replying to it keeps forwarding on for another 24 hours.
          </p>
          <p className="text-xs text-muted-foreground">
            <strong>What it costs:</strong> forwards, the reminder and your inbox replies are service
            messages. Meta gives this number the first 1,000 delivered each month free,
            then charges about {ss.service?.currency || pricing.currency || '₹'}{ss.service?.rate ?? 0.115} each — and if the WhatsApp account has no payment method, Meta
            stops delivering them after the 1,000th. This app counts them and warns at 800 and 1,000;
            it never holds one back.
          </p>
          <p className="text-xs text-muted-foreground">
            Not forwarded: "Unsupported message" (view-once photos, polls, live location — WhatsApp
            does not pass these on) and that person's own messages. Files go through the same safety
            check as the inbox; a file that fails it arrives as a note instead. A file WhatsApp will
            not carry (a zip, for one) arrives as a private download link that works for 24 hours —
            set <span className="font-mono">PUBLIC_URL</span> in .env to turn links on. At most 10 files
            an hour are forwarded from one sender; the rest are summed up in one note. Forwards go out
            about one every 6 seconds, the most WhatsApp allows to one person.
          </p>
          <Button size="sm" onClick={() => saveForwarding()}>Save forwarding</Button>
        </CardContent>
      </Card>

      {/* Marketing Messages API (MM Lite) */}
      <Card>
        <CardHeader row>
          <div className="space-y-1">
            <CardTitle>Marketing Messages API</CardTitle>
            <CardDescription>
              Send MARKETING templates through Meta's <span className="font-mono">/marketing_messages</span> endpoint
              instead of the plain Cloud API. Meta then optimises delivery timing on their side —
              measurably fewer "not delivered" refusals on engaged audiences.
            </CardDescription>
          </div>
          <Switch checked={!!ss.config?.mmLite} onChange={mmLite => api.post('/api/config', { mmLite })} label="On" />
        </CardHeader>
        <CardContent>
          {!ss.config?.mmLite && (
            <p className="mb-2 text-xs font-medium text-warning">
              Off. Meta stops accepting marketing templates through the plain Cloud API on 13 Oct 2027
              (13 Apr 2027 for accounts created on or after that date) — after that, every marketing
              campaign needs this switched on.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Needs a one-time Terms of Service acceptance on the WhatsApp Business Account
            (WhatsApp Manager → Account tools → Marketing Messages). Until that is done, Meta
            routes these sends back through the Cloud API automatically — so turning this on
            before onboarding is safe, it just changes nothing yet. Same templates, same
            webhooks, same per-delivered billing. Utility templates and inbox replies stay on
            the Cloud API either way.
          </p>
        </CardContent>
      </Card>

      {/* Warm-up */}
      {warm && (
        <Card>
          <CardHeader row>
            <div className="space-y-1">
              <CardTitle>Warm-up</CardTitle>
              <CardDescription>A new number that blasts its full tier on day one gets throttled or quality-flagged.</CardDescription>
            </div>
            <Switch checked={warm.enabled} onChange={enabled => api.post('/api/warmup', { enabled })} label="On" />
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {warm.plan.map((cap, i) => (
                <div key={i} className={cn('rounded-md border px-3 py-1.5 text-xs',
                  warm.graduated ? 'border-success/50 bg-success/10 text-muted-foreground'
                  : i === warm.step ? 'border-primary bg-primary/10 font-semibold'
                  : 'border-border text-muted-foreground')}>
                  Day {i + 1} · {num(cap)}
                </div>
              ))}
              <div className={cn('rounded-md border px-3 py-1.5 text-xs',
                warm.graduated ? 'border-primary bg-primary/10 font-semibold' : 'border-border text-muted-foreground')}>
                Then · no ceiling
              </div>
            </div>
            {/* The ladder ends. Its job is to prove a new number sends steadily
                without collecting blocks; once every rung has had a sending day
                and quality has held, that is proved, and Meta's own messaging
                tier is the real limit. A quality slip puts it back. */}
            <p className="mt-2 text-xs text-muted-foreground">
              {warm.graduated
                ? `Warm-up complete — ${num(warm.daysSent)} sending days at good quality, so this number is off the ladder. Only your own cap above and Meta's messaging tier apply now. A drop to RED or YELLOW quality puts the ladder back until it recovers.`
                : warm.sentToday
                  ? `Day ${warm.daysSent} of ${warm.plan.length} — today's ceiling is ${num(warm.cap)}. After the last rung the ladder ends on its own.`
                  : `Nothing sent today. The first message moves you to day ${warm.daysSent + 1} of ${warm.plan.length}, ceiling ${num(warm.cap)}.`}
            </p>
          </CardContent>
        </Card>
      )}

      {/* Contacts — the list itself has its own screen now. This card is the
          summary and the way there: two copies of the same editable list is two
          places to fix a bug, and the one with search and paging is the one
          that survives a real customer list. */}
      <Card>
        <CardHeader>
          <CardTitle>
            Contacts — {num(counts.total)} known, {num(counts.disabled)} disabled
          </CardTitle>
          <CardDescription>
            A disabled contact is skipped by campaigns and stays fully replyable in the inbox.
            Taps on “Stop promotions” land here automatically, as do numbers Meta reports as undeliverable.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" onClick={() => go('contacts')}>Open contacts</Button>
          <a href="/api/contacts/directory/download" className="text-xs text-primary underline-offset-4 hover:underline">
            Download the disabled list
          </a>
        </CardContent>
      </Card>

      {/* Credentials */}
      <Card>
        <CardHeader>
          <CardTitle>Credentials</CardTitle>
          <CardDescription>
            These come from <span className="font-mono">.env</span> on the server and are already loaded.
            Fill these in only to override them for this session.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Field label="Phone Number ID">
            <Input className="font-mono" value={creds.phoneId} onBlur={() => saveCreds()}
                   onChange={e => setCreds(c => ({ ...c, phoneId: e.target.value }))} />
          </Field>
          <Field label="Access Token" hint="Leave blank to keep the server's token">
            <Input className="font-mono" type="password" placeholder="EAAB…" value={creds.token} onBlur={() => saveCreds()}
                   onChange={e => setCreds(c => ({ ...c, token: e.target.value }))} />
          </Field>
          <Field label="WABA ID">
            <Input className="font-mono" value={creds.wabaId} placeholder="auto-resolved" onBlur={() => saveCreds()}
                   onChange={e => setCreds(c => ({ ...c, wabaId: e.target.value }))} />
          </Field>
          {confirm?.card === 'creds' && <PasswordConfirm message={confirm.message} onConfirm={confirm.retry} onCancel={cancelCreds} />}
        </CardContent>
      </Card>
    </div>
  );
}

// The dashboard password, asked inside the card whose change needs it; cleared after every try.
function PasswordConfirm({ message, onConfirm, onCancel }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!pw || busy) return;
    setBusy(true);
    try { await onConfirm(pw); } finally { setBusy(false); setPw(''); }
  };
  return (
    <div className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3">
      <p className="text-xs font-medium">{message}</p>
      <p className="text-[11px] text-muted-foreground">Asked again for changes that move messages or credentials, so a signed-in browser left open cannot make them alone.</p>
      <div className="flex flex-wrap gap-2">
        <Input type="password" autoComplete="current-password" placeholder="Dashboard password" className="max-w-xs"
               value={pw} onChange={e => setPw(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') go(); }} />
        <Button size="sm" onClick={go} disabled={!pw || busy}>Confirm</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

// Service messages per IST month, newest first: counted and estimated, never held back (owner decision).
function ServiceHistory({ months }) {
  if (!months?.length) return null;
  const m = months[0];
  const cur = m.currency || '₹';
  const warn = m.delivered >= m.warnAt;
  return (
    <div className={cn('rounded-md border px-3 py-2 text-xs space-y-1',
      warn ? 'border-warning/50 bg-warning/10' : 'border-border')}>
      <p className="font-medium">
        Service messages in {m.label}: {num(m.delivered)} delivered of {num(m.freeTier)} free
        {m.freeLeft > 0 ? ` · ${num(m.freeLeft)} left` : ` · free tier used up — about ${money(m.estimate, cur)} so far`}
      </p>
      <p className="text-muted-foreground">
        Replies, inbox files, forwards and reminders, counted when delivered. Past the free 1,000,
        about {cur}{m.rate} each. "Paid" is what Meta itself marked as charged.
      </p>
      <table className="w-full tabular-nums">
        <thead className="text-muted-foreground">
          <tr><th className="text-left font-normal">Month</th><th className="text-right font-normal">Delivered</th>
              <th className="text-right font-normal">Free</th><th className="text-right font-normal">Paid</th>
              <th className="text-right font-normal">Estimate</th></tr>
        </thead>
        <tbody>
          {months.map(r => (
            <tr key={r.key} className={r.delivered ? '' : 'text-muted-foreground'}>
              <td>{r.label}</td><td className="text-right">{num(r.delivered)}</td>
              <td className="text-right">{num(r.free)}</td><td className="text-right">{num(r.paid)}</td>
              <td className="text-right">{money(r.estimate, r.currency || cur)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The one live line under Settings › Forwarding. Every time is rendered against
// the reader's clock (whenIST), so "today"/"tomorrow" are always right. The
// headline is never green while nothing is actually going out: an open window
// with a dead token is "not forwarding", whatever the arithmetic says.
function ForwardingStatus({ st }) {
  if (!st) return null;
  if (st.loadError) {
    return (
      <div className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-xs">
        <p className="font-medium">Could not load the forwarding status — {st.loadError}. Refresh the page.</p>
      </div>
    );
  }
  const to = st.to ? `+${st.to}` : 'the forwarding number';
  const lines = [];
  let tone = 'muted';
  const now = Date.now();
  if (!st.enabled) {
    lines.push('Off — new messages are not forwarded.');
  } else if (!st.configured) {
    tone = 'warn';
    lines.push('On, but this server has no WhatsApp credentials, so nothing can be sent.');
  } else if (st.window?.open && st.blocked) {
    tone = 'warn';
    lines.push(`Not forwarding right now — ${st.blocked}. Trying again every minute.`);
  } else if (st.window?.open) {
    tone = 'ok';
    lines.push(`Forwarding to ${to} until ${whenIST(st.window.closesAt, now)}.`);
    if (st.reminderSentAt) lines.push(`Reminder sent ${whenIST(st.reminderSentAt, now)} — waiting for them to reply.`);
    else if (st.reminderError) lines.push(`Reminder could not be sent — ${st.reminderError}. Trying again every minute.`);
    else if (st.remindAt) lines.push(st.remindAt > now ? `Reminder goes ${whenIST(st.remindAt, now)}.` : 'Reminder going out now.');
  } else {
    tone = 'warn';
    lines.push(st.window?.refused
      ? `Paused — WhatsApp says ${to} cannot be messaged right now (usually: their 24 hours are up). Send any message from that phone to this number to resume.`
      : st.window?.lastInboundAt
        ? `Paused since ${whenIST(st.window.closesAt, now)} — ${to} has not messaged this number in 24 hours. Send any message from that phone to resume.`
        : `Waiting for ${to} to send this number a first message — forwarding starts the moment they do.`);
  }
  if (st.pending) lines.push(`${num(st.pending)} message${st.pending === 1 ? '' : 's'} waiting to be forwarded.`);
  if (st.pending && st.headError && st.headError !== st.blocked) lines.push(`Last problem: ${st.headError}`);
  if (st.lastSentAt) lines.push(`Last forwarded ${whenIST(st.lastSentAt, now)}.`);
  if (st.capped) lines.push(`${num(st.capped)} file${st.capped === 1 ? '' : 's'} not forwarded in the last day — over ${num(st.capPerHour)} an hour from one sender. They are in the inbox.`);
  const gaveUp = st.gaveUp || [];
  return (
    <div className={cn('rounded-md border px-3 py-2 text-xs space-y-0.5',
      tone === 'ok' ? 'border-success/50 bg-success/10'
      : tone === 'warn' ? 'border-warning/50 bg-warning/10' : 'border-border text-muted-foreground')}>
      {lines.map((l, i) => <p key={i} className={i === 0 ? 'font-medium' : ''}>{l}</p>)}
      {gaveUp.length > 0 && (
        <div className="pt-1">
          <p className="font-medium text-destructive">
            {num(gaveUp.length)} message{gaveUp.length === 1 ? '' : 's'} could not be forwarded in the last 7 days — read {gaveUp.length === 1 ? 'it' : 'them'} in the inbox:
          </p>
          <ul className="list-disc pl-5">
            {gaveUp.map((g, i) => (
              <li key={i}>
                {g.name && g.name !== g.waId ? `${g.name} (${idLabel(g.waId, g.username)})` : (g.waId ? idLabel(g.waId, g.username) : '?')}, written {whenIST(g.writtenAt, now)}
                {g.error ? ` — ${g.error}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
