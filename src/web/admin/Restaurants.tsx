import { RestaurantChecks, RestaurantData } from './DataPages.tsx';
import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, NavLink, useNavigate, useParams, useSearchParams } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, get, post, type Me, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';

interface ChecklistRow {
  key: string;
  label: string;
  done: boolean;
}
export type Health = 'healthy' | 'attention' | 'offline' | 'not_live' | 'suspended';
type PrinterState = 'ok' | 'failed' | 'not_tested';
interface Restaurant {
  id: string;
  name: string;
  address: string;
  gstin: string;
  fssai: string;
  outletCode: string;
  outletCodes?: string[];
  status: 'active' | 'suspended';
  ownerEmail: string | null;
  ownerJoined: boolean;
  checklist: ChecklistRow[];
  progress: string;
  health: Health;
  lastHeartbeatAt: string | null;
  ordersToday: number;
  salesTodayPaise: number;
  printer: PrinterState;
  errors24h: number;
}
interface Totals {
  restaurants: number;
  liveNow: number;
  ordersToday: number;
  salesTodayPaise: number;
  needAttention: number;
}
interface Invite {
  inviteLink: string;
  emailNote: string;
  message: string;
}

const message = errorText;

// ---------- the signed-in admin ----------
export interface AdminMe {
  id: string;
  email: string;
  role: 'super_admin' | 'support';
  roleName: string;
}
const AdminContext = createContext<AdminMe | null>(null);
export const useAdmin = () => useContext(AdminContext);
export const isSuper = (a: AdminMe | null) => a?.role === 'super_admin';

/** Control center pages need a signed-in admin whose account is on; others go to the admin sign-in. */
export function AdminGate({ children }: { children: ReactNode }) {
  const nav = useNavigate();
  const [me, setMe] = useState<AdminMe | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    get<Me>('/api/me')
      .then(async (m) => {
        if (m.kind !== 'user' || m.role !== 'admin') return nav('/admin/login', { replace: true });
        try {
          setMe(await get<AdminMe>('/api/admin/me'));
        } catch (e) {
          setError(message(e, 'Could not open the control center.'));
        }
      })
      .catch(() => nav('/admin/login', { replace: true }));
  }, [nav]);
  if (error) {
    return (
      <div className="stack">
        <Banner kind="error">{error}</Banner>
        <div>
          <button className="btn" onClick={signOut}>
            <Icon name="logout" />
            Sign out
          </button>
        </div>
      </div>
    );
  }
  return me ? <AdminContext.Provider value={me}>{children}</AdminContext.Provider> : <Loading />;
}

/** Control center links: restaurants, and for super admins the admin list and audit log. */
export function AdminNav() {
  const me = useAdmin();
  return (
    <nav className="admin-nav row" aria-label="Control center">
      <div className="actions">
        <NavLink className="btn small" to="/restaurants" end>
          <Icon name="storefront" />
          Restaurants
        </NavLink>
        <NavLink className="btn small" to="/admin/backups">
          <Icon name="backup" />
          Backups
        </NavLink>
        <NavLink className="btn small" to="/admin/health">
          <Icon name="monitor_heart" />
          DB health
        </NavLink>
        {isSuper(me) ? (
          <>
            <NavLink className="btn small" to="/admin/admins">
              <Icon name="admin_panel_settings" />
              Admins
            </NavLink>
            <NavLink className="btn small" to="/admin/audit">
              <Icon name="history" />
              Audit log
            </NavLink>
          </>
        ) : null}
      </div>
      <div className="actions admin-who">
        <span className="muted">{me?.email}</span>
        <span className="chip neutral">
          <Icon name={isSuper(me) ? 'shield_person' : 'support_agent'} />
          {me?.roleName}
        </span>
        <button className="btn small" onClick={signOut}>
          <Icon name="logout" />
          Sign out
        </button>
      </div>
    </nav>
  );
}

function StatusChip({ status }: { status: Restaurant['status'] }) {
  return status === 'active' ? (
    <span className="chip free">
      <Icon name="check_circle" />
      Active
    </span>
  ) : (
    <span className="chip busy">
      <Icon name="block" />
      Suspended
    </span>
  );
}

const HEALTH: Record<Health, [string, string, string]> = {
  healthy: ['Healthy', 'check_circle', 'free'],
  attention: ['Attention', 'warning', 'billed'],
  offline: ['Offline', 'cloud_off', 'busy'],
  not_live: ['Not live', 'schedule', 'neutral'],
  suspended: ['Suspended', 'block', 'busy'],
};
export const HEALTH_OPTIONS = Object.entries(HEALTH).map(([value, [label]]) => ({ value: value as Health, label }));

export function HealthChip({ health }: { health: Health }) {
  const [label, icon, tint] = HEALTH[health];
  return (
    <span className={`chip ${tint}`}>
      <Icon name={icon} />
      {label}
    </span>
  );
}

const PRINTER: Record<PrinterState, [string, string]> = { ok: ['OK', 'print'], failed: ['Failed', 'print_disabled'], not_tested: ['Not tested', 'help'] };
function PrinterText({ state }: { state: PrinterState }) {
  const [label, icon] = PRINTER[state];
  return (
    <span className={state === 'failed' ? 'text-danger' : undefined}>
      <Icon name={icon} /> {label}
    </span>
  );
}

/** "Never", "just now", "3 min ago", "2 h ago", "4 days ago". */
export function ago(iso: string | null, now = Date.now()) {
  if (!iso) return 'Never';
  const mins = Math.floor((now - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

export const istTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function InviteResult({ invite }: { invite: Invite }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(invite.inviteLink);
      setCopied(true);
    } catch {
      setCopied(false);
      (document.getElementById('invite-link') as HTMLInputElement | null)?.select();
    }
  }
  return (
    <section className="card pad stack" aria-label="Invite link">
      <Banner kind="ok">{invite.message}</Banner>
      <div className="field">
        <label htmlFor="invite-link">Owner invite link (valid 7 days)</label>
        <input id="invite-link" readOnly value={invite.inviteLink} onFocus={(e) => e.target.select()} />
      </div>
      <div className="actions">
        <button className="btn primary" onClick={copy}>
          <Icon name="content_copy" />
          Copy invite link
        </button>
        {copied ? <span className="muted" role="status">Copied.</span> : null}
      </div>
      <Banner kind={invite.emailNote.startsWith('Email is not set up') ? 'warn' : 'ok'}>{invite.emailNote}</Banner>
    </section>
  );
}

async function signOut() {
  await post('/api/auth/sign-out').catch(() => {});
  window.location.assign('/admin/login');
}


function suggestCode(name: string) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w[0]).join('');
  return (initials.length >= 2 ? initials : words.join('')).slice(0, 4);
}

function AddRestaurant({ onCancel, onCreated }: { onCancel: () => void; onCreated: (i: Invite) => Promise<void> }) {
  const [f, setF] = useState({ name: '', address: '', gstin: '', fssai: '', ownerEmail: '', outletCode: '' });
  const [existingOwner, setExistingOwner] = useState(false);
  const [codeTouched, setCodeTouched] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => {
    const v = e.target.value;
    setF((old) => ({ ...old, [k]: v, ...(k === 'name' && !codeTouched ? { outletCode: suggestCode(v) } : {}) }));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onCreated(await post<Invite>('/api/admin/restaurants', { ...f, existingOwner }));
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else if (err instanceof ApiError && err.code === 'outlet_code_taken') setFields({ outletCode: err.message });
      else if (err instanceof ApiError && err.code === 'gstin_taken') setFields({ gstin: err.message });
      else if (err instanceof ApiError && err.code === 'email_taken') setFields({ ownerEmail: err.message });
      else setError(message(err, 'Could not create the restaurant.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Add restaurant" noValidate>
      <b>Add restaurant</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Name" value={f.name} onChange={set('name')} error={fields.name} autoFocus />
        <Field label="Address" value={f.address} onChange={set('address')} error={fields.address} />
        <Field label="GSTIN" value={f.gstin} onChange={set('gstin')} error={fields.gstin} maxLength={15} autoCapitalize="characters" />
        <Field label="FSSAI number" inputMode="numeric" value={f.fssai} onChange={set('fssai')} error={fields.fssai} maxLength={14} />
        <Field label="Owner email" type="email" value={f.ownerEmail} onChange={set('ownerEmail')} error={fields.ownerEmail} />
        <Field
          label="Outlet code"
          value={f.outletCode}
          maxLength={4}
          onChange={(e) => {
            setCodeTouched(true);
            set('outletCode')(e);
          }}
          error={fields.outletCode}
          hint="1 to 4 capital letters or digits. Table codes start with it, like DEMO-T1."
        />
      </div>
      <label className="radio">
        <input type="checkbox" checked={existingOwner} onChange={(e) => setExistingOwner(e.target.checked)} /> Owner already uses TableOS (add this restaurant to their account)
      </label>
      <div className="actions">
        <button className="btn primary" type="submit" disabled={busy}>Create</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

const SORTS = [
  ['name', 'Name'],
  ['heartbeat', 'Last heartbeat'],
  ['orders', 'Orders today'],
  ['sales', 'Sales today'],
  ['errors', 'Errors (24 h)'],
  ['created', 'Created'],
] as const;

export function RestaurantsPage() {
  const me = useAdmin();
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<Restaurant[] | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<Invite | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState(params.get('q') ?? '');
  const query = params.toString();

  const load = useCallback(async () => {
    try {
      const out = await get<{ restaurants: Restaurant[]; totals: Totals }>(`/api/admin/restaurants${query ? `?${query}` : ''}`);
      setRows(out.restaurants);
      setTotals(out.totals);
      setError('');
    } catch (e) {
      setError(message(e, 'Could not load restaurants.'));
    }
  }, [query]);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  }
  // Search as you type, after a short pause.
  useEffect(() => {
    if ((params.get('q') ?? '') === search.trim()) return;
    const t = window.setTimeout(() => setParam('q', search.trim()), 300);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const shown = rows ?? [];
  const toggle = (id: string) =>
    setSelected((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allShown = shown.length > 0 && shown.every((r) => selected.has(r.id));
  const superAdmin = isSuper(me);

  return (
    <div className="stack">
      <AdminNav />
      <div className="row toolbar">
        <h1 className="page-title">Restaurants</h1>
        {superAdmin ? (
          <div className="actions">
            <button className="btn primary" onClick={() => { setAdding(!adding); setCreated(null); }}>
              <Icon name="add" />
              Add restaurant
            </button>
          </div>
        ) : null}
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {created ? <InviteResult invite={created} /> : null}
      {adding ? (
        <AddRestaurant
          onCancel={() => setAdding(false)}
          onCreated={async (inv) => {
            setAdding(false);
            setCreated(inv);
            await load();
          }}
        />
      ) : null}
      {totals ? (
        <section className="kpis" aria-label="Today across all restaurants">
          <Kpi label="Restaurants" value={String(totals.restaurants)} />
          <Kpi label="Live now" value={String(totals.liveNow)} />
          <Kpi label="Orders today" value={String(totals.ordersToday)} />
          <Kpi label="Need attention" value={String(totals.needAttention)} />
          <Kpi label="Sales today" value={formatPaise(totals.salesTodayPaise)} wide />
        </section>
      ) : null}
      <section className="card pad filters" aria-label="Search and filter">
        <div className="field grow">
          <label htmlFor="cc-search">Search restaurants</label>
          <input id="cc-search" type="search" value={search} maxLength={100} placeholder="Name, outlet code, GSTIN or owner email" onChange={(e) => setSearch(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="cc-status">Status</label>
          <select id="cc-status" value={params.get('status') ?? ''} onChange={(e) => setParam('status', e.target.value)}>
            <option value="">All</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="cc-health">Health</label>
          <select id="cc-health" value={params.get('health') ?? ''} onChange={(e) => setParam('health', e.target.value)}>
            <option value="">Any</option>
            {HEALTH_OPTIONS.map((h) => (
              <option key={h.value} value={h.value}>{h.label}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cc-sort">Sort by</label>
          <select id="cc-sort" value={params.get('sort') ?? 'name'} onChange={(e) => setParam('sort', e.target.value === 'name' ? '' : e.target.value)}>
            {SORTS.map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cc-dir">Order</label>
          <select id="cc-dir" value={params.get('dir') ?? ((params.get('sort') ?? 'name') === 'name' ? 'asc' : 'desc')} onChange={(e) => setParam('dir', e.target.value)}>
            <option value="asc">Ascending</option>
            <option value="desc">Descending</option>
          </select>
        </div>
      </section>
      {superAdmin && selected.size ? (
        <BulkBar
          ids={[...selected]}
          onDone={async (msg) => {
            setNote(msg);
            setSelected(new Set());
            await load();
          }}
          onClear={() => setSelected(new Set())}
        />
      ) : null}
      {rows === null && !error ? (
        <Loading label="Loading restaurants…" />
      ) : (
        <section className="card menu-cat" tabIndex={0} aria-label="Restaurant list">
          <table className="tbl cc-table">
            <thead>
              <tr>
                {superAdmin ? (
                  <th className="sel">
                    <input type="checkbox" aria-label="Select all shown" checked={allShown} onChange={() => setSelected(allShown ? new Set() : new Set(shown.map((r) => r.id)))} />
                  </th>
                ) : null}
                <th>Restaurant</th>
                <th className="hide-sm">Code</th>
                <th className="hide-sm">Status</th>
                <th>Health</th>
                <th className="hide-sm">Last heartbeat</th>
                <th className="hide-sm num">Orders today</th>
                <th className="hide-sm num">Sales today</th>
                <th className="hide-sm">Printer</th>
                <th className="hide-sm num">Errors (24 h)</th>
                <th className="hide-sm">Onboarding</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id}>
                  {superAdmin ? (
                    <td className="sel">
                      <input type="checkbox" aria-label={`Select ${r.name}`} checked={selected.has(r.id)} onChange={() => toggle(r.id)} />
                    </td>
                  ) : null}
                  <td>
                    <Link to={`/restaurants/${r.id}`}>{r.name}</Link>
                    <span className="show-sm muted">
                      {' '}
                      · {(r.outletCodes ?? [r.outletCode]).join(', ')} · {ago(r.lastHeartbeatAt)} · {formatPaise(r.salesTodayPaise)} today
                    </span>
                  </td>
                  <td className="hide-sm">{(r.outletCodes ?? [r.outletCode]).join(', ')}</td>
                  <td className="hide-sm">
                    <StatusChip status={r.status} />
                  </td>
                  <td>
                    <HealthChip health={r.health} />
                  </td>
                  <td className="hide-sm">{ago(r.lastHeartbeatAt)}</td>
                  <td className="hide-sm num">{r.ordersToday}</td>
                  <td className="hide-sm num money">{formatPaise(r.salesTodayPaise)}</td>
                  <td className="hide-sm">
                    <PrinterText state={r.printer} />
                  </td>
                  <td className="hide-sm num">{r.errors24h}</td>
                  <td className="hide-sm">{r.progress}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!shown.length && !error ? (
            <p className="muted">{query ? 'No restaurants match. Clear the search or filters.' : 'No restaurants yet. Add the first one.'}</p>
          ) : null}
        </section>
      )}
    </div>
  );
}

function Kpi({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={`card pad kpi${wide ? ' wide' : ''}`}>
      <span className="muted">{label}</span>
      <b className="money">{value}</b>
    </div>
  );
}

function BulkBar({ ids, onDone, onClear }: { ids: string[]; onDone: (msg: string) => Promise<void>; onClear: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(action: 'suspend' | 'reactivate') {
    setBusy(true);
    setError('');
    try {
      const out = await post<{ message: string }>('/api/admin/restaurants/bulk', { ids, action, reason });
      setReason('');
      await onDone(out.message);
    } catch (e) {
      setError(e instanceof ApiError && e.fields.reason ? e.fields.reason : message(e, 'That did not work.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card pad stack bulk" aria-label="Selected restaurants">
      <b>{ids.length} selected</b>
      <Field label="Reason (required)" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} error={error || undefined} />
      <div className="actions">
        <button className="btn danger" disabled={busy} onClick={() => run('suspend')}>
          <Icon name="block" />
          Suspend selected
        </button>
        <button className="btn" disabled={busy} onClick={() => run('reactivate')}>
          <Icon name="play_circle" />
          Reactivate selected
        </button>
        <button className="btn" onClick={onClear}>Clear selection</button>
      </div>
    </section>
  );
}

interface Overview {
  outlets: {
    id: string;
    code: string;
    name: string;
    tills: number;
    lastHeartbeatAt: string | null;
    printer: { mode: string; address: string | null; state: PrinterState };
    hubConnected: boolean;
    staff: { owner: number; manager: number; cashier: number; waiter: number; active: number; inactive: number };
  }[];
  invites: { id: string; email: string; createdAt: string; expiresAt: string; state: 'accepted' | 'pending' | 'expired' }[];
  notes: { id: string; author: string; body: string; at: string }[];
  activity: { id: string; at: string; summary: string; actor: string; source: 'restaurant' | 'admin' }[];
}

const INVITE_STATE: Record<Overview['invites'][number]['state'], [string, string, string]> = {
  accepted: ['Accepted', 'check_circle', 'free'],
  pending: ['Pending', 'pending', 'billed'],
  expired: ['Expired', 'timer_off', 'busy'],
};

export function RestaurantPage() {
  const { id } = useParams();
  const me = useAdmin();
  const nav = useNavigate();
  const [r, setR] = useState<Restaurant | null>(null);
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [invite, setInvite] = useState<Invite | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      const [detail, over] = await Promise.all([
        get<{ restaurant: Restaurant }>(`/api/admin/restaurants/${id}`),
        get<Overview>(`/api/admin/restaurants/${id}/overview`),
      ]);
      setR(detail.restaurant);
      setO(over);
    } catch (e) {
      setError(message(e, 'Could not load the restaurant.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  async function act(path: string) {
    try {
      const res = await post(`/api/admin/restaurants/${id}/${path}`, { reason });
      setNote(res.message);
      setError('');
      setConfirming(false);
      setReason('');
      await load();
    } catch (e) {
      setError(e instanceof ApiError && e.fields.reason ? e.fields.reason : message(e, 'That did not work.'));
    }
  }
  async function newInvite() {
    try {
      setInvite(await post<Invite>(`/api/admin/restaurants/${id}/invites`));
      setError('');
      await load();
    } catch (e) {
      setError(message(e, 'Could not create an invite link.'));
    }
  }

  if (!r || !o) return error ? <Banner kind="error">{error}</Banner> : <Loading label="Loading restaurant…" />;
  return (
    <div className="stack">
      <AdminNav />
      <Link to="/restaurants">
        <Icon name="arrow_back" /> Back to restaurants
      </Link>
      <div className="row toolbar">
        <div>
          <h1 className="page-title">{r.name}</h1>
          <span className="muted">
            {r.outletCode} · {r.address}
          </span>
        </div>
        <div className="actions">
          <StatusChip status={r.status} />
          <HealthChip health={r.health} />
        </div>
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      <section className="card pad stack" aria-label="Health">
        <h2 className="section-title">Health</h2>
        <dl className="details">
          <dt>Last heartbeat</dt>
          <dd>{ago(r.lastHeartbeatAt)}</dd>
          <dt>Orders today</dt>
          <dd>{r.ordersToday}</dd>
          <dt>Sales today</dt>
          <dd className="money">{formatPaise(r.salesTodayPaise)}</dd>
          <dt>Printer</dt>
          <dd>
            <PrinterText state={r.printer} />
          </dd>
          <dt>Errors (24 h)</dt>
          <dd>{r.errors24h}</dd>
        </dl>
      </section>
      <section className="card pad stack" aria-label="Setup checklist">
        <div className="row">
          <h2 className="section-title">Setup checklist</h2>
          <b>{r.progress}</b>
        </div>
        <ul className="checklist">
          {r.checklist.map((c) => (
            <li key={c.key} className={c.done ? 'done' : undefined}>
              <span>{c.label}</span>
              <span className={`chip ${c.done ? 'free' : 'busy'}`}>
                <Icon name={c.done ? 'check_circle' : 'pending'} />
                {c.done ? 'Done' : 'Pending'}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card pad stack" aria-label="Details">
        <dl className="details">
          <dt>GSTIN</dt>
          <dd>{r.gstin}</dd>
          <dt>FSSAI number</dt>
          <dd>{r.fssai}</dd>
          <dt>Owner</dt>
          <dd>
            {r.ownerEmail ?? '—'} {r.ownerJoined ? '' : '(invite not accepted yet)'}
          </dd>
        </dl>
        {!r.ownerJoined ? (
          <div>
            <button className="btn" onClick={newInvite}>
              <Icon name="link" />
              New invite link
            </button>
          </div>
        ) : null}
        {invite ? <InviteResult invite={invite} /> : null}
      </section>
      <ViewAsOwner id={r.id} onStarted={() => nav(`/restaurants/${r.id}/view`)} />
      <section className="card pad stack" aria-label="Outlets">
        <div className="row toolbar">
          <h2 className="section-title">Outlets</h2>
          {isSuper(me) && !adding ? (
            <button className="btn" onClick={() => setAdding(true)}>
              <Icon name="add_business" />
              Add outlet
            </button>
          ) : null}
        </div>
        {adding ? (
          <AddOutletForm
            restaurantId={r.id}
            onCancel={() => setAdding(false)}
            onDone={async (msg) => {
              setAdding(false);
              setNote(msg);
              setError('');
              await load();
            }}
          />
        ) : null}
        <div className="scroll-x" tabIndex={0} aria-label="Outlets table">
          <table className="tbl">
            <thead>
              <tr>
                <th>Outlet</th>
                <th>Tills</th>
                <th>Last heartbeat</th>
                <th>Printer</th>
                <th className="hide-sm">Windows app</th>
              </tr>
            </thead>
            <tbody>
              {o.outlets.map((x) => (
                <tr key={x.id}>
                  <td>
                    {x.code} · {x.name}
                  </td>
                  <td>{x.tills}</td>
                  <td>{ago(x.lastHeartbeatAt)}</td>
                  <td>
                    <PrinterText state={x.printer.state} /> <span className="muted">({x.printer.address ?? x.printer.mode})</span>
                  </td>
                  <td className="hide-sm">{x.hubConnected ? 'Connected' : 'Not connected'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="card pad stack" aria-label="Staff">
        <h2 className="section-title">Staff</h2>
        <div className="scroll-x" tabIndex={0} aria-label="Staff counts">
          <table className="tbl">
            <thead>
              <tr>
                <th>Outlet</th>
                <th className="num">Owner</th>
                <th className="num">Managers</th>
                <th className="num">Cashiers</th>
                <th className="num">Waiters</th>
                <th className="num hide-sm">Inactive</th>
              </tr>
            </thead>
            <tbody>
              {o.outlets.map((x) => (
                <tr key={x.id}>
                  <td>{x.code}</td>
                  <td className="num">{x.staff.owner}</td>
                  <td className="num">{x.staff.manager}</td>
                  <td className="num">{x.staff.cashier}</td>
                  <td className="num">{x.staff.waiter}</td>
                  <td className="num hide-sm">{x.staff.inactive}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="card pad stack" aria-label="Invites">
        <h2 className="section-title">Invites</h2>
        {o.invites.length ? (
          <ul className="checklist">
            {o.invites.map((i) => {
              const [label, icon, tint] = INVITE_STATE[i.state];
              return (
                <li key={i.id}>
                  <span>
                    {i.email}
                    <br />
                    <span className="muted">
                      Created {istTime(i.createdAt)} · expires {istTime(i.expiresAt)}
                    </span>
                  </span>
                  <span className={`chip ${tint}`}>
                    <Icon name={icon} />
                    {label}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">No invites yet.</p>
        )}
      </section>
      <Notes id={r.id} notes={o.notes} onAdded={(notes) => setO({ ...o, notes })} />
      <section className="card pad stack" aria-label="Activity">
        <h2 className="section-title">Activity</h2>
        {o.activity.length ? (
          <ul className="feed">
            {o.activity.map((a) => (
              <li key={`${a.source}-${a.id}`}>
                <span className="muted">{istTime(a.at)}</span> <span>{a.summary}</span> <span className="muted">· {a.actor}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing yet.</p>
        )}
      </section>
      {isSuper(me) ? <RestaurantData id={r.id} onChanged={() => void load()} /> : null}
      {isSuper(me) ? <RestaurantChecks id={r.id} /> : null}
      {isSuper(me) && (r.status as string) !== 'archived' && (r.status as string) !== 'deleted' ? (
        <section className="card pad stack" aria-label="Status">
          {r.status === 'active' ? (
            confirming ? (
              <div className="stack">
                <Banner kind="warn">
                  Suspend {r.name}? Owners cannot sign in and new orders are blocked. Open bills can still be finished.
                </Banner>
                <Field label="Reason (optional)" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
                <div className="actions">
                  <button className="btn danger" onClick={() => act('suspend')}>Yes, suspend</button>
                  <button className="btn" onClick={() => setConfirming(false)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div>
                <button className="btn danger" onClick={() => setConfirming(true)}>
                  <Icon name="block" />
                  Suspend
                </button>
              </div>
            )
          ) : (
            <div>
              <button className="btn primary" onClick={() => act('reactivate')}>
                <Icon name="play_circle" />
                Reactivate
              </button>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}

function ViewAsOwner({ id, onStarted }: { id: string; onStarted: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  async function start(e: FormEvent) {
    e.preventDefault();
    try {
      await post(`/api/admin/restaurants/${id}/view-as`, { reason });
      onStarted();
    } catch (err) {
      setError(err instanceof ApiError && err.fields.reason ? err.fields.reason : message(err, 'Could not start View as owner.'));
    }
  }
  return (
    <section className="card pad stack" aria-label="View as owner">
      <h2 className="section-title">View as owner</h2>
      <p className="muted">See what the owner sees, read only. The visit is logged here and in the owner's activity log.</p>
      {open ? (
        <form className="stack" onSubmit={start} noValidate>
          <Field label="Reason for viewing" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} error={error || undefined} autoFocus />
          <div className="actions">
            <button className="btn primary" type="submit">
              <Icon name="visibility" />
              Open read-only view
            </button>
            <button className="btn" type="button" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div>
          <button className="btn" onClick={() => setOpen(true)}>
            <Icon name="visibility" />
            View as owner
          </button>
        </div>
      )}
    </section>
  );
}

function Notes({ id, notes, onAdded }: { id: string; notes: Overview['notes']; onAdded: (n: Overview['notes']) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  async function add(e: FormEvent) {
    e.preventDefault();
    try {
      const out = await post<{ notes: Overview['notes'] }>(`/api/admin/restaurants/${id}/notes`, { body: text });
      setText('');
      setError('');
      onAdded(out.notes);
    } catch (err) {
      setError(err instanceof ApiError && err.fields.body ? err.fields.body : message(err, 'Could not add the note.'));
    }
  }
  return (
    <section className="card pad stack" aria-label="Notes">
      <h2 className="section-title">Notes</h2>
      <p className="muted">Only TableOS admins see notes.</p>
      <form className="stack" onSubmit={add} noValidate>
        <div className={`field${error ? ' has-error' : ''}`}>
          <label htmlFor="cc-note">New note</label>
          <textarea id="cc-note" rows={3} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} aria-invalid={error ? true : undefined} aria-describedby={error ? 'cc-note-err' : undefined} />
          {error ? (
            <span id="cc-note-err" className="field-error">
              <Icon name="error" /> {error}
            </span>
          ) : null}
        </div>
        <div>
          <button className="btn" type="submit">
            <Icon name="note_add" />
            Add note
          </button>
        </div>
      </form>
      {notes.length ? (
        <ul className="feed">
          {notes.map((n) => (
            <li key={n.id}>
              <p className="note-body">{n.body}</p>
              <span className="muted">
                {n.author} · {istTime(n.at)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No notes yet.</p>
      )}
    </section>
  );
}

/** Super admin: add an outlet to the restaurant (name and a code of 1 to 4 capitals or digits). */
function AddOutletForm({ restaurantId, onDone, onCancel }: { restaurantId: string; onDone: (msg: string) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function suggest(n: string) {
    if (code || !n.trim()) return;
    try {
      const suggested = (await get<{ code: string }>(`/api/admin/outlet-code?name=${encodeURIComponent(n)}`)).code;
      // Keep whatever the admin typed meanwhile.
      setCode((c) => c || suggested);
    } catch {
      /* the admin types a code */
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFields({});
    setError('');
    try {
      const r = await post<{ message: string }>(`/api/admin/restaurants/${restaurantId}/outlets`, { name, code });
      await onDone(r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(message(err, 'Could not add the outlet.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Add outlet" noValidate>
      <b>Add outlet</b>
      <p className="muted small" style={{ margin: 0 }}>
        The owner can open a till there with their usual PIN. The outlet sells the chain menu; tables and staff are added at the outlet.
      </p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Outlet name" value={name} onChange={(e) => setName(e.target.value)} onBlur={(e) => void suggest(e.target.value)} error={fields.name} autoFocus />
        <Field label="Outlet code" value={code} maxLength={4} onChange={(e) => setCode(e.target.value.toUpperCase())} error={fields.code} hint="1 to 4 capital letters or digits, printed on bills." />
      </div>
      <div className="actions">
        <button className="btn primary" type="submit" disabled={busy}>
          Add outlet
        </button>
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
