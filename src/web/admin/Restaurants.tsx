import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ApiError, get, post, type Me } from '../api.ts';
import { Banner, Field, Icon } from '../components/ui.tsx';

interface ChecklistRow {
  key: string;
  label: string;
  done: boolean;
}
interface Restaurant {
  id: string;
  name: string;
  address: string;
  gstin: string;
  fssai: string;
  outletCode: string;
  status: 'active' | 'suspended';
  ownerEmail: string | null;
  ownerJoined: boolean;
  checklist: ChecklistRow[];
  progress: string;
}
interface Invite {
  inviteLink: string;
  emailNote: string;
  message: string;
}

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

/** Control center pages need a signed-in admin; others go to the admin sign-in. */
export function AdminGate({ children }: { children: ReactNode }) {
  const nav = useNavigate();
  const [ok, setOk] = useState(false);
  useEffect(() => {
    get<Me>('/api/me')
      .then((me) => (me.kind === 'user' && me.role === 'admin' ? setOk(true) : nav('/admin/login', { replace: true })))
      .catch(() => nav('/admin/login', { replace: true }));
  }, [nav]);
  return ok ? <>{children}</> : <p className="muted">Loading…</p>;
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

export function RestaurantsPage() {
  const [rows, setRows] = useState<Restaurant[]>([]);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<Invite | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await get<{ restaurants: Restaurant[] }>('/api/admin/restaurants')).restaurants);
    } catch (e) {
      setError(message(e, 'Could not load restaurants.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack">
      <div className="row toolbar">
        <h1 className="page-title">Restaurants</h1>
        <div className="actions">
          <button className="btn" onClick={signOut}>
            <Icon name="logout" />
            Sign out
          </button>
          <button className="btn primary" onClick={() => { setAdding(!adding); setCreated(null); }}>
            <Icon name="add" />
            Add restaurant
          </button>
        </div>
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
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
      <section className="card menu-cat">
        <table className="tbl">
          <thead>
            <tr>
              <th>Restaurant</th>
              <th>Code</th>
              <th>Status</th>
              <th className="hide-sm">Onboarding</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link to={`/restaurants/${r.id}`}>{r.name}</Link>
                </td>
                <td>{r.outletCode}</td>
                <td>
                  <StatusChip status={r.status} />
                </td>
                <td className="hide-sm">{r.progress}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && !error ? <p className="muted">No restaurants yet. Add the first one.</p> : null}
      </section>
    </div>
  );
}

function suggestCode(name: string) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w[0]).join('');
  return (initials.length >= 2 ? initials : words.join('')).slice(0, 4);
}

function AddRestaurant({ onCancel, onCreated }: { onCancel: () => void; onCreated: (i: Invite) => Promise<void> }) {
  const [f, setF] = useState({ name: '', address: '', gstin: '', fssai: '', ownerEmail: '', outletCode: '' });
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
      await onCreated(await post<Invite>('/api/admin/restaurants', f));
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
      <div className="actions">
        <button className="btn primary" type="submit" disabled={busy}>Create</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function RestaurantPage() {
  const { id } = useParams();
  const [r, setR] = useState<Restaurant | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [invite, setInvite] = useState<Invite | null>(null);

  const load = useCallback(async () => {
    try {
      setR((await get<{ restaurant: Restaurant }>(`/api/admin/restaurants/${id}`)).restaurant);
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
      const res = await post(`/api/admin/restaurants/${id}/${path}`);
      setNote(res.message);
      setError('');
      setConfirming(false);
      await load();
    } catch (e) {
      setError(message(e, 'That did not work.'));
    }
  }
  async function newInvite() {
    try {
      setInvite(await post<Invite>(`/api/admin/restaurants/${id}/invites`));
      setError('');
    } catch (e) {
      setError(message(e, 'Could not create an invite link.'));
    }
  }

  if (!r) return error ? <Banner kind="error">{error}</Banner> : <p className="muted">Loading…</p>;
  return (
    <div className="stack">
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
        <StatusChip status={r.status} />
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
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
      <section className="card pad stack" aria-label="Status">
        {r.status === 'active' ? (
          confirming ? (
            <div className="stack">
              <Banner kind="warn">
                Suspend {r.name}? Owners cannot sign in and new orders are blocked. Open bills can still be finished.
              </Banner>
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
    </div>
  );
}
