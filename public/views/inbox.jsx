// Two-pane inbox. Replies arrive by webhook because the number lives on the
// Cloud API — it cannot be logged into the WhatsApp Business app at all.

function countdown(ms) {
  if (ms <= 0) return 'closed';
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

// <reach>
// How far a message of ours got: the word, the colour of its dot and what it means. test.js runs what is inside this fence.
const REACH = {
  read:      ['Read', 'bg-success', 'They have opened it.'],
  delivered: ['Delivered', 'bg-success', 'It is on their phone.'],
  sent:      ['Sent', 'bg-warning', 'WhatsApp has it. Their phone has not received it yet: it may be off or without internet.'],
  failed:    ['Not delivered', 'bg-destructive', 'Meta refused it, so it never reached them.'],
};
// "Sent 2:05 pm · Delivered 2:06 pm · Read Thu 24 Dec, 9:12 am": a date only where the day is another one, as the chat has a line for each day.
const receiptOf = m => {
  let day = dayIST(m.at);
  const step = (word, ms) => {
    if (!ms) return word;
    const at = Math.max(ms, m.at), sameDay = dayIST(at) === day;   // Meta's clock counts whole seconds, so it can seem to run just before ours
    day = dayIST(at);
    return `${word} ${sameDay ? clockIST(at) : stampIST(at)}`;
  };
  return [step('Sent', m.at),
    (m.status === 'delivered' || m.status === 'read') && step('Delivered', m.deliveredAt),
    m.status === 'read' && step('Read', m.readAt)].filter(Boolean).join(' · ');
};
// The newest rows of Everyone, asked for again, over the list on screen. If more came in than they cover, the list starts over: between the two somebody would be missing.
const lookedAgain = (cur, fresh) => {
  const top = cur?.people[0], end = fresh.people.at(-1);
  if (!top || (fresh.left > 0 && end.lastAt > top.lastAt)) return fresh;
  const ids = new Set(fresh.people.map(p => p.waId));
  return { ...cur, people: [...fresh.people, ...cur.people.filter(p => !ids.has(p.waId))] };
};
// </reach>
const refusalOf = r => `${r.title || 'Refused by Meta'}${r.code ? ` [${r.code}]` : ''}`;
// The app's explanation of a code opens with a title of its own; where that is Meta's too it is not said twice.
const hintOf = r => (r.hint?.startsWith(`${r.title} — `) ? r.hint.slice(r.title.length + 3) : r.hint);
// The stored text of a message with a file opens with "[document] its name", which the link above it says already.
const saidOf = m => (m.file ? m.text.replace(`[document] ${m.file.name}\n\n`, '') : m.text);

const fileSize = n => !n ? ''
  : n < 1024 ? `${n} B`
  : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB`
  : `${(n / (1024 * 1024)).toFixed(1)} MB`;

// What a customer sent us. Nothing is fetched until an operator asks: the bytes
// live on Meta's servers, reachable only with our access token, and the browser
// has no token — so Save round-trips through the server, which then serves the
// file from disk behind the same session cookie as every other page.
//
// The server decides what is safe; this only renders that decision. Any check
// here would be a second, drifting copy of a rule the server already enforces —
// a `block` file is refused by the API whether or not this code asks nicely.
const RISK_COPY = {
  warn:  'Archives and macro-capable documents are a common way to deliver malware.',
  block: 'This file type can run code on your computer. We will not preview it.',
};

// Message types that carry no attachment and no text of their own. describe()
// in services/inbox.js stores them as "[location]" — honest, and compact enough
// for a search index, but on the bubble it reads like this app broke rather
// than like a WhatsApp limitation.
//
// Keyed on the type rather than rewritten into the body, so every message
// already in the database reads correctly too. Backfilling bodies would be a
// migration run for the sake of wording.
//
// `unsupported` is Meta's own type, not ours: the Cloud API refuses to relay
// view-once media, polls, live location and a few newer formats, and sends this
// in their place with error 131051. There is no media id in that envelope, so
// there is nothing to save and nothing to preview — only something to tell the
// customer.
const TYPE_NOTE = {
  unsupported: ['Unsupported message',
    "WhatsApp could not relay this one — usually a view-once photo, a poll, or live location. "
    + 'Ask them to resend it as an ordinary photo or file.'],
  location: ['Location',     'Shared a location.'],
  contacts: ['Contact card', 'Shared a contact card.'],
  order:    ['Cart order',   'Sent a cart order.'],
  system:   ['System notice', 'WhatsApp changed something about this chat — a new number, or a new security code.'],
};

// The stored body for these is exactly "[type]". Matching that shape rather
// than the type column keeps this to one place: the thread list is served by a
// summary query that returns a preview string and no type at all.
const relabel = s => String(s || '').replace(/^\[(\w+)\]$/, (m, t) => TYPE_NOTE[t]?.[0] || m);

// Open and Download under every preview. The preview answers "what is this";
// these answer "and now what". Without them the only route to the bytes was a
// right-click on a <video>, which several browsers answer with nothing at all.
const MediaLinks = ({ src, size }) => (
  <p className="mt-0.5 flex items-center gap-3 text-[10px] text-muted-foreground">
    {size ? <span>{fileSize(size)}</span> : null}
    <a href={src} target="_blank" rel="noreferrer"
       className="text-primary underline-offset-4 hover:underline">Open</a>
    <a href={`${src}?download=1`}
       className="text-primary underline-offset-4 hover:underline">Download</a>
  </p>
);

function Attachment({ media, onSaved, previewHours, autosave }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // PDF previews on request, not on render: a thread with forty invoices in it
  // should not hand forty documents to the browser's PDF viewer on scroll.
  const [open, setOpen] = useState(false);
  const src = `/api/media/inbound/${encodeURIComponent(media.mediaId)}`;
  const kind = (media.mime || '').split('/')[0];
  // WhatsApp voice notes arrive as "audio/ogg; codecs=opus" — the parameters
  // come off before any comparison, exactly as they do server-side.
  const bare = (media.mime || '').split(';')[0].trim().toLowerCase();
  const label = media.filename || `${kind || 'file'} attachment`;
  const icon = kind === 'image' ? '▣' : kind === 'video' ? '▶' : kind === 'audio' ? '♪' : '▤';

  if (media.expired) {
    return (
      <p className="mb-1 rounded border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground">
        {media.deletedAt
          ? `This file was deleted from this server on ${dayIST(media.deletedAt)}, and Meta no longer has it either.`
          : `Meta no longer has this file — it deletes files customers send 7 days after the message.${autosave ? '' : ' Save files you need within a week.'}`}
      </p>
    );
  }

  // One helper for every button that talks to the server about this file. They
  // all share the same three states — busy, failed with a sentence, reload —
  // and three copies of that was three places to forget the error branch.
  const act = (fn, fallbackError) => async () => {
    setSaving(true); setError('');
    const r = await fn().catch(() => ({ ok: false, error: 'Network error' }));
    setSaving(false);
    if (!r.ok) return setError(r.error || fallbackError);
    onSaved();
  };

  const fetchToPreview = act(() => api.post(`${src}/preview`), 'Could not fetch this file');
  const keep           = act(() => api.post(`${src}/keep`),    'Could not keep this file');
  const discard        = act(() => api.del(src),               'Could not remove this file');

  if (!media.saved) {
    // Two buttons, one fetch, different clocks. Preview brings the bytes here
    // to be looked at and removed again; Save commits to the retention window.
    // Neither can render anything before the file has been scanned and
    // classified, which is why there is no third "just show it" button.
    // Where every file is saved by itself there is nothing to decide, and Save
    // only does now what would happen anyway.
    const words = media.deletedAt ? `Deleted from this server on ${dayIST(media.deletedAt)}. Save fetches it again, for as long as Meta has it.`
      : autosave ? media.unsaved || 'It is being saved by itself.'
      : 'Nothing is fetched from WhatsApp until you ask. Preview brings a copy here to look at; Save keeps it.';
    return (
      <div className="mb-1">
        <div className="flex items-center gap-2 rounded border border-border bg-background/60 px-2 py-1.5">
          <span className="text-base leading-none">{icon}</span>
          <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
          {media.size ? <span className="text-[10px] text-muted-foreground">{fileSize(media.size)}</span> : null}
          {!autosave && (
            <Button size="sm" variant="outline" disabled={saving} onClick={fetchToPreview}>
              {saving ? 'Fetching…' : 'Preview'}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={saving}
                  onClick={act(() => api.post(src), 'Could not save this file')}>
            {saving && autosave ? 'Saving…' : 'Save'}
          </Button>
        </div>
        <p className="mt-1 text-[10px] text-muted-foreground">{words}</p>
        {error && <p className="mt-1 text-[11px] font-medium text-destructive">{error}</p>}
      </div>
    );
  }

  // Everything from here down renders bytes that are already on this server.
  // It is a function so the "not kept yet" footer can wrap whichever branch
  // fires, instead of five branches each remembering to include it.
  const body = () => {

  // Saved, but the server will not hand it over without an explicit acceptance.
  // The confirm() IS the gate on this side: two deliberate clicks, and what
  // arrives is still opaque bytes the browser has been told not to sniff.
  if (media.risk === 'block' || media.risk === 'warn') {
    const blocked = media.risk === 'block';
    const why = media.riskReason || RISK_COPY[media.risk];
    const confirmDownload = e => {
      if (!window.confirm(`${why}\n\nDownload "${label}" anyway?`)) e.preventDefault();
    };
    return (
      <div className={cn('mb-1 rounded border px-2 py-1.5',
        blocked ? 'border-destructive/60 bg-destructive/5' : 'border-amber-500/60 bg-amber-500/5')}>
        <div className="flex items-center gap-2">
          <span className="text-base leading-none">{blocked ? '⚠' : '▲'}</span>
          <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
          {media.size ? <span className="text-[10px] text-muted-foreground">{fileSize(media.size)}</span> : null}
          <a href={blocked ? `${src}?risk=accept&download=1` : `${src}?download=1`}
             onClick={confirmDownload}
             className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline">
            Download anyway
          </a>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">{why}</p>
        {media.scanStatus === 'skipped' && (
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            Not virus-scanned — no scanner is configured on this server.
          </p>
        )}
      </div>
    );
  }

  // Inline preview needs the server's `safe` verdict, not just a mime prefix.
  // The server would refuse to render anything else anyway; matching it here is
  // what stops the UI requesting an <img> that comes back as a download.
  if (media.risk === 'safe') {
    // preload="metadata", not auto: a thread of videos would otherwise pull
    // every one of them off this server the moment the transcript renders.
    const preview =
      kind === 'image' ? <img src={src} alt={label} className="max-h-[260px] max-w-full rounded" />
      : kind === 'video' ? <video src={src} controls preload="metadata" className="max-h-[260px] max-w-full rounded" />
      : kind === 'audio' ? <audio src={src} controls preload="metadata" className="w-full" />
      : null;
    if (preview) return <div className="mb-1">{preview}<MediaLinks src={src} size={media.size} /></div>;
  }

  // PDF is the one type that previews from tier `ok` rather than `safe`, under
  // a rule of its own in routes/media.js. Matching that rule here — the exact
  // tier, and the exact mime — is what stops this asking for an embed the
  // server would answer with a download.
  if (media.risk === 'ok' && bare === 'application/pdf') {
    return (
      <div className="mb-1">
        <div className="flex items-center gap-2 rounded border border-border bg-background/60 px-2 py-1.5">
          <span className="text-base leading-none">{icon}</span>
          <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
          {media.size ? <span className="text-[10px] text-muted-foreground">{fileSize(media.size)}</span> : null}
          <Button size="sm" variant="outline" onClick={() => setOpen(o => !o)}>
            {open ? 'Hide' : 'Preview'}
          </Button>
        </div>
        {open && (
          <>
            <object data={src} type="application/pdf"
                    className="mt-1 h-[70vh] w-full rounded border border-border">
              {/* Rendered only where the browser refuses to embed a PDF at all.
                  The link is the whole point of the fallback — without it the
                  operator gets an empty box and no way forward. */}
              <p className="p-3 text-xs text-muted-foreground">
                This browser will not preview PDFs inline.{' '}
                <a href={src} target="_blank" rel="noreferrer"
                   className="text-primary underline-offset-4 hover:underline">Open it in a new tab</a> instead.
              </p>
            </object>
            <MediaLinks src={src} />
          </>
        )}
      </div>
    );
  }

  // Anything with no preview of its own: a docx, a spreadsheet, a plain text
  // file. Open alongside Download because some of these the browser can in fact
  // display, and the operator is better placed to know which.
  return (
    <div className="mb-1 flex items-center gap-2 rounded border border-border bg-background/60 px-2 py-1.5">
      <span className="text-base leading-none">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
      {media.size ? <span className="text-[10px] text-muted-foreground">{fileSize(media.size)}</span> : null}
      <a href={src} target="_blank" rel="noreferrer"
         className="text-xs text-primary underline-offset-4 hover:underline">Open</a>
      <a href={`${src}?download=1`} className="text-xs text-primary underline-offset-4 hover:underline">Download</a>
    </div>
  );

  };

  // Fetched to be looked at, and not yet kept. The bar is the decision itself:
  // without it a preview would quietly become storage, which is the thing the
  // provisional flag exists to prevent.
  return (
    <div>
      {body()}
      {media.provisional && (
        <div className="mb-1 flex flex-wrap items-center gap-2 rounded border border-dashed border-border px-2 py-1.5">
          <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
            Not kept — this copy is removed automatically
            {previewHours ? ` in ${previewHours} hours` : ' shortly'}.
          </span>
          <Button size="sm" variant="outline" disabled={saving} onClick={keep}>
            {saving ? 'Working…' : 'Keep'}
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={discard}>Discard</Button>
        </div>
      )}
      {error && <p className="mb-1 text-[11px] font-medium text-destructive">{error}</p>}
    </div>
  );
}

// One popover on the thread header, not one per bubble. Everything an operator
// needs to know about where these files live and how long they last is the same
// for every attachment in the thread, so repeating it forty times is noise.
function MediaInfo({ previewHours, keptDays, autosave }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative shrink-0">
      <button type="button" onClick={() => setOpen(o => !o)}
              aria-label="About saved attachments" aria-expanded={open}
              className="flex h-6 w-6 items-center justify-center rounded-full border border-border text-[11px] font-medium text-muted-foreground hover:bg-accent">
        i
      </button>
      {open && (
        <>
          {/* Full-screen catcher so a click anywhere else closes it — cheaper
              and more reliable than a document listener that has to be torn
              down on unmount. */}
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-20 mt-2 w-72 rounded-lg border border-border bg-card p-3 text-left shadow-lg">
            <p className="mb-2 text-xs font-semibold">Attachments in this thread</p>
            <dl className="space-y-2 text-[11px] leading-snug text-muted-foreground">
              {autosave ? (
                <div>
                  <dt className="font-medium text-foreground">Saved by itself</dt>
                  <dd>Every file a customer sends is brought to this server as it arrives, so it outlives Meta's copy. It is virus-scanned and checked on the way in.</dd>
                </div>
              ) : (
                <>
                  <div>
                    <dt className="font-medium text-foreground">Preview</dt>
                    <dd>
                      Brings a copy here so you can look at it before deciding. It is virus-scanned and
                      checked on the way in, exactly as a save is, and removed again after
                      {previewHours ? ` ${previewHours} hours` : ' a while'} unless you press Keep.
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Save to server</dt>
                    <dd>Pulls the file from WhatsApp onto this app's storage so it outlives Meta's copy. Nothing is fetched until you click it.</dd>
                  </div>
                </>
              )}
              <div>
                <dt className="font-medium text-foreground">Download</dt>
                <dd>Copies the file to your own computer. Anything we flag asks you to confirm first. It only appears once the file is here — before that, the bytes are still on WhatsApp's servers behind a token your browser does not have.</dd>
              </div>
              <div>
                <dt className="font-medium text-foreground">How long things are kept</dt>
                <dd>
                  Chats: indefinitely ·
                  {autosave ? ' Files' : ' Files you keep'}: {keptDays ? `${keptDays} days` : 'for good, unless somebody deletes one on the Storage page'} ·
                  {!autosave && ` Previews you do not keep: ${previewHours || '—'} hours ·`}
                  {' '}Meta's own copy: 7 days from the message.
                </dd>
              </div>
            </dl>
          </div>
        </>
      )}
    </div>
  );
}

const KIND_ICON = { image: '▣', video: '▶', document: '▤' };
const mb = n => `${((n || 0) / 1024 / 1024).toFixed(1)} MB`;

// Library first, upload second, and in that order on purpose: the whole reason
// this exists is that one price list goes to every dealer in a state, and
// re-uploading it per conversation is the work being removed. The same bytes
// dedupe to one row and one Meta media id however many times they are sent.
//
// Module scope, like every other component in this file — one defined inside a
// render is a new type on every render, and React remounts new types.
//
// Not "MediaPicker": campaign.jsx has a component of that name, and these files
// share one global scope — the later script's declaration silently replaced the
// campaign header picker, whose onPick then never fired. There is a test.
function SendFilePanel({ waId, onSent, onClose }) {
  const [assets, setAssets] = useState(null);
  const [picked, setPicked] = useState(null);
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.get('/api/media')
      .then(d => setAssets(d.assets || []))
      .catch(() => { setAssets([]); setError('Could not load the library.'); });
  }, []);

  const upload = async file => {
    if (!file) return;
    setBusy(true); setError('');
    const fd = new FormData();
    fd.append('file', file);
    const r = await api.upload('/api/media/upload', fd)
      .catch(() => ({ ok: false, error: 'Network error' }));
    setBusy(false);
    // The classifier refuses a file whose bytes disagree with its name, so this
    // is a sentence the operator has to see rather than a silent no-op.
    if (!r.ok) return setError(r.error);
    setAssets(a => [r.asset, ...(a || []).filter(x => x.id !== r.asset.id)]);
    setPicked(r.asset.id);
  };

  // Storage management lives here because this is where an operator can see
  // what the library actually holds. Nothing sweeps UPLOAD_DIR on a timer: only
  // the operator has a copy of their own file.
  const remove = async a => {
    if (!window.confirm(`Delete "${a.filename}" from the library?\n\nThis frees disk space. Files still used by a template, a campaign or a sent message cannot be deleted.`)) return;
    setBusy(true); setError('');
    const r = await api.del(`/api/media/${a.id}`).catch(() => ({ ok: false, error: 'Network error' }));
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setAssets(list => (list || []).filter(x => x.id !== a.id));
    if (picked === a.id) setPicked(null);
  };

  const send = async () => {
    setBusy(true); setError('');
    const r = await api.post(`/api/inbox/${waId}/media`, { assetId: picked, caption })
      .catch(() => ({ ok: false, error: 'Network error' }));
    setBusy(false);
    if (!r.ok) return setError(r.error + (r.hint ? ` — ${r.hint}` : ''));
    onSent();
  };

  return (
    <div className="mb-2 rounded-md border border-border bg-card p-3">
      <div className="mb-2 flex items-center justify-between">
        <p className="text-xs font-semibold">Send a file</p>
        <Button variant="ghost" size="sm" onClick={onClose}>✕</Button>
      </div>

      <label className={cn('mb-2 block rounded-md border border-dashed border-border p-3 text-center text-xs focus-within:ring-2 focus-within:ring-ring',
        busy ? 'text-muted-foreground' : 'cursor-pointer text-muted-foreground hover:bg-accent')}>
        {busy ? 'Working…' : 'Upload a new file'}
        <input type="file" className="sr-only" disabled={busy}
               onChange={e => { upload(e.target.files[0]); e.target.value = ''; }} />
      </label>

      {assets === null ? (
        <p className="mb-2 text-xs text-muted-foreground">Loading library…</p>
      ) : assets.length === 0 ? (
        <p className="mb-2 text-xs text-muted-foreground">
          Nothing uploaded yet. A file you upload here stays in the library and can be sent again
          without uploading it a second time.
        </p>
      ) : (
        <div className="mb-2 max-h-44 space-y-1 overflow-y-auto">
          {assets.map(a => (
            <div key={a.id}
              className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs',
                picked === a.id ? 'bg-secondary text-secondary-foreground' : 'hover:bg-accent')}>
              <button type="button" onClick={() => setPicked(a.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <span className="opacity-70">{KIND_ICON[a.kind] || '▤'}</span>
                <span className="min-w-0 flex-1 truncate">{a.filename}</span>
                <span className="shrink-0 text-muted-foreground">{mb(a.file_size)}</span>
              </button>
              {/* The server refuses this for anything a template, a campaign or
                  a sent message still points at, and says which — so the confirm
                  is about intent, not about safety. */}
              <button type="button" title="Delete from library" disabled={busy}
                      className="shrink-0 px-1 text-muted-foreground hover:text-destructive"
                      onClick={() => remove(a)}>✕</button>
            </div>
          ))}
        </div>
      )}

      <Input className="mb-2" placeholder="Caption (optional)" value={caption} maxLength={1024}
             disabled={busy} onChange={e => setCaption(e.target.value)} />
      {error && <p className="mb-2 text-xs font-medium text-destructive">{error}</p>}
      <Button size="sm" disabled={!picked || busy} onClick={send}>
        {busy ? 'Sending…' : 'Send file'}
      </Button>
    </div>
  );
}

function Thread({ waId, onBack }) {
  const { loadInbox, threads } = useApp();
  // The socket-fed threads list, not a poll of its own: `threads` already
  // updates the moment ingest.js processes an inbound webhook, so watching
  // this contact's own lastAt is how the open transcript learns something new
  // arrived without a timer.
  const lastAt = threads.find(t => t.waId === waId)?.lastAt;
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const endRef = useRef(null);

  // Set when "Mark as unread" is pressed. Every newest-page fetch below is a
  // GET that marks the thread read on the server (routes/inbox.js), so from
  // that click on none may be made: not the push-driven refreshNewest, and not
  // a load() that a reply or a file action started before the click and
  // finishes after it. Then the conversation closes, as Gmail's does, so
  // nothing is left to re-read it. A plain flag is enough: Inbox mounts a
  // fresh Thread per conversation (key={selected}), so it cannot leak into the
  // next one.
  const markedUnread = useRef(false);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState('');

  // `older` holds the pages walked back from the newest one, oldest page first.
  // Kept separate from `data` so a reload after sending a reply refreshes the
  // newest page without discarding the history already fetched.
  const [older, setOlder] = useState([]);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(() => {
    if (markedUnread.current) return;
    setOlder([]);
    api.get(`/api/inbox/${waId}`).then(setData).catch(() => setData(null));
  }, [waId]);

  useEffect(() => { load(); }, [load]);

  // Merge, never reload: load() resets `older`, and an inbound must not throw
  // away the pages the operator scrolled back through. If the fresh newest
  // page no longer overlaps the one on screen, more than a page arrived while
  // nobody was watching — reload is the only correct answer to that.
  const refreshNewest = useCallback((peek = false) => {
    if (markedUnread.current) return;
    // Pushed by a new message, not asked for: a thread left open must not keep the session alive.
    (peek ? api.poll(`/api/inbox/${waId}?peek=1`) : api.poll(`/api/inbox/${waId}`)).then(fresh => {
      // Set from inside the updater below, then acted on after it returns —
      // setData's updater must stay a pure function of (cur, fresh) since
      // React is free to call it more than once, and load() is a side effect
      // (another fetch, another setData) that does not belong in there.
      let overlapMissing = false;
      setData(cur => {
        if (!cur?.messages.length) return fresh;   // nothing on screen to join on to: every message so far may have been refused
        const ids = new Set(cur.messages.map(m => m.id));
        if (!fresh.messages.some(m => ids.has(m.id))) { overlapMissing = true; return cur; }
        const freshById = new Map(fresh.messages.map(m => [m.id, m]));
        // The oldest timestamp this fetch actually covers (messages come back
        // oldest-first). A cur entry at or after it would have been IN `fresh`
        // if it were still visible, so its absence means the server just hid
        // it — VISIBLE excludes an outbound reply the instant a delayed status
        // turns it 'failed'. The DB restamp alone does not reach this screen:
        // what actually fires this refresh is services/ingest.js emitting the
        // 'inbox' socket event for that transition, which is what updates
        // `threads` (app.jsx) and therefore the `lastAt` prop this component
        // watches. A cur entry OLDER than the range is simply outside what
        // this fetch asked for — merges only ever grow `cur.messages` past
        // one page's worth — and must survive being merely absent from it.
        // `<=`, not `<`: Meta timestamps whole seconds, so several messages can
        // share rangeStart and the page's LIMIT can cut between them — one that
        // merely aged out of the newest page then has m.at === rangeStart. The
        // client has no rowid to break that tie, so a tie is kept: a duplicate
        // line heals on reload, an omission is a message the operator never saw.
        const rangeStart = fresh.messages[0]?.at ?? -Infinity;
        const kept = cur.messages.filter(m => m.at <= rangeStart || freshById.has(m.id));
        // Entries already on screen pick up their fresher copy too — a status
        // moving sent → delivered → read on a bubble already rendered — and
        // anything in the fresh page that was not here yet is appended after it.
        const updated = kept.map(m => freshById.get(m.id) || m);
        const merged  = [...updated, ...fresh.messages.filter(m => !ids.has(m.id))];
        return { ...fresh, messages: merged, nextBefore: cur.nextBefore, hasMore: cur.hasMore };
      });
      if (overlapMissing) load();
    }).catch(() => {});
  }, [waId, load]);
  const seen = useRef(lastAt);
  // Reset the watermark on a thread switch rather than let it carry the
  // PREVIOUS conversation's timestamp — otherwise the first render after
  // switching reads that stale mismatch as "something new arrived" and fires
  // a redundant fetch right on top of the one `load()` above already made.
  useEffect(() => { seen.current = lastAt; }, [waId]);
  useEffect(() => { if (lastAt && lastAt !== seen.current) { seen.current = lastAt; refreshNewest(); } }, [lastAt, refreshNewest]);
  // A file that is saved by itself shows the moment it is here: the server pushes the inbox once it has it.
  const fileToCome = data?.messages.some(m => m.media?.unsaved != null);
  useEffect(() => { if (fileToCome) refreshNewest(true); }, [threads, fileToCome, refreshNewest]);
  // Delivered and read are never pushed (one push for each would be a flood), so an open chat looks for them, without marking anything read.
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) refreshNewest(true); }, 30000);
    return () => clearInterval(id);
  }, [refreshNewest]);

  // The cursor for the next page back is the oldest one fetched so far.
  const nextBefore = older.length ? older[0].nextBefore : data?.nextBefore;
  const hasMore    = older.length ? older[0].hasMore    : data?.hasMore;

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    const page = await api.get(`/api/inbox/${waId}?before=${encodeURIComponent(nextBefore)}`)
      .catch(() => null);
    setLoadingMore(false);
    if (page) setOlder(o => [page, ...o]);
  };

  const messages = [...older.flatMap(p => p.messages), ...(data?.messages || [])];

  // Scroll the transcript, not the page — and only when the newest page changes.
  // Jumping to the bottom after loading older messages would undo the thing the
  // operator just asked for.
  useEffect(() => {
    const box = endRef.current?.parentElement;
    if (!box) return;
    const toEnd = () => { box.scrollTop = box.scrollHeight; };
    toEnd();
    // Tailwind makes the styles of what a page shows for the first time a moment after this, and the messages grow with them.
    const grows = new ResizeObserver(toEnd);
    for (const m of box.children) grows.observe(m);
    const enough = setTimeout(() => grows.disconnect(), 1000);
    return () => { clearTimeout(enough); grows.disconnect(); };
  }, [data?.messages?.length, waId]);

  const send = async e => {
    e.preventDefault();
    if (!text.trim()) return;
    setSending(true); setError('');
    const r = await api.post(`/api/inbox/${waId}/reply`, { text }).catch(() => ({ ok: false, error: 'Network error' }));
    setSending(false);
    if (!r.ok) return setError(r.error + (r.hint ? ` — ${r.hint}` : ''));
    setText('');
    load(); loadInbox();
  };

  const markUnread = async () => {
    markedUnread.current = true;
    setMarking(true); setMarkError('');
    const r = await api.post(`/api/inbox/${waId}/unread`).catch(() => ({ ok: false, error: 'Network error' }));
    setMarking(false);
    if (!r.ok) {
      markedUnread.current = false;
      return setMarkError(r.error || 'Could not mark this conversation unread');
    }
    // The fresh list first, so the row is already back under Unread when the
    // conversation closes rather than reappearing a moment later.
    await loadInbox();
    // Only while this conversation is still the one on screen. If another was
    // opened while the request was in flight, the mark stands, and closing
    // THAT one would be the app acting on a click nobody made.
    if (window.location.hash.replace(/^#\/?/, '') === `inbox/${waId}`) go('inbox');
  };

  if (!data) return <Empty icon="◌" title="Loading conversation…" />;

  const msLeft = data.windowClosesAt ? data.windowClosesAt - Date.now() : 0;

  return (
    <div className="flex h-full flex-col">
      {/* Wraps on a narrow pane rather than squeezing the name to nothing:
          beside the back arrow, Mark as unread and the reply-window badge, a
          phone had room for a few pixels of who this conversation is with. A
          wide pane still fits it all on one line. */}
      <div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
        <Button variant="ghost" size="sm" className="md:hidden" onClick={onBack}>←</Button>
        <div className="min-w-[7rem] flex-1">
          <p className="truncate text-sm font-semibold">{data.name}</p>
          <p className="font-mono text-[11px] text-muted-foreground">{idLabel(data.waId, data.username)}</p>
        </div>
        {/* Only where the customer has written in. A thread that only campaign
            sends ever touched is not in the inbox list, so the server refuses
            to mark it (services/inbox.js, REPLIED) — and windowClosesAt is null
            exactly then. The words show only where the pane is wide; this
            header is already tight on a phone, so the envelope and its label
            carry it everywhere else. */}
        {data.windowClosesAt != null && (
          <Button variant="ghost" size="sm" className="shrink-0" disabled={marking} onClick={markUnread}
                  title="Mark as unread" aria-label="Mark as unread">
            ✉<span className="hidden xl:inline">Mark as unread</span>
          </Button>
        )}
        <Badge variant={data.windowOpen ? 'success' : 'outline'}>
          {data.windowOpen ? `Reply window ${countdown(msLeft)}` : data.windowClosesAt == null ? 'Has not written in' : 'Window closed'}
        </Badge>
        <MediaInfo previewHours={data.previewHours} keptDays={data.keptDays} autosave={data.autosave} />
      </div>

      {markError && (
        <p className="border-b border-border px-4 py-2 text-[11px] font-medium text-destructive">{markError}</p>
      )}

      {/* A refused message reached nobody, so it is not in the conversation, and it is not hidden either: the count takes in every one and opens to why. */}
      {data.undelivered > 0 && (
        <details open={messages.length === 0} className="border-b border-border bg-muted/50 px-4 py-2 text-[11px] text-muted-foreground">
          <summary className="cursor-pointer">
            {num(data.undelivered)} message{data.undelivered === 1 ? '' : 's'} to this contact
            {data.undelivered === 1 ? ' was' : ' were'} refused by Meta and never arrived. <strong>See when and why</strong>
          </summary>
          <ul className="mt-2 max-h-56 space-y-3 overflow-y-auto">
            {data.refused.map(r => (
              <li key={r.id}>
                <p><span className="font-medium text-destructive">Not delivered</span> · tried {stampIST(r.at)} · <span className="font-medium text-foreground">{refusalOf(r)}</span></p>
                {r.hint && <p>{hintOf(r)}</p>}
                {r.text && <p dir="auto" className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-2">{r.text}</p>}
              </li>
            ))}
            {data.undelivered > data.refused.length && <li>These are the newest {data.refused.length} of {num(data.undelivered)}.</li>}
          </ul>
        </details>
      )}

      <div className="flex-1 space-y-2 overflow-y-auto bg-muted/30 p-4">
        {/* ponytail: a button, not scroll detection. Prepending to a scrolled
            container without the browser jumping needs scroll anchoring that
            fights React's reconciliation, and "Load earlier" is one line that
            always works. */}
        {hasMore && (
          <div className="flex justify-center pb-1">
            <Button variant="outline" size="sm" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : `Load earlier messages${data.total ? ` (${data.total - messages.length} older)` : ''}`}
            </Button>
          </div>
        )}
        {messages.length === 0 && <Empty icon="✉" title={data.undelivered ? 'No message has reached this person' : 'No messages yet'} />}
        {messages.map((m, i) => (
          <React.Fragment key={m.id}>
          {(i === 0 || dayIST(messages[i - 1].at) !== dayIST(m.at)) && (
            <p className="pt-1 text-center text-[10px] font-medium text-muted-foreground">{dayIST(m.at)}</p>
          )}
          <div className={cn('flex', m.dir === 'out' ? 'justify-end' : 'justify-start')}>
            <div className={cn('max-w-[75%] rounded-lg px-3 py-2 text-sm shadow-sm',
              m.dir === 'out' ? 'bg-primary text-primary-foreground' : 'bg-card text-card-foreground border border-border')}>
              {m.media && <Attachment media={m.media} onSaved={load} previewHours={data.previewHours} autosave={data.autosave} />}
              {/* The operator's own file. No risk verdict and no expiry to show:
                  those belong to inbound bytes, and this one came from here. */}
              {m.outMedia && (
                <p className="flex items-center gap-1.5 text-xs opacity-90">
                  <span>{KIND_ICON[m.outMedia.kind] || '▤'}</span>
                  <span className="min-w-0 truncate font-medium">{m.outMedia.filename}</span>
                  <span className="shrink-0 opacity-70">{mb(m.outMedia.size)}</span>
                </p>
              )}
              {/* A file that went with it which an add-on can still show, such as the PDF of a dispatch. */}
              {m.file && (
                <a href={m.file.href} target="_blank" rel="noreferrer" className="mb-2 flex items-center gap-1.5 text-xs font-medium">
                  <span aria-hidden="true">{KIND_ICON.document}</span>
                  <span className="min-w-0 truncate underline underline-offset-4">Open {m.file.name}</span>
                </a>
              )}
              {/* The note stands in only for a bare "[type]" placeholder; a location, order or notice with content shows the content (B2). */}
              {TYPE_NOTE[m.type] && m.text === `[${m.type}]` ? (
                <div>
                  <p className="text-xs font-medium">{TYPE_NOTE[m.type][0]}</p>
                  <p className="mt-0.5 text-[11px] leading-snug opacity-80">{TYPE_NOTE[m.type][1]}</p>
                </div>
              ) : m.text && m.text !== `[${m.type}]` && (
                <p dir="auto" className="whitespace-pre-wrap break-words">{saidOf(m)}</p>
              )}
              {/* No "Not delivered" on a bubble: a refused message is not in the transcript, the banner above opens to it. */}
              <p className={cn('mt-0.5 text-right text-[10px]', m.dir === 'out' ? 'text-primary-foreground/70' : 'text-muted-foreground')}>
                {m.dir === 'out' ? receiptOf(m) : clockIST(m.at)}
              </p>
            </div>
          </div>
          </React.Fragment>
        ))}
        <div ref={endRef} />
      </div>

      <form onSubmit={send} className="space-y-2 border-t border-border p-4">
        {!data.windowOpen && (
          <p className="text-xs text-muted-foreground">
            WhatsApp only allows free-form replies for 24 hours after a customer writes in.
            {data.windowClosesAt == null
              ? ' This person has not written in, so only an approved template can reach them.'
              : ' That window has closed — only an approved template can reopen the conversation.'}
          </p>
        )}
        {error && <p className="text-xs font-medium text-destructive">{error}</p>}
        {pickerOpen && data.windowOpen && (
          <SendFilePanel waId={waId}
            onSent={() => { setPickerOpen(false); load(); loadInbox(); }}
            onClose={() => setPickerOpen(false)} />
        )}
        <div className="flex gap-2">
          <Button type="button" variant="ghost" disabled={!data.windowOpen || sending}
                  title={data.windowOpen ? 'Send a file' : 'Reply window closed'}
                  onClick={() => setPickerOpen(o => !o)}>📎</Button>
          <Input className="flex-1" dir="auto" placeholder={data.windowOpen ? 'Type a reply…' : 'Reply window closed'}
                 value={text} disabled={!data.windowOpen || sending}
                 onChange={e => setText(e.target.value)} />
          <Button type="submit" disabled={!data.windowOpen || sending || !text.trim()}>
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </form>
    </div>
  );
}

// Global search across every conversation. Debounced because it runs on every
// keystroke and the query is a LIKE scan — cheap, but not free, and there is no
// value in searching a half-typed word.
function SearchResults({ q, onOpen }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (q.trim().length < 2) { setData(null); return; }
    setBusy(true);
    const id = setTimeout(() => {
      api.get(`/api/inbox/search?q=${encodeURIComponent(q)}`)
        .then(setData).catch(() => setData(null)).finally(() => setBusy(false));
    }, 250);
    return () => clearTimeout(id);
  }, [q]);

  if (q.trim().length < 2) return null;
  if (!data) return <p className="p-3 text-xs text-muted-foreground">{busy ? 'Searching…' : 'No results'}</p>;

  const nothing = !data.people.length && !data.messages.length;
  if (nothing) return <p className="p-3 text-xs text-muted-foreground">Nothing matches “{data.query}”.</p>;

  return (
    <div className="divide-y divide-border">
      {data.people.length > 0 && (
        <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">People</div>
      )}
      {data.people.map(p => (
        <button key={p.waId} onClick={() => onOpen(p.waId)}
                className="flex w-full items-center justify-between gap-2 p-3 text-left hover:bg-accent">
          <span className="truncate text-sm font-medium">{p.name}</span>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{idLabel(p.waId, p.username)}</span>
        </button>
      ))}
      {data.morePeople && (
        <p className="px-3 py-2 text-xs text-muted-foreground">More people match. Type more of the name, or the number.</p>
      )}
      {data.messages.length > 0 && (
        <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
          Messages ({data.messages.length})
        </div>
      )}
      {data.messages.map(m => (
        <button key={m.id} onClick={() => onOpen(m.waId)}
                className="block w-full p-3 text-left hover:bg-accent">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-xs font-medium">{m.name}</span>
            <span className="shrink-0 text-[10px] text-muted-foreground">{timeAgo(m.at)}</span>
          </div>
          <p className="truncate text-xs text-muted-foreground">{m.dir === 'out' ? 'You: ' : ''}{relabel(m.text)}</p>
        </button>
      ))}
    </div>
  );
}

function Inbox() {
  const { threads, loadInbox } = useApp();
  const [, full] = useRoute();
  const selected = full.split('/')[1] || null;
  const [q, setQ] = useState('');
  // Which people are listed: everyone a message went to, until another list is chosen. Not in the hash, which is already `inbox/<waId>`, but kept in this browser for the next visit.
  const [show, setShowNow] = useState(() => {
    const kept = localStorage.getItem('wa-inbox-list');
    return ['replied', 'unread'].includes(kept) ? kept : 'everyone';
  });
  const setShow = key => { localStorage.setItem('wa-inbox-list', key); setShowNow(key); };

  useEffect(() => { loadInbox(); }, [loadInbox]);

  const open = waId => { setQ(''); go('inbox/' + waId); };
  const searching = q.trim().length >= 2;

  // Conversations, not messages — the nav badge already counts messages.
  const unreadThreads = threads.filter(t => t.unread > 0).length;
  // The open conversation stays listed until it is left. Opening it is what
  // marks it read (GET /inbox/:waId), so filtering on unread alone would pull
  // the row out from under the operator the moment they clicked it. Picking
  // another conversation, or going back, drops it like any other read one.
  const listed = show === 'unread'
    ? threads.filter(t => t.unread > 0 || t.waId === selected)
    : threads;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-xs text-muted-foreground">
          Everyone a message was sent to and how far the last one got, and everything customers send back.
          The campaign is never changed automatically by a reply.
        </p>
      </div>

      <Card className="overflow-hidden">
        {/* One bounded height for BOTH columns, each scrolling on its own.
            The right pane used to have no height at all, so a long thread
            scrolled the PAGE — the transcript moved, the thread list (capped
            at its own 36rem) did not, and the two panes slid out of
            alignment. min-h-0 on each column is what lets a grid child
            actually shrink to the row height instead of growing to fit. */}
        <div className="grid h-[calc(100dvh-11.5rem)] min-h-[28rem] md:grid-cols-[18rem_1fr] md:divide-x md:divide-border">
          {/* Thread list — hidden on mobile once a conversation is open */}
          <div className={cn('min-h-0 overflow-y-auto', selected && 'hidden md:block')}>
            <div className="sticky top-0 z-10 space-y-2 border-b border-border bg-card p-2">
              <Input value={q} onChange={e => setQ(e.target.value)}
                     placeholder="Search messages and people" className="h-8 text-xs" />
              {/* A search already spans every conversation, read or not, so
                  while one is showing the toggle steps aside instead of
                  quietly hiding results. It comes back as it was left. */}
              <div className="flex flex-wrap gap-1" role="group" aria-label="Show conversations">
                {[['everyone', 'Everyone'], ['replied', 'Replied'], ['unread', `Unread (${num(unreadThreads)})`]].map(([key, label]) => (
                  <Button key={key} size="sm" variant={show === key ? 'default' : 'ghost'}
                          aria-pressed={show === key} disabled={searching} onClick={() => setShow(key)}>
                    {label}
                  </Button>
                ))}
              </div>
            </div>
            {searching
              ? <SearchResults q={q} onOpen={open} />
              : show === 'everyone' ? <EveryoneList selected={selected} open={open} />
              : <ThreadList threads={listed} selected={selected} open={open} unreadOnly={show === 'unread'} />}
          </div>

          {/* Transcript. NOT overflow-y-auto here: Thread pins its own header
              and composer and scrolls only the messages between them, which
              needs this cell to be a fixed-height box, nothing more. */}
          <div className={cn('min-h-0', !selected && 'hidden md:block')}>
            {/* key: one Thread per conversation. Reused across a switch, it
                kept the reply typed for one customer in the box under the
                next one — Send then delivered it to the wrong person — along
                with an open file picker, and showed the previous transcript
                under the new header until the new one loaded. */}
            {selected
              ? <Thread key={selected} waId={selected} onBack={() => go('inbox')} />
              : <Empty icon="←" title="Pick a conversation">Choose someone on the left to read the thread and reply.</Empty>}
          </div>
        </div>
      </Card>
    </div>
  );
}

function ThreadList({ threads, selected, open, unreadOnly }) {
  return (
    <div className="divide-y divide-border">
            {/* Not the webhook advice below: under Unread an empty list means
                everything has been read, not that nothing ever arrived. */}
            {threads.length === 0 && unreadOnly ? (
              <Empty icon="✓" title="No unread conversations">You're all caught up.</Empty>
            ) : threads.length === 0 ? (
              <Empty icon="✉" title="No conversations yet">
                When someone replies to a campaign message it appears here. Make sure the
                <span className="font-mono"> messages </span> webhook field is subscribed in the Meta App Dashboard —
                a reply that arrives while it is not subscribed is lost for good.
              </Empty>
            ) : threads.map(t => <ThreadRow key={t.waId} t={t} selected={selected} open={open} />)}
    </div>
  );
}

// One person in a list. A row of Everyone has `out`, how our last message to them stands, and shows the number too: one customer can have several.
function ThreadRow({ t, selected, open }) {
  const [word, dot, means] = REACH[t.out?.status] || [];
  // A refused message is in no preview, so where it is the newest thing its reason stands in that place.
  const why = t.out?.refused && t.out.at === t.lastAt ? refusalOf(t.out.refused) : null;
  return (
    <button onClick={() => open(t.waId)}
      className={cn('flex w-full items-start gap-2 p-3 text-left transition-colors hover:bg-accent',
        selected === t.waId && 'bg-accent')}>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="truncate text-sm font-medium">{t.name}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">{timeAgo(t.lastAt)}</span>
        </div>
        {'out' in t && (
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[10px] text-muted-foreground">{idLabel(t.waId, t.username)}</span>
            {word && (
              <span title={means} className={cn('flex shrink-0 items-center gap-1 text-[11px]', t.out.status === 'failed' && 'font-medium text-destructive')}>
                <span className={cn('h-1.5 w-1.5 rounded-full', dot)} />{word}
              </span>
            )}
          </div>
        )}
        <p className="truncate text-xs text-muted-foreground">{why || <>{t.lastDir === 'out' ? 'You: ' : ''}{relabel(t.preview)}</>}</p>
      </div>
      {t.unread > 0 && <Badge variant="destructive">{t.unread}</Badge>}
    </button>
  );
}

// Everyone a message went to, also who never replied. Asked for by this screen alone, a page at a time: the push carries only who wrote in (services/inbox.js, everyone).
function EveryoneList({ selected, open }) {
  const { threads } = useApp();
  const [list, setList] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const shown = useRef(0);
  shown.current = list?.people.length || 0;

  // As many as are on screen, so that what became of each is fresh; the server gives at most 200 at once.
  const look = useCallback(ask => ask(`/api/inbox/everyone?limit=${Math.max(shown.current, 50)}`).then(fresh => {
    if (!fresh.people) throw new Error(fresh.error);
    setError('');
    setList(cur => lookedAgain(cur, fresh));
  }).catch(() => setError('The list could not be loaded. It is tried again every half minute.')), []);
  useEffect(() => {
    look(api.get);
    const id = setInterval(() => { if (!document.hidden) look(api.poll); }, 30000);
    return () => clearInterval(id);
  }, [look]);

  // A push says that something changed; one look two seconds later answers a whole burst of them.
  const due = useRef(null);
  useEffect(() => {
    if (!shown.current || due.current) return;
    due.current = setTimeout(() => { due.current = null; look(api.poll); }, 2000);
  }, [threads, look]);
  useEffect(() => () => clearTimeout(due.current), []);

  const more = async () => {
    const before = list.nextBefore;
    setBusy(true);
    const page = await api.get(`/api/inbox/everyone?before=${encodeURIComponent(before)}`).catch(() => null);
    setBusy(false);
    if (!page?.people) return setError('No more could be loaded. Try again in a moment.');
    setError('');
    // Not when the list started over in the meantime: this page no longer joins on to it.
    setList(cur => (cur.nextBefore !== before ? cur
      : { ...page, people: [...cur.people, ...page.people.filter(p => !cur.people.some(c => c.waId === p.waId))] }));
  };

  const people = list ? list.people.length + list.left : 0;   // those further down too, not loaded yet
  return (
    <div className="divide-y divide-border">
      {people > 0 && <p className="px-3 py-2 text-[11px] text-muted-foreground">{num(people)} {people === 1 ? 'person' : 'people'}, the newest message first</p>}
      {error && <p className="p-3 text-xs font-medium text-destructive">{error}</p>}
      {!list && !error && <p className="p-3 text-xs text-muted-foreground">Loading…</p>}
      {list?.people.length === 0 && (
        <Empty icon="✉" title="No messages yet">Everyone a message is sent to appears here, with how far it got, also when they never reply.</Empty>
      )}
      {list?.people.map(t => <ThreadRow key={t.waId} t={t} selected={selected} open={open} />)}
      {list?.left > 0 && (
        <div className="flex justify-center p-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={more}>{busy ? 'Loading…' : `Show more (${num(list.left)} left)`}</Button>
        </div>
      )}
    </div>
  );
}
