import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, get, patch, post, errorText } from '../api.ts';
import { Banner, EmptyState, Field, Icon, Loading } from '../components/ui.tsx';
import { AdminNav, ago, istTime, useAdmin } from './Restaurants.tsx';

// ---------- view as owner (read only) ----------

interface OwnerView {
  restaurant: { id: string; name: string; status: string };
  outlet: { code: string; name: string };
  outlets: { code: string; name: string }[];
  date: string;
  tables: { id: string; label: string; code: string; seats: number; status: 'free' | 'occupied' | 'billed'; amountPaise: number }[];
  menu: { categories: { id: string; name: string; items: { id: string; name: string; pricePaise: number; gstRate: number; outOfStock: boolean }[] }[] };
  staff: { id: string; name: string; role: string; active: boolean }[];
  today: { sales: { bills: number; gross: number; net: number; tax: number; averageBill: number }; paymentMix: { method: string; amount: number }[] };
  activity: { id: string; at: string; summary: string; staff: { name: string; role: string } | null }[];
}

const TABLE_CHIP = { free: ['Free', 'check_circle', 'free'], occupied: ['Occupied', 'schedule', 'busy'], billed: ['Billed', 'currency_rupee', 'billed'] } as const;

export function OwnerViewPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const outlet = params.get('outlet') ?? '';
  const [v, setV] = useState<OwnerView | null>(null);
  const [error, setError] = useState<{ text: string; expired: boolean } | null>(null);

  useEffect(() => {
    get<OwnerView>(`/api/admin/restaurants/${id}/view${outlet ? `?outlet=${encodeURIComponent(outlet)}` : ''}`)
      .then((x) => {
        setV(x);
        setError(null);
      })
      .catch((e) => setError({ text: errorText(e, 'Could not load the owner view.'), expired: e instanceof ApiError && e.code === 'view_not_started' }));
  }, [id, outlet]);

  if (error) {
    return (
      <div className="stack">
        <AdminNav />
        <Banner kind={error.expired ? 'warn' : 'error'}>{error.text}</Banner>
        <Link to={`/restaurants/${id}`}>
          <Icon name="arrow_back" /> Back to the restaurant
        </Link>
      </div>
    );
  }
  if (!v) return <Loading label="Loading owner view…" />;
  return (
    <div className="stack">
      <div className="viewas-banner" role="status">
        <Icon name="visibility" />
        <span>
          Viewing {v.restaurant.name} as owner. Read only. This visit is logged.
        </span>
        <Link className="btn small" to={`/restaurants/${v.restaurant.id}`}>
          Exit view
        </Link>
      </div>
      <div className="row toolbar">
        <div>
          <h1 className="page-title">{v.restaurant.name}</h1>
          <span className="muted">
            {v.outlet.code} · {v.outlet.name} · business date {v.date}
          </span>
        </div>
        {v.outlets.length > 1 ? (
          <div className="field">
            <label htmlFor="ov-outlet">Outlet</label>
            <select id="ov-outlet" value={v.outlet.code} onChange={(e) => setParams({ outlet: e.target.value }, { replace: true })}>
              {v.outlets.map((o) => (
                <option key={o.code} value={o.code}>{o.code} · {o.name}</option>
              ))}
            </select>
          </div>
        ) : null}
      </div>
      <section className="kpis" aria-label="Today">
        <div className="card pad kpi wide">
          <span className="muted">Sales today</span>
          <b className="money">{formatPaise(v.today.sales.gross)}</b>
        </div>
        <div className="card pad kpi">
          <span className="muted">Bills</span>
          <b className="money">{v.today.sales.bills}</b>
        </div>
        <div className="card pad kpi">
          <span className="muted">Average bill</span>
          <b className="money">{formatPaise(v.today.sales.averageBill)}</b>
        </div>
        <div className="card pad kpi">
          <span className="muted">Tax</span>
          <b className="money">{formatPaise(v.today.sales.tax)}</b>
        </div>
      </section>
      <section className="card pad stack" aria-label="Tables">
        <h2 className="section-title">Tables</h2>
        {v.tables.length ? (
          <ul className="ov-tables">
            {v.tables.map((t) => {
              const [label, icon, tint] = TABLE_CHIP[t.status];
              return (
                <li key={t.id} className="card pad">
                  <b>{t.label}</b>
                  <span className={`chip ${tint}`}>
                    <Icon name={icon} />
                    {label}
                  </span>
                  {t.amountPaise ? <span className="money">{formatPaise(t.amountPaise)}</span> : <span className="muted">{t.seats} seats</span>}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">No tables yet.</p>
        )}
      </section>
      <section className="card pad stack" aria-label="Menu">
        <h2 className="section-title">Menu</h2>
        {v.menu.categories.length ? (
          v.menu.categories.map((c) => (
            <div key={c.id} className="scroll-x" tabIndex={0} aria-label={`Menu: ${c.name}`}>
              <table className="tbl">
                <caption className="ov-caption">{c.name}</caption>
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="num">Price</th>
                    <th className="num">GST</th>
                    <th>Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {c.items.map((i) => (
                    <tr key={i.id}>
                      <td>{i.name}</td>
                      <td className="num money">{formatPaise(i.pricePaise)}</td>
                      <td className="num">{i.gstRate} %</td>
                      <td>{i.outOfStock ? 'Out of stock' : 'In stock'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))
        ) : (
          <p className="muted">No menu yet.</p>
        )}
      </section>
      <section className="card pad stack" aria-label="Staff">
        <h2 className="section-title">Staff</h2>
        <ul className="checklist">
          {v.staff.map((s) => (
            <li key={s.id}>
              <span>{s.name}</span>
              <span className="muted">
                {s.role}
                {s.active ? '' : ' (inactive)'}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card pad stack" aria-label="Recent activity">
        <h2 className="section-title">Recent activity</h2>
        {v.activity.length ? (
          <ul className="feed">
            {v.activity.map((a) => (
              <li key={a.id}>
                <span className="muted">{istTime(a.at)}</span> {a.summary} {a.staff ? <span className="muted">· {a.staff.name}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing in the last 7 days.</p>
        )}
      </section>
    </div>
  );
}

// ---------- admin accounts ----------

interface AdminRow {
  id: string;
  email: string;
  name: string;
  role: 'super_admin' | 'support';
  roleName: string;
  disabled: boolean;
  twoStepReady: boolean;
  lastSignInAt: string | null;
}

function SetupLink({ link, text }: { link: string; text: string }) {
  return (
    <section className="card pad stack" aria-label="Setup link">
      <Banner kind="ok">{text}</Banner>
      <div className="field">
        <label htmlFor="setup-link">Admin setup link (valid 24 hours)</label>
        <input id="setup-link" readOnly value={link} onFocus={(e) => e.target.select()} />
      </div>
    </section>
  );
}

export function AdminsPage() {
  const me = useAdmin();
  const [rows, setRows] = useState<AdminRow[] | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [setup, setSetup] = useState<{ link: string; text: string } | null>(null);
  const [form, setForm] = useState({ email: '', name: '', role: 'support' });
  const [fields, setFields] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setRows((await get<{ admins: AdminRow[] }>('/api/admin/admins')).admins);
    } catch (e) {
      setError(errorText(e, 'Could not load admins.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setFields({});
    try {
      const out = await post<{ setupLink: string; message: string }>('/api/admin/admins', form);
      setSetup({ link: out.setupLink, text: out.message });
      setForm({ email: '', name: '', role: 'support' });
      setError('');
      await load();
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else if (err instanceof ApiError && err.code === 'email_taken') setFields({ email: err.message });
      else setError(errorText(err, 'Could not add the admin.'));
    }
  }
  async function change(a: AdminRow, body: Record<string, unknown>) {
    try {
      const out = await patch<{ message: string }>(`/api/admin/admins/${a.id}`, body);
      setNote(`${a.email}: ${out.message}`);
      setError('');
      await load();
    } catch (err) {
      setError(errorText(err, 'That did not work.'));
    }
  }
  async function newLink(a: AdminRow) {
    try {
      const out = await post<{ setupLink: string; message: string }>(`/api/admin/admins/${a.id}/setup-link`);
      setSetup({ link: out.setupLink, text: out.message });
      setError('');
    } catch (err) {
      setError(errorText(err, 'Could not create a setup link.'));
    }
  }

  return (
    <div className="stack">
      <AdminNav />
      <h1 className="page-title">Admins</h1>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {setup ? <SetupLink link={setup.link} text={setup.text} /> : null}
      <form className="card pad stack" onSubmit={add} aria-label="Add admin" noValidate>
        <h2 className="section-title">Add admin</h2>
        <div className="g2">
          <Field label="Admin email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} error={fields.email} />
          <Field label="Admin name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} error={fields.name} />
          <div className={`field${fields.role ? ' has-error' : ''}`}>
            <label htmlFor="new-admin-role">Role</label>
            <select id="new-admin-role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="support">Support</option>
              <option value="super_admin">Super admin</option>
            </select>
          </div>
        </div>
        <p className="muted">Support can see restaurants, add notes, create invite links and view as owner. Super admins can also add and suspend restaurants, manage admins and read the audit log.</p>
        <div>
          <button className="btn primary" type="submit">
            <Icon name="person_add" />
            Add admin
          </button>
        </div>
      </form>
      {rows === null ? (
        <Loading label="Loading admins…" />
      ) : (
        <section className="card menu-cat" tabIndex={0} aria-label="Admin list">
          <table className="tbl">
            <thead>
              <tr>
                <th>Admin</th>
                <th>Role</th>
                <th className="hide-sm">2-step sign-in</th>
                <th className="hide-sm">Last sign-in</th>
                <th>State</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => {
                const self = a.id === me?.id;
                return (
                  <tr key={a.id}>
                    <td>
                      {a.email}
                      {self ? <span className="muted"> (you)</span> : null}
                    </td>
                    <td>
                      {self ? (
                        a.roleName
                      ) : (
                        <select aria-label={`Role of ${a.email}`} value={a.role} onChange={(e) => change(a, { role: e.target.value })}>
                          <option value="support">Support</option>
                          <option value="super_admin">Super admin</option>
                        </select>
                      )}
                    </td>
                    <td className="hide-sm">{a.twoStepReady ? 'Set up' : 'Not set up yet'}</td>
                    <td className="hide-sm">{ago(a.lastSignInAt)}</td>
                    <td>
                      <span className={`chip ${a.disabled ? 'busy' : 'free'}`}>
                        <Icon name={a.disabled ? 'block' : 'check_circle'} />
                        {a.disabled ? 'Off' : 'On'}
                      </span>
                    </td>
                    <td>
                      {self ? null : (
                        <div className="actions">
                          <button className="btn small" onClick={() => change(a, { disabled: !a.disabled })} aria-label={`${a.disabled ? 'Turn on' : 'Turn off'} ${a.email}`}>
                            {a.disabled ? 'Turn on' : 'Turn off'}
                          </button>
                          {a.disabled ? null : (
                            <button className="btn small" onClick={() => newLink(a)} aria-label={`New setup link for ${a.email}`}>
                              New setup link
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

// ---------- admin audit log ----------

interface AuditRow {
  id: string;
  at: string;
  adminEmail: string;
  action: string;
  restaurantId: string | null;
  restaurantName: string | null;
  target: string;
  summary: string;
}

const ACTIONS: [string, string][] = [
  ['', 'All actions'],
  ['restaurant.created', 'Restaurant created'],
  ['restaurant.suspended', 'Suspended'],
  ['restaurant.reactivated', 'Reactivated'],
  ['restaurant.invite_created', 'Invite link'],
  ['restaurant.note_added', 'Note added'],
  ['restaurant.viewed_as_owner', 'Viewed as owner'],
  ['admin.', 'Admin accounts'],
];

export function AuditPage() {
  const [params, setParams] = useSearchParams();
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [adminFilter, setAdminFilter] = useState(params.get('admin') ?? '');
  const filters = params.toString();

  const load = useCallback(
    async (before?: string) => {
      try {
        const q = new URLSearchParams(filters);
        if (before) q.set('before', before);
        const out = await get<{ entries: AuditRow[]; more: boolean }>(`/api/admin/audit?${q}`);
        setRows((old) => (before ? [...(old ?? []), ...out.entries] : out.entries));
        setMore(out.more);
        setError('');
      } catch (e) {
        setError(errorText(e, 'Could not load the audit log.'));
      }
    },
    [filters],
  );
  useEffect(() => {
    void load();
  }, [load]);

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  }

  return (
    <div className="stack">
      <AdminNav />
      <h1 className="page-title">Audit log</h1>
      <p className="muted">Every change made in the control center. Entries cannot be changed or removed.</p>
      <section className="card pad filters" aria-label="Filter the audit log">
        <form
          className="field grow"
          onSubmit={(e) => {
            e.preventDefault();
            setParam('admin', adminFilter.trim());
          }}
        >
          <label htmlFor="au-admin">Admin email</label>
          <input id="au-admin" type="search" value={adminFilter} onChange={(e) => setAdminFilter(e.target.value)} onBlur={() => setParam('admin', adminFilter.trim())} />
        </form>
        <div className="field">
          <label htmlFor="au-action">Action</label>
          <select id="au-action" value={params.get('action') ?? ''} onChange={(e) => setParam('action', e.target.value)}>
            {ACTIONS.map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="au-from">From</label>
          <input id="au-from" type="date" value={params.get('from') ?? ''} onChange={(e) => setParam('from', e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="au-to">To</label>
          <input id="au-to" type="date" value={params.get('to') ?? ''} onChange={(e) => setParam('to', e.target.value)} />
        </div>
      </section>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {rows === null ? (
        <Loading label="Loading the audit log…" />
      ) : rows.length ? (
        <section className="card menu-cat" tabIndex={0} aria-label="Audit entries">
          <table className="tbl">
            <thead>
              <tr>
                <th>When</th>
                <th className="hide-sm">Admin</th>
                <th>What</th>
                <th className="hide-sm">Restaurant</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id}>
                  <td>{istTime(a.at)}</td>
                  <td className="hide-sm">{a.adminEmail}</td>
                  <td>
                    {a.summary}
                    <span className="show-sm muted"> · {a.adminEmail}</span>
                  </td>
                  <td className="hide-sm">{a.restaurantId ? <Link to={`/restaurants/${a.restaurantId}`}>{a.restaurantName}</Link> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {more ? (
            <div className="actions">
              <button className="btn" onClick={() => load(`${rows[rows.length - 1].at}~${rows[rows.length - 1].id}`)}>Load more</button>
            </div>
          ) : null}
        </section>
      ) : (
        <EmptyState icon="history">No entries match. Clear the filters.</EmptyState>
      )}
    </div>
  );
}
