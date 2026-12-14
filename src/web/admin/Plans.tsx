import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, errorText, get, patch, post } from '../api.ts';
import { Banner, Field, Icon, SelectField } from '../components/ui.tsx';
import type { PlanOption } from './Onboarding.tsx';
import { PriceListSection } from './Features.tsx';

const lim = (n: number | null) => (n == null ? 'Unlimited' : String(n));
const rupees = (paise: number) => String(paise / 100);
const day = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : '—';

interface PlanFull extends PlanOption {
  trialDays: number;
}

function PlanEditor({ plan, onDone, onCancel }: { plan: PlanFull | null; onDone: (m: string) => Promise<void>; onCancel: () => void }) {
  const [f, setF] = useState({
    id: plan?.id ?? '', name: plan?.name ?? '', maxOutlets: plan?.maxOutlets?.toString() ?? '', maxStaff: plan?.maxStaff?.toString() ?? '',
    maxTills: plan?.maxTills?.toString() ?? '', price: plan ? rupees(plan.pricePaiseMonth) : '', trialDays: String(plan?.trialDays ?? 14), active: plan?.active ?? true,
  });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((o) => ({ ...o, [k]: e.target.value }));
  async function save(e: FormEvent) {
    e.preventDefault();
    setFields({});
    setError('');
    const body = {
      id: f.id, name: f.name, maxOutlets: f.maxOutlets || null, maxStaff: f.maxStaff || null, maxTills: f.maxTills || null,
      pricePaiseMonth: Math.round(Number(f.price || 'x') * 100), trialDays: Number(f.trialDays), active: f.active,
    };
    try {
      const r = plan ? await patch(`/api/admin/plans/${plan.id}`, body) : await post('/api/admin/plans', body);
      await onDone(r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(errorText(err, 'Could not save the plan.'));
    }
  }
  return (
    <form className="card pad stack" onSubmit={save} aria-label={plan ? `Edit plan ${plan.name}` : 'New plan'} noValidate>
      <b>{plan ? `Edit ${plan.name}` : 'New plan'}</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        {!plan ? <Field label="Plan id" value={f.id} onChange={set('id')} error={fields.id} hint="Lowercase, like pro. Cannot change later." /> : null}
        <Field label="Plan name" value={f.name} onChange={set('name')} error={fields.name} />
        <Field label="Outlets" inputMode="numeric" value={f.maxOutlets} onChange={set('maxOutlets')} error={fields.maxOutlets} hint="Empty for unlimited." />
        <Field label="Staff" inputMode="numeric" value={f.maxStaff} onChange={set('maxStaff')} error={fields.maxStaff} hint="Empty for unlimited." />
        <Field label="Tills" inputMode="numeric" value={f.maxTills} onChange={set('maxTills')} error={fields.maxTills} hint="Empty for unlimited." />
        <Field label="Price a month (₹)" inputMode="decimal" value={f.price} onChange={set('price')} error={fields.pricePaiseMonth} />
        <Field label="Trial days" inputMode="numeric" value={f.trialDays} onChange={set('trialDays')} error={fields.trialDays} />
      </div>
      <label className="row" style={{ justifyContent: 'flex-start', gap: 'var(--s2)' }}>
        <input type="checkbox" checked={f.active} onChange={(e) => setF((o) => ({ ...o, active: e.target.checked }))} />
        Offer this plan
      </label>
      <div className="actions">
        <button className="btn primary" type="submit">Save plan</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** /admin/plans: the plan table. Everyone reads; super admins edit. */
export function PlansPage({ canEdit, nav }: { canEdit: boolean; nav: ReactNode }) {
  const [plans, setPlans] = useState<PlanFull[] | null>(null);
  const [editing, setEditing] = useState<PlanFull | 'new' | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = async () => {
    try {
      setPlans((await get<{ plans: PlanFull[] }>('/api/admin/plans')).plans);
    } catch (e) {
      setError(errorText(e, 'Could not load plans.'));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  return (
    <div className="stack">
      {nav}
      <div className="row toolbar">
        <h1 className="page-title">Plans</h1>
        {canEdit ? (
          <div className="actions">
            <button className="btn primary" onClick={() => setEditing('new')}>
              <Icon name="add" />
              New plan
            </button>
          </div>
        ) : null}
      </div>
      <p className="muted">Limits apply when a restaurant adds an outlet, a staff member or a till. Tables are not limited. Payments are recorded by hand until a payment gateway is added.</p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {editing ? (
        <PlanEditor
          plan={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onDone={async (m) => {
            setEditing(null);
            setNote(m);
            await load();
          }}
        />
      ) : null}
      {plans ? (
        <div className="scroll-x" tabIndex={0} aria-label="Plans table">
          <table className="tbl">
            <thead>
              <tr>
                <th>Plan</th>
                <th>Outlets</th>
                <th>Staff</th>
                <th>Tills</th>
                <th>Price a month</th>
                <th className="hide-sm">Trial</th>
                {canEdit ? <th><span className="sr-only">Actions</span></th> : null}
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.name} {p.active ? null : <span className="muted">(not offered)</span>}
                  </td>
                  <td>{lim(p.maxOutlets)}</td>
                  <td>{lim(p.maxStaff)}</td>
                  <td>{lim(p.maxTills)}</td>
                  <td className="money">{formatPaise(p.pricePaiseMonth)}</td>
                  <td className="hide-sm">{p.trialDays} days</td>
                  {canEdit ? (
                    <td>
                      <button className="btn small" onClick={() => setEditing(p)} aria-label={`Edit ${p.name}`}>
                        <Icon name="edit" />
                        Edit
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">Loading plans…</p>
      )}
      <PriceListSection canEdit={canEdit} />
    </div>
  );
}

interface PlanInfo {
  subscription: {
    plan: PlanFull;
    status: 'trial' | 'active' | 'grace' | 'read_only';
    trialEndsAt: string | null;
    currentPeriodEnd: string | null;
    readOnlyAt: string | null;
    graceDays: number;
    banner: { kind: string; text: string } | null;
  } | null;
  usage: { outlets: number; staff: number; tills: number };
  invoices: {
    id: string;
    number: string;
    periodStart: string;
    periodEnd: string;
    amountPaise: number;
    status: 'due' | 'paid' | 'void';
    paidAt: string | null;
    payments: { method: string; reference: string; recordedBy: string }[];
  }[];
}

const STATUS: Record<string, [string, string, string]> = {
  trial: ['Trial', 'hourglass_top', 'neutral'],
  active: ['Active', 'check_circle', 'free'],
  grace: ['Grace period', 'warning', 'billed'],
  read_only: ['Read only', 'lock', 'busy'],
};
const METHODS = [
  { value: 'upi', label: 'UPI' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'cash', label: 'Cash' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'card', label: 'Card' },
];

/** Plan, usage against limits, trial, invoices and Mark paid on the restaurant page. */
export function PlanCard({ id, role }: { id: string; role: 'super_admin' | 'support' | 'agent' | undefined }) {
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [plans, setPlans] = useState<PlanFull[]>([]);
  const [planId, setPlanId] = useState('');
  const [days, setDays] = useState('7');
  const [paying, setPaying] = useState<string | null>(null);
  const [method, setMethod] = useState('upi');
  const [reference, setReference] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = async () => {
    try {
      const x = await get<PlanInfo>(`/api/admin/restaurants/${id}/plan`);
      setInfo(x);
      setPlanId(x.subscription?.plan.id ?? '');
    } catch (e) {
      setError(errorText(e, 'Could not load the plan.'));
    }
  };
  useEffect(() => {
    void load();
    get<{ plans: PlanFull[] }>('/api/admin/plans').then((r) => setPlans(r.plans.filter((p) => p.active))).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  async function act(path: string, body: unknown, fallback: string) {
    setError('');
    setNote('');
    setFields({});
    try {
      const r = await post(`/api/admin/${path}`, body);
      setNote(r.message);
      setPaying(null);
      setReference('');
      await load();
    } catch (e) {
      if (e instanceof ApiError && Object.keys(e.fields).length) setFields(e.fields);
      else setError(errorText(e, fallback));
    }
  }
  if (!info) return error ? <Banner kind="error">{error}</Banner> : null;
  const s = info.subscription;
  const [label, icon, tint] = s ? STATUS[s.status] : ['No plan (unlimited)', 'all_inclusive', 'neutral'];
  const superAdmin = role === 'super_admin';
  const canBill = role === 'super_admin' || role === 'support';
  return (
    <section className="card pad stack" aria-label="Plan">
      <div className="row">
        <h2 className="section-title">Plan</h2>
        <span className={`chip ${tint}`}>
          <Icon name={icon} />
          {label}
        </span>
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {s?.banner ? <Banner kind={s.banner.kind === 'error' ? 'error' : 'warn'}>Owner sees: {s.banner.text}</Banner> : null}
      <dl className="details">
        <dt>Plan</dt>
        <dd>{s ? `${s.plan.name} (${formatPaise(s.plan.pricePaiseMonth)} a month)` : 'Set up before plans; no limits'}</dd>
        <dt>Outlets</dt>
        <dd>{info.usage.outlets} of {lim(s?.plan.maxOutlets ?? null)}</dd>
        <dt>Staff</dt>
        <dd>{info.usage.staff} of {lim(s?.plan.maxStaff ?? null)}</dd>
        <dt>Tills</dt>
        <dd>{info.usage.tills} of {lim(s?.plan.maxTills ?? null)}</dd>
        {s?.status === 'trial' ? (
          <>
            <dt>Trial ends</dt>
            <dd>{s.trialEndsAt ? day(s.trialEndsAt) : 'Starts when the restaurant goes live'}</dd>
          </>
        ) : null}
        {s?.currentPeriodEnd ? (
          <>
            <dt>Paid until</dt>
            <dd>{day(s.currentPeriodEnd)}</dd>
          </>
        ) : null}
        {s?.readOnlyAt ? (
          <>
            <dt>Read only from</dt>
            <dd>{day(s.readOnlyAt)} (after {s.graceDays} days of grace)</dd>
          </>
        ) : null}
      </dl>
      <div className="g2">
        <div className="stack">
          <SelectField label="Change plan" value={planId} onChange={(e) => setPlanId(e.target.value)} error={fields.planId} options={[...(s ? [] : [{ value: '', label: 'Choose a plan' }]), ...plans.map((p) => ({ value: p.id, label: p.name }))]} />
          <div>
            <button className="btn" disabled={!planId || planId === s?.plan.id} onClick={() => void act(`restaurants/${id}/plan`, { planId }, 'Could not change the plan.')}>
              <Icon name="swap_horiz" />
              Save plan
            </button>
          </div>
        </div>
        {s?.status === 'trial' ? (
          <div className="stack">
            <Field label="Extend trial by (days)" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} error={fields.days} />
            <div>
              <button className="btn" onClick={() => void act(`restaurants/${id}/plan/extend-trial`, { days: Number(days) }, 'Could not extend the trial.')}>
                <Icon name="more_time" />
                Extend trial
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <h3 className="section-title">Invoices</h3>
      {info.invoices.length ? (
        <ul className="plain-list">
          {info.invoices.map((i) => (
            <li key={i.id} className="stack">
              <div className="row">
                <span>
                  <b>{i.number}</b> · {i.periodStart} to {i.periodEnd} · <span className="money">{formatPaise(i.amountPaise)}</span>
                </span>
                <span className={`chip ${i.status === 'paid' ? 'free' : i.status === 'due' ? 'billed' : 'neutral'}`}>
                  <Icon name={i.status === 'paid' ? 'check_circle' : 'schedule'} />
                  {i.status === 'paid' ? 'Paid' : i.status === 'due' ? 'Due' : 'Void'}
                </span>
              </div>
              {i.payments.map((p, n) => (
                <span key={n} className="muted">
                  Paid by {p.method.replace('_', ' ')}{p.reference ? ` (${p.reference})` : ''}, recorded by {p.recordedBy}
                </span>
              ))}
              {i.status === 'due' && superAdmin ? (
                paying === i.id ? (
                  <form
                    className="stack"
                    aria-label={`Mark ${i.number} paid`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void act(`invoices/${i.id}/mark-paid`, { method, reference }, 'Could not mark the invoice paid.');
                    }}
                  >
                    <div className="g2">
                      <SelectField label="Paid by" value={method} onChange={(e) => setMethod(e.target.value)} error={fields.method} options={METHODS} />
                      <Field label="Reference" value={reference} onChange={(e) => setReference(e.target.value)} error={fields.reference} hint="UTR, cheque or transaction number." />
                    </div>
                    <div className="actions">
                      <button className="btn primary" type="submit">Record payment</button>
                      <button className="btn" type="button" onClick={() => setPaying(null)}>Cancel</button>
                    </div>
                  </form>
                ) : (
                  <div>
                    <button className="btn" onClick={() => setPaying(i.id)}>
                      <Icon name="payments" />
                      Mark paid
                    </button>
                  </div>
                )
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No invoices yet.</p>
      )}
      {canBill && s ? (
        <div>
          <button className="btn" onClick={() => void act(`restaurants/${id}/invoices`, { months: 1 }, 'Could not make the invoice.')}>
            <Icon name="receipt_long" />
            New invoice for 1 month
          </button>
        </div>
      ) : null}
    </section>
  );
}
