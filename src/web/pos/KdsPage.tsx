import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ApiError, errorText, get, post, put } from '../api.ts';
import { Banner, EmptyState, Field, Icon, Loading } from '../components/ui.tsx';
import { placeOf } from '../../shared/place.ts';
import { usePos } from './session.tsx';

/** Kitchen display screen (docs/v2-spec.md section 5.3). */

type Status = 'new' | 'preparing' | 'ready' | 'served';
interface Station {
  code: string;
  name: string;
  lateMinutes: number;
}
interface Ticket {
  id: string;
  kind: 'new' | 'cancel';
  number: number;
  table: string;
  staff: string;
  createdAt: string;
  status: Status;
  ageSeconds: number;
  late: boolean;
  lateMinutes: number;
  reason: string | null;
  lines: { qty: number; name: string; variant: string | null; addons: string[]; note: string; cancelled: boolean }[];
}
interface Board {
  station: Station;
  stations: Station[];
  now: string;
  tickets: Ticket[];
}

const COLUMNS: { status: Exclude<Status, 'served'>; title: string; icon: string }[] = [
  { status: 'new', title: 'New', icon: 'fiber_new' },
  { status: 'preparing', title: 'Preparing', icon: 'skillet' },
  { status: 'ready', title: 'Ready', icon: 'room_service' },
];
const ACTION: Record<Exclude<Status, 'served'>, string> = { new: 'Start', preparing: 'Mark ready', ready: 'Mark served' };
const SOUND_KEY = 'tableos.kds.sound';
export const POLL_MS = 5000;

const mmss = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const istTime = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });

/** A short two-note chime made in the browser, so no audio file is needed. */
function chime(ctx: AudioContext) {
  const t = ctx.currentTime;
  for (const [i, f] of [880, 1320].entries()) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + i * 0.18);
    g.gain.exponentialRampToValueAtTime(0.3, t + i * 0.18 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.18 + 0.16);
    o.connect(g).connect(ctx.destination);
    o.start(t + i * 0.18);
    o.stop(t + i * 0.18 + 0.17);
  }
}

/** Board for one station: live over Server-Sent Events, with a 5-second refresh while the stream is down. */
function useBoard(station: string | null) {
  const [board, setBoard] = useState<Board | null>(null);
  const [receivedAt, setReceivedAt] = useState(() => Date.now());
  const [live, setLive] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [error, setError] = useState('');
  const stationRef = useRef(station);
  stationRef.current = station;

  const apply = useCallback((b: Board) => {
    setBoard(b);
    setReceivedAt(Date.now());
    setError('');
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await get<Board>(`/api/kds/board${stationRef.current ? `?station=${encodeURIComponent(stationRef.current)}` : ''}`));
    } catch (e) {
      setError(errorText(e, 'Could not load the board.'));
    }
  }, [apply]);

  useEffect(() => {
    let es: EventSource | null = null;
    let poll: number | undefined;
    let retry: number | undefined;
    let stopped = false;
    const open = () => {
      if (stopped) return;
      es = new EventSource(`/api/kds/stream${station ? `?station=${encodeURIComponent(station)}` : ''}`, { withCredentials: true });
      es.addEventListener('board', (ev) => {
        setLive('live');
        window.clearInterval(poll);
        poll = undefined;
        apply(JSON.parse((ev as MessageEvent).data));
      });
      es.onerror = () => {
        es?.close();
        setLive('reconnecting');
        void refresh();
        if (!poll) poll = window.setInterval(() => void refresh(), POLL_MS);
        retry = window.setTimeout(open, POLL_MS);
      };
    };
    setLive('connecting');
    void refresh();
    open();
    return () => {
      stopped = true;
      es?.close();
      window.clearInterval(poll);
      window.clearTimeout(retry);
    };
  }, [station, apply, refresh]);

  return { board, receivedAt, live, error, refresh, setError };
}

export function KdsPage() {
  const { me, can, askPin } = usePos();
  const [params, setParams] = useSearchParams();
  const station = params.get('station');
  const { board, receivedAt, live, error, refresh, setError } = useBoard(can('kds.use') ? station : '__none__');
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [sound, setSound] = useState(() => (typeof localStorage !== 'undefined' ? localStorage.getItem(SOUND_KEY) : null) === 'on');
  const [needsTap, setNeedsTap] = useState(sound);
  const [column, setColumn] = useState<Exclude<Status, 'served'>>('new');
  const audio = useRef<AudioContext | null>(null);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // A new KOT on the board plays the chime (only once sound was turned on with a tap).
  useEffect(() => {
    if (!board) return;
    const ids = new Set(board.tickets.map((t) => t.id));
    if (seen.current && sound && audio.current) {
      if ([...ids].some((id) => !seen.current!.has(id))) chime(audio.current);
    }
    seen.current = ids;
  }, [board, sound]);
  useEffect(() => {
    seen.current = null;
  }, [station]);

  const enableSound = () => {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (Ctx) {
      audio.current ??= new Ctx();
      void audio.current.resume();
      chime(audio.current);
    }
    localStorage.setItem(SOUND_KEY, 'on');
    setSound(true);
    setNeedsTap(false);
  };
  const mute = () => {
    localStorage.setItem(SOUND_KEY, 'off');
    setSound(false);
  };

  async function move(t: Ticket, undo = false) {
    setBusy(t.id);
    try {
      const r = await post<{ message: string }>(`/api/kds/tickets/${t.id}/${undo ? 'undo' : 'advance'}`, { from: t.status });
      setNote(r.message);
    } catch (e) {
      setError(errorText(e, 'That tap did not save.'));
      setNote('');
      if (e instanceof ApiError && e.status === 409) setError(e.message);
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  if (!can('kds.use')) {
    return (
      <div className="kds-page">
        <Banner kind="error">Only kitchen staff, managers and the owner can use the kitchen display.</Banner>
        <div className="actions">
          <button type="button" className="btn" onClick={askPin}>Switch user</button>
          <Link className="btn" to="/tables">Back to tables</Link>
        </div>
      </div>
    );
  }

  const elapsed = (now - receivedAt) / 1000;
  const age = (t: Ticket) => t.ageSeconds + Math.max(0, elapsed);
  const isLate = (t: Ticket) => t.kind === 'new' && (t.status === 'new' || t.status === 'preparing') && age(t) >= t.lateMinutes * 60;
  const tickets = board?.tickets ?? [];
  const inColumn = (s: Status) => tickets.filter((t) => t.status === s);
  const clock = board ? new Date(Date.parse(board.now) + elapsed * 1000).toISOString() : null;

  return (
    <div className="kds-page">
      <header className="kds-top">
        <h1 className="kds-title">
          <Icon name="soup_kitchen" /> Kitchen display
        </h1>
        <nav className="tabs kds-stations" aria-label="Stations">
          {(board?.stations ?? []).map((s) => (
            <button
              key={s.code}
              type="button"
              className="btn small"
              aria-pressed={board?.station.code === s.code}
              onClick={() => setParams(s.code === board?.stations[0]?.code ? {} : { station: s.code })}
            >
              {s.name}
            </button>
          ))}
        </nav>
        <span className="kds-meta">
          <span className={`chip ${live === 'live' ? 'free' : 'busy'}`} role="status">
            <Icon name={live === 'live' ? 'sensors' : 'sync_problem'} />
            {live === 'live' ? 'Live' : live === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
          {clock ? <span className="kds-clock">{istTime(clock)}</span> : null}
        </span>
        <span className="actions kds-actions">
          {sound && !needsTap ? (
            <button type="button" className="btn small" onClick={mute}>
              <Icon name="volume_off" /> Mute
            </button>
          ) : (
            <button type="button" className="btn small primary" onClick={enableSound}>
              <Icon name="volume_up" /> Turn on sound
            </button>
          )}
          {can('menu.manage') && me?.app !== 'hub' ? (
            <Link className="btn small" to="/kds/stations">
              <Icon name="tune" /> Stations
            </Link>
          ) : null}
          {can('orders.take') ? (
            <Link className="btn small" to="/tables">
              <Icon name="table_restaurant" /> Tables
            </Link>
          ) : null}
          <button type="button" className="btn small" onClick={askPin}>
            <Icon name="person" /> {me?.staff?.name ?? 'Switch user'}
          </button>
        </span>
      </header>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note && !error ? (
        <p className="sr-only" role="status">
          {note}
        </p>
      ) : null}
      {!board && !error ? <Loading label="Loading the board…" /> : null}
      {board ? (
        <>
          <div className="tabs kds-switch" role="tablist" aria-label="Board columns">
            {COLUMNS.map((c) => (
              <button
                key={c.status}
                type="button"
                role="tab"
                className="btn small"
                aria-selected={column === c.status}
                onClick={() => setColumn(c.status)}
              >
                {c.title} ({inColumn(c.status).length})
              </button>
            ))}
          </div>
          <div className="kds-board">
            {COLUMNS.map((c) => (
              <section key={c.status} className={`kds-col${column === c.status ? ' on' : ''}`} aria-labelledby={`kds-col-${c.status}`}>
                <h2 id={`kds-col-${c.status}`} className="kds-col-title">
                  <Icon name={c.icon} /> {c.title} <span className="muted">({inColumn(c.status).length})</span>
                </h2>
                {inColumn(c.status).length === 0 ? <EmptyState icon={c.icon}>Nothing {c.title.toLowerCase()}.</EmptyState> : null}
                {inColumn(c.status).map((t) => (
                  <TicketCard key={t.id} t={t} age={age(t)} late={isLate(t)} busy={busy === t.id} onTap={() => void move(t)} onUndo={() => void move(t, true)} />
                ))}
              </section>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function TicketCard({ t, age, late, busy, onTap, onUndo }: { t: Ticket; age: number; late: boolean; busy: boolean; onTap: () => void; onUndo: () => void }) {
  const cancel = t.kind === 'cancel';
  const label = cancel ? `Got it: clear cancel ticket ${t.number}` : `${ACTION[t.status as Exclude<Status, 'served'>]} KOT ${t.number}`;
  return (
    <article className={`card kds-card${late ? ' late' : ''}${cancel ? ' cancel' : ''}`} data-testid="kds-ticket" data-number={t.number}>
      <div className="kds-tap">
        <span className="kds-head">
          <strong className="kds-no">{cancel ? `Cancel ${t.number}` : `KOT ${t.number}`}</strong>
          <strong>{placeOf(t.table)}</strong>
          <span className={`kds-timer${late ? ' late' : ''}`} aria-label={`Waiting ${Math.floor(age / 60)} minutes`}>
            <Icon name="timer" /> {mmss(age)}
          </span>
        </span>
        <span className="kds-sub muted">
          {istTime(t.createdAt)} · {t.staff || 'Staff'}
          {late ? (
            <span className="chip late-chip">
              <Icon name="alarm" /> Late
            </span>
          ) : null}
        </span>
        {cancel ? (
          <span className="chip busy">
            <Icon name="cancel" /> Cancel{t.reason ? `: ${t.reason}` : ''}
          </span>
        ) : null}
        <ul className="kds-lines">
          {t.lines.map((l, i) => (
            <li key={i} className={l.cancelled ? 'gone' : ''}>
              <span className="kds-qty">{l.qty} ×</span> {l.name}
              {l.variant ? ` (${l.variant})` : ''}
              {l.addons.length ? <span className="muted"> + {l.addons.join(', ')}</span> : null}
              {l.cancelled ? <span className="sr-only"> (cancelled)</span> : null}
              {l.note ? (
                <span className="kds-note">
                  <Icon name="sticky_note_2" /> {l.note}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
        {/* The whole card is the tap target: this button stretches over it (see .kds-next::after). */}
        <button type="button" className="kds-next" onClick={onTap} disabled={busy} aria-label={label}>
          <Icon name={cancel ? 'done' : t.status === 'ready' ? 'done_all' : 'arrow_forward'} /> {cancel ? 'Got it' : ACTION[t.status as Exclude<Status, 'served'>]}
        </button>
      </div>
      {!cancel && (t.status === 'preparing' || t.status === 'ready') ? (
        <button type="button" className="btn small kds-undo" onClick={onUndo} disabled={busy} aria-label={`Undo KOT ${t.number}`}>
          <Icon name="undo" /> Undo
        </button>
      ) : null}
    </article>
  );
}

interface Settings {
  stations: Station[];
  categories: { id: string; name: string; station: string; chain: boolean }[];
}

/** Owner: the outlet's stations and which station each menu category sends to. */
export function KdsStationsPage() {
  const { can, me } = usePos();
  const [s, setS] = useState<Settings | null>(null);
  const [rows, setRows] = useState<Station[]>([]);
  const [error, setError] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await get<Settings>('/api/kds/stations');
      setS(r);
      setRows(r.stations);
    } catch (e) {
      setError(errorText(e, 'Could not load stations.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!can('menu.manage')) return <div className="kds-page"><Banner kind="error">Only the owner can change stations.</Banner></div>;

  async function save() {
    setError('');
    setFields({});
    try {
      const r = await put<{ message: string }>('/api/kds/stations', { stations: rows });
      setNote(r.message);
      await load();
    } catch (e) {
      if (e instanceof ApiError) setFields(e.fields);
      setError(errorText(e, 'Could not save stations.'));
    }
  }
  async function setStation(id: string, station: string) {
    setError('');
    try {
      const r = await put<{ message: string }>(`/api/kds/categories/${id}/station`, { station });
      setNote(r.message);
      await load();
    } catch (e) {
      setError(errorText(e, 'Could not change the station.'));
    }
  }

  return (
    <div className="kds-page stack">
      <header className="kds-top">
        <h1 className="kds-title">
          <Icon name="tune" /> Kitchen stations
        </h1>
        <Link className="btn small" to="/kds">
          <Icon name="arrow_back" /> Back to the board
        </Link>
      </header>
      {me?.app === 'hub' ? <Banner kind="warn">Stations are changed in the browser POS while online.</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {!s && !error ? <Loading label="Loading stations…" /> : null}
      {s ? (
        <>
          <section className="card pad stack" aria-labelledby="stations-title">
            <h2 id="stations-title" style={{ margin: 0, fontSize: 'var(--fs-lg)' }}>Stations</h2>
            <p className="muted" style={{ margin: 0 }}>A ticket turns Late when it waits longer than the station's target. Kitchen always stays.</p>
            {rows.map((r, i) => (
              <div key={i} className="actions" style={{ alignItems: 'flex-end' }}>
                <Field label="Name" value={r.name} maxLength={30} error={fields[`stations.${i}.name`]} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <Field label="Code" value={r.code} maxLength={12} disabled={r.code === 'kitchen' && s.stations.some((x) => x.code === 'kitchen')} hint="Small letters, such as bar" error={fields[`stations.${i}.code`]} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, code: e.target.value.toLowerCase() } : x)))} />
                <Field label="Late after (minutes)" type="number" inputMode="numeric" min={1} max={120} value={r.lateMinutes} error={fields[`stations.${i}.lateMinutes`]} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, lateMinutes: Number(e.target.value) } : x)))} />
                {r.code !== 'kitchen' ? (
                  <button type="button" className="btn danger" onClick={() => setRows(rows.filter((_x, j) => j !== i))} aria-label={`Remove ${r.name || 'station'}`}>
                    <Icon name="delete" /> Remove
                  </button>
                ) : null}
              </div>
            ))}
            <div className="actions">
              <button type="button" className="btn" onClick={() => setRows([...rows, { code: '', name: '', lateMinutes: 15 }])} disabled={rows.length >= 8}>
                <Icon name="add" /> Add station
              </button>
              <button type="button" className="btn primary" onClick={() => void save()}>
                <Icon name="save" /> Save stations
              </button>
            </div>
          </section>
          <section className="card pad scroll-x" aria-labelledby="cat-title" tabIndex={0}>
            <h2 id="cat-title" style={{ marginTop: 0, fontSize: 'var(--fs-lg)' }}>Where each category goes</h2>
            {s.categories.length === 0 ? <EmptyState icon="restaurant_menu">No menu categories yet. Add them on the Menu screen.</EmptyState> : null}
            <table className="tbl">
              <thead>
                <tr>
                  <th>Category</th>
                  <th>Station</th>
                </tr>
              </thead>
              <tbody>
                {s.categories.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <label htmlFor={`cat-${c.id}`}>{c.name}</label>
                      {c.chain ? <span className="chip neutral" style={{ marginLeft: 8 }}>All outlets</span> : null}
                    </td>
                    <td>
                      <select id={`cat-${c.id}`} value={c.station} onChange={(e) => void setStation(c.id, e.target.value)}>
                        {s.stations.map((st) => (
                          <option key={st.code} value={st.code}>{st.name}</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      ) : null}
    </div>
  );
}
