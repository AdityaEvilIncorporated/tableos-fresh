import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, errorText, get, patch, post } from '../api.ts';
import { Banner, Field, Icon, SelectField, TextAreaField } from '../components/ui.tsx';
import { LEVELS, PACKS } from './Features.tsx';

export interface InviteShareBody {
  inviteLink: string;
  emailNote: string;
  message: string;
  invite?: { qrSvg?: string; whatsappLink?: string; expiresAt?: string };
  restaurant?: { id: string; name: string };
}

export interface PlanOption {
  id: string;
  name: string;
  maxOutlets: number | null;
  maxStaff: number | null;
  maxTills: number | null;
  pricePaiseMonth: number;
  active: boolean;
}
export interface TemplateOption {
  key: string;
  name: string;
  description: string;
  version: number;
  summary: { items: number; categories: number; tables: number; stations: string; printerWidth: number };
}

const limit = (n: number | null) => (n == null ? 'unlimited' : String(n));
export const planLabel = (p: PlanOption) =>
  `${p.name}: ${limit(p.maxOutlets)} outlet${p.maxOutlets === 1 ? '' : 's'}, ${limit(p.maxStaff)} staff, ${limit(p.maxTills)} tills, ${formatPaise(p.pricePaiseMonth)} a month`;

/** The invite to hand over: link with copy, QR code to scan from this screen, and a WhatsApp share link. */
export function InviteShare({ invite }: { invite: InviteShareBody }) {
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
  const qr = invite.invite?.qrSvg;
  return (
    <section className="card pad stack" aria-label="Invite link">
      <Banner kind="ok">{invite.message}</Banner>
      <div className="invite-share">
        {qr ? (
          <img className="qr" alt="QR code of the owner invite link. The owner scans it with their phone camera." src={`data:image/svg+xml;utf8,${encodeURIComponent(qr)}`} />
        ) : null}
        <div className="stack grow">
          <div className="field">
            <label htmlFor="invite-link">Owner invite link (valid 7 days)</label>
            <input id="invite-link" readOnly value={invite.inviteLink} onFocus={(e) => e.target.select()} />
          </div>
          <div className="actions">
            <button className="btn primary" onClick={copy}>
              <Icon name="content_copy" />
              Copy invite link
            </button>
            {invite.invite?.whatsappLink ? (
              <a className="btn" href={invite.invite.whatsappLink} target="_blank" rel="noreferrer">
                <Icon name="chat" />
                Share on WhatsApp
              </a>
            ) : null}
            {copied ? <span className="muted" role="status">Copied.</span> : null}
          </div>
          {qr ? <p className="muted">The owner can scan the QR code from this screen to open the link on their phone.</p> : null}
        </div>
      </div>
      <Banner kind={invite.emailNote.startsWith('Email is not set up') ? 'warn' : 'ok'}>{invite.emailNote}</Banner>
      {invite.restaurant ? (
        <div>
          <Link className="btn" to={`/restaurants/${invite.restaurant.id}`}>
            <Icon name="checklist" />
            Open onboarding
          </Link>
        </div>
      ) : null}
    </section>
  );
}

function suggestCode(name: string) {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w[0]).join('');
  return (initials.length >= 2 ? initials : words.join('')).slice(0, 4);
}

export function usePlansAndTemplates() {
  const [plans, setPlans] = useState<PlanOption[]>([]);
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  useEffect(() => {
    get<{ plans: PlanOption[] }>('/api/admin/plans').then((r) => setPlans(r.plans.filter((p) => p.active))).catch(() => {});
    get<{ templates: TemplateOption[] }>('/api/admin/templates').then((r) => setTemplates(r.templates)).catch(() => {});
  }, []);
  return { plans, templates };
}

const EMPTY = {
  name: '', ownerName: '', ownerPhone: '', ownerEmail: '', city: '', address: '', gstin: '', fssai: '', outletName: '', outletCode: '',
  planId: 'growth', templateKey: '',
};
export type QuickForm = typeof EMPTY;

/**
 * One-click create (docs/onboarding-plan.md 7.1): a short form that makes the restaurant, outlet, plan, template menu and
 * tables, and the owner invite. "Save as draft" prepares everything before the visit without inviting the owner.
 */
export function QuickCreateForm({
  onCancel, onDone, initial, draftId,
}: { onCancel: () => void; onDone: (r: InviteShareBody | { message: string; restaurant: { id: string; name: string } }) => Promise<void> | void; initial?: Partial<QuickForm>; draftId?: string }) {
  const [f, setF] = useState<QuickForm>({ ...EMPTY, ...initial });
  const [codeTouched, setCodeTouched] = useState(Boolean(initial?.outletCode));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [existingOwner, setExistingOwner] = useState(false);
  const [level, setLevel] = useState('');
  const [packs, setPacks] = useState<string[]>([]);
  const { plans, templates } = usePlansAndTemplates();
  const set = (k: keyof QuickForm) => (e: { target: { value: string } }) => {
    const v = e.target.value;
    setF((old) => ({ ...old, [k]: v, ...(k === 'name' && !codeTouched ? { outletCode: suggestCode(v) } : {}) }));
  };
  const tpl = templates.find((t) => t.key === f.templateKey);

  async function submit(draft: boolean) {
    setBusy(true);
    setError('');
    setFields({});
    try {
      const res = draftId ? await patch(`/api/admin/restaurants/${draftId}/draft`, f) : await post('/api/admin/restaurants', { ...f, draft, existingOwner, ...(level ? { level: Number(level) } : {}), ...(packs.length ? { packs } : {}) });
      await onDone(res);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else if (err instanceof ApiError && err.code === 'outlet_code_taken') setFields({ outletCode: err.message });
      else if (err instanceof ApiError && err.code === 'gstin_taken') setFields({ gstin: err.message });
      else if (err instanceof ApiError && err.code === 'email_taken') setFields({ ownerEmail: err.message });
      else setError(errorText(err, 'Could not save the restaurant.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="card pad stack"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void submit(false);
      }}
      aria-label="Add restaurant"
      noValidate
    >
      <b>{draftId ? 'Edit draft' : 'Add restaurant'}</b>
      <p className="muted">
        Everything here can be prepared before the visit. Save as draft sends nothing to the owner; {draftId ? 'Create restaurant on the restaurant page' : 'Create'} invites them with a link, a QR code and a WhatsApp message.
      </p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Name" value={f.name} onChange={set('name')} error={fields.name} autoFocus hint="Printed on every bill." />
        <Field label="Contact person" value={f.ownerName} onChange={set('ownerName')} error={fields.ownerName} hint="The owner's full name." autoComplete="off" />
        <Field label="Mobile" type="tel" inputMode="tel" value={f.ownerPhone} onChange={set('ownerPhone')} error={fields.ownerPhone} hint="For the WhatsApp invite, like 98765 43210." />
        <Field label="Owner email" type="email" value={f.ownerEmail} onChange={set('ownerEmail')} error={fields.ownerEmail} hint="Optional when a mobile is given; the owner signs in with it." />
        <Field label="City" value={f.city} onChange={set('city')} error={fields.city} />
        <Field label="Address" value={f.address} onChange={set('address')} error={fields.address} hint="Can be added later in the owner's setup." />
        <Field label="GSTIN" value={f.gstin} onChange={set('gstin')} error={fields.gstin} maxLength={15} autoCapitalize="characters" hint="Optional now; needed before going live." />
        <Field label="FSSAI number" inputMode="numeric" value={f.fssai} onChange={set('fssai')} error={fields.fssai} maxLength={14} hint="Optional now; needed before going live." />
        <Field label="Branch or area" value={f.outletName} onChange={set('outletName')} error={fields.outletName} hint="Outlet name, like Koregaon Park. Defaults to the restaurant name." />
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
        <SelectField
          label="Plan"
          value={f.planId}
          onChange={set('planId')}
          error={fields.planId}
          options={plans.length ? plans.map((p) => ({ value: p.id, label: planLabel(p) })) : [{ value: 'starter', label: 'Starter' }]}
          hint="The free trial starts when the restaurant goes live."
        />
        <SelectField
          label="Template"
          value={f.templateKey}
          onChange={set('templateKey')}
          error={fields.templateKey}
          disabled={Boolean(draftId)}
          options={[{ value: '', label: 'No template (empty menu)' }, ...templates.map((t) => ({ value: t.key, label: t.name }))]}
          hint={tpl ? `${tpl.summary.items} sample items, ${tpl.summary.tables} tables, ${tpl.summary.stations}, ${tpl.summary.printerWidth} mm printer.` : 'A sample menu, tables and stations to start from.'}
        />
      </div>
      {!draftId ? (
        <div className="g2">
          <SelectField label="Level" value={level} onChange={(e) => setLevel(e.target.value)} error={fields.level} options={LEVELS}
            hint="Without a level the restaurant gets every built feature. Change it later on the restaurant page." />
          <fieldset className="field">
            <legend>Packs</legend>
            {Object.entries(PACKS).map(([k, n]) => (
              <label key={k} className="radio">
                <input type="checkbox" checked={packs.includes(k)} onChange={(e) => setPacks((o) => (e.target.checked ? [...o, k] : o.filter((x) => x !== k)))} /> {n}
              </label>
            ))}
            {fields.packs ? <span className="field-error">{fields.packs}</span> : null}
          </fieldset>
        </div>
      ) : null}
      {!draftId && (
        <label className="radio">
          <input type="checkbox" checked={existingOwner} onChange={(e) => setExistingOwner(e.target.checked)} /> Owner already uses TableOS (add this restaurant to their account)
        </label>
      )}
      <div className="actions">
        {draftId ? (
          <button className="btn primary" type="button" disabled={busy} onClick={() => void submit(true)}>
            Save draft
          </button>
        ) : (
          <>
            <button className="btn primary" type="submit" disabled={busy}>
              Create
            </button>
            <button className="btn" type="button" disabled={busy} onClick={() => void submit(true)}>
              Save as draft
            </button>
          </>
        )}
        <button className="btn" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export interface GateRow {
  key: string;
  label: string;
  required: boolean;
  ok: boolean;
  hint: string;
}

/** Go-live checks: required rows must pass; the others are warnings. Shared by the control center and the owner's wizard. */
export function GateList({ rows, title }: { rows: GateRow[]; title: string }) {
  return (
    <section className="stack" aria-label={title}>
      <h3 className="section-title">{title}</h3>
      <ul className="plain-list gate-list">
        {rows.map((g) => (
          <li key={g.key} className={g.ok ? 'ok' : g.required ? 'missing' : 'warn'}>
            <Icon name={g.ok ? 'check_circle' : g.required ? 'cancel' : 'warning'} />
            <span>
              <strong>{g.label}</strong>
              <span className="muted"> {g.ok ? 'Done' : g.required ? `Needed. ${g.hint}` : `Optional. ${g.hint}`}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface OnboardingInfo {
  stage: string;
  stageName: string;
  stageStartedAt: string;
  stageTimes: Record<string, string>;
  templateKey: string | null;
  templateVersion: number | null;
  createdByEmail: string | null;
  blockedReason: string | null;
  planId: string | null;
}
interface OnboardingRestaurant {
  id: string;
  name: string;
  status: 'draft' | 'active' | 'suspended';
  ownerJoined: boolean;
  ownerName: string | null;
  ownerPhone: string | null;
  ownerEmail: string | null;
  city: string | null;
  address: string;
  gstin: string | null;
  fssai: string | null;
  outletCode: string;
}

/** Onboarding stage, template and plan on the restaurant page, with draft and invite actions. */
export function OnboardingCard({ id, canAct, onChanged }: { id: string; canAct: boolean; onChanged: () => Promise<void> | void }) {
  const [data, setData] = useState<{ restaurant: OnboardingRestaurant; onboarding: OnboardingInfo | null; gate?: GateRow[] | null } | null>(null);
  const [invite, setInvite] = useState<InviteShareBody | null>(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const load = async () => {
    try {
      setData(await get(`/api/admin/restaurants/${id}/onboarding`));
    } catch (e) {
      setError(errorText(e, 'Could not load onboarding.'));
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  async function act(path: string, fallback: string) {
    setError('');
    setNote('');
    try {
      const res = await post<InviteShareBody>(`/api/admin/restaurants/${id}/${path}`);
      setInvite(res);
      await load();
      await onChanged();
    } catch (e) {
      setError(errorText(e, fallback));
    }
  }
  if (!data) return error ? <Banner kind="error">{error}</Banner> : null;
  const { restaurant: r, onboarding: o } = data;
  return (
    <section className="card pad stack" aria-label="Onboarding">
      <div className="row">
        <h2 className="section-title">Onboarding</h2>
        {o ? (
          <span className={`chip ${o.stage === 'live' || o.stage === 'confirmed' ? 'free' : 'neutral'}`}>
            <Icon name={o.stage === 'draft' ? 'edit_note' : o.stage === 'live' || o.stage === 'confirmed' ? 'check_circle' : 'pending'} />
            {o.stageName}
          </span>
        ) : null}
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {o ? (
        <dl className="details">
          <dt>Contact person</dt>
          <dd>{[r.ownerName, r.ownerPhone, r.ownerEmail].filter(Boolean).join(' · ') || '—'}</dd>
          <dt>Template</dt>
          <dd>{o.templateKey ? `${o.templateKey} (version ${o.templateVersion})` : 'None'}</dd>
          <dt>Plan</dt>
          <dd>{o.planId ?? '—'}</dd>
          <dt>Created by</dt>
          <dd>{o.createdByEmail ?? '—'}</dd>
          {o.blockedReason ? (
            <>
              <dt>Blocked</dt>
              <dd>{o.blockedReason}</dd>
            </>
          ) : null}
        </dl>
      ) : (
        <p className="muted">This restaurant was set up before onboarding tracking.</p>
      )}
      {data.gate ? <GateList rows={data.gate} title="Go-live checks" /> : null}
      {r.status === 'draft' ? (
        <Banner kind="warn">This is a draft. Nothing has been sent to the owner. Prepare the menu, tables and staff, then press Create restaurant on the day.</Banner>
      ) : null}
      {canAct ? (
        <div className="actions">
          {r.status === 'draft' ? (
            <>
              <button className="btn primary" onClick={() => void act('create', 'Could not create the restaurant.')}>
                <Icon name="send" />
                Create restaurant and invite owner
              </button>
              <button className="btn" onClick={() => setEditing(!editing)}>
                <Icon name="edit" />
                Edit draft
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {r.status !== 'draft' && !r.ownerJoined ? (
        <div className="actions">
          <button className="btn" onClick={() => void act('invites/resend', 'Could not send the invite again.')}>
            <Icon name="forward_to_inbox" />
            Send invite again
          </button>
        </div>
      ) : null}
      {editing ? (
        <QuickCreateForm
          draftId={r.id}
          initial={{
            name: r.name, ownerName: r.ownerName ?? '', ownerPhone: r.ownerPhone ?? '', ownerEmail: r.ownerEmail ?? '', city: r.city ?? '',
            address: r.address === r.city ? '' : r.address, gstin: r.gstin ?? '', fssai: r.fssai ?? '', outletCode: r.outletCode, planId: o?.planId ?? 'starter',
            templateKey: o?.templateKey ?? '',
          }}
          onCancel={() => setEditing(false)}
          onDone={async (res) => {
            setEditing(false);
            setNote(res.message);
            await load();
            await onChanged();
          }}
        />
      ) : null}
      {invite ? <InviteShare invite={invite} /> : null}
    </section>
  );
}

interface TemplateFull extends TemplateOption {
  builtin: boolean;
  active: boolean;
  updatedAt: string;
  data: {
    menuCsv: string;
    tables: string;
    seats: number;
    stations: string[];
    printerWidth: 58 | 80;
    staffRoles: { manager: number; cashier: number; waiter: number };
    outsideGst: string[];
  };
}

function TemplateEditor({ t, onCancel, onSaved }: { t: TemplateFull | null; onCancel: () => void; onSaved: (msg: string) => Promise<void> }) {
  const [f, setF] = useState({
    key: t?.key ?? '',
    name: t?.name ?? '',
    description: t?.description ?? '',
    tables: t?.data.tables ?? 'T1-T10',
    seats: String(t?.data.seats ?? 4),
    stations: (t?.data.stations ?? ['Kitchen']).join(', '),
    printerWidth: String(t?.data.printerWidth ?? 80),
    manager: String(t?.data.staffRoles.manager ?? 0),
    cashier: String(t?.data.staffRoles.cashier ?? 1),
    waiter: String(t?.data.staffRoles.waiter ?? 2),
    outsideGst: (t?.data.outsideGst ?? []).join(', '),
    menuCsv: t?.data.menuCsv ?? 'category,item,variant,price,gst_rate,addons\n',
    active: t?.active ?? true,
  });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((o) => ({ ...o, [k]: e.target.value }));
  async function save(e: FormEvent) {
    e.preventDefault();
    setFields({});
    setError('');
    const body = {
      key: f.key, name: f.name, description: f.description, active: f.active,
      data: {
        menuCsv: f.menuCsv, tables: f.tables, seats: Number(f.seats), stations: f.stations.split(',').map((x) => x.trim()).filter(Boolean),
        printerWidth: Number(f.printerWidth), staffRoles: { manager: Number(f.manager), cashier: Number(f.cashier), waiter: Number(f.waiter) },
        outsideGst: f.outsideGst.split(',').map((x) => x.trim()).filter(Boolean),
      },
    };
    try {
      const res = t ? await patch(`/api/admin/templates/${t.key}`, body) : await post('/api/admin/templates', body);
      await onSaved(res.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(errorText(err, 'Could not save the template.'));
    }
  }
  return (
    <form className="card pad stack" onSubmit={save} aria-label={t ? `Edit template ${t.name}` : 'New template'} noValidate>
      <b>{t ? `Edit ${t.name}` : 'New template'}</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {Object.keys(fields).length ? <Banner kind="error">Fix the fields marked below, then save again.</Banner> : null}
      <div className="g2">
        {!t ? <Field label="Key" value={f.key} onChange={set('key')} error={fields.key} hint="Lowercase letters, digits or _, like cloud_kitchen. Cannot change later." /> : null}
        <Field label="Template name" value={f.name} onChange={set('name')} error={fields.name} />
        <Field label="Description" value={f.description} onChange={set('description')} error={fields.description} />
        <Field label="Tables" value={f.tables} onChange={set('tables')} error={fields.tables} hint="Ranges like T1-T10, P1-P4." />
        <Field label="Seats per table" inputMode="numeric" value={f.seats} onChange={set('seats')} error={fields.seats} />
        <Field label="Kitchen stations" value={f.stations} onChange={set('stations')} error={fields.stations} hint="Comma separated, like Kitchen, Bar." />
        <SelectField label="Printer width" value={f.printerWidth} onChange={set('printerWidth')} error={fields.printerWidth} options={[{ value: '80', label: '80 mm' }, { value: '58', label: '58 mm' }]} />
        <Field label="Managers" inputMode="numeric" value={f.manager} onChange={set('manager')} error={fields.staffRoles} />
        <Field label="Cashiers" inputMode="numeric" value={f.cashier} onChange={set('cashier')} />
        <Field label="Waiters" inputMode="numeric" value={f.waiter} onChange={set('waiter')} />
        <Field label="Outside GST items" value={f.outsideGst} onChange={set('outsideGst')} hint="Comma separated item names (alcohol). The owner is asked to review them." />
      </div>
      <TextAreaField
        label="Sample menu (CSV)"
        rows={10}
        value={f.menuCsv}
        onChange={set('menuCsv')}
        error={fields.menuCsv}
        hint="Same format as the menu import: category,item,variant,price,gst_rate,addons."
      />
      <label className="row" style={{ justifyContent: 'flex-start', gap: 'var(--s2)' }}>
        <input type="checkbox" checked={f.active} onChange={(e) => setF((o) => ({ ...o, active: e.target.checked }))} />
        Offer this template when creating restaurants
      </label>
      <div className="actions">
        <button className="btn primary" type="submit">Save template</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Templates (docs/onboarding-plan.md 7.2): everyone reads; super admins edit and add. Saving makes a new version. */
export function TemplatesPage({ canEdit, nav }: { canEdit: boolean; nav: ReactNode }) {
  const [list, setList] = useState<TemplateFull[] | null>(null);
  const [editing, setEditing] = useState<TemplateFull | 'new' | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = async () => {
    try {
      setList((await get<{ templates: TemplateFull[] }>('/api/admin/templates?all=1')).templates);
    } catch (e) {
      setError(errorText(e, 'Could not load templates.'));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  return (
    <div className="stack">
      {nav}
      <div className="row toolbar">
        <h1 className="page-title">Templates</h1>
        {canEdit ? (
          <div className="actions">
            <button className="btn primary" onClick={() => setEditing('new')}>
              <Icon name="add" />
              New template
            </button>
          </div>
        ) : null}
      </div>
      <p className="muted">A template gives a new restaurant a sample menu with GST rates, tables, kitchen stations, a printer size and suggested staff. GST rates are defaults for the owner to check.</p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {editing ? (
        <TemplateEditor
          t={editing === 'new' ? null : editing}
          onCancel={() => setEditing(null)}
          onSaved={async (msg) => {
            setEditing(null);
            setNote(msg);
            await load();
          }}
        />
      ) : null}
      {!list ? (
        <p className="muted">Loading templates…</p>
      ) : (
        <div className="tpl-grid">
          {list.map((t) => (
            <section key={t.key} className="card pad stack" aria-label={`Template ${t.name}`}>
              <div className="row">
                <h2 className="section-title">{t.name}</h2>
                <span className={`chip ${t.active ? 'free' : 'neutral'}`}>
                  <Icon name={t.active ? 'check_circle' : 'block'} />
                  {t.active ? 'Offered' : 'Off'}
                </span>
              </div>
              <p className="muted">{t.description}</p>
              <dl className="details">
                <dt>Menu</dt>
                <dd>{t.summary.items} items in {t.summary.categories} categories</dd>
                <dt>Tables</dt>
                <dd>{t.summary.tables} ({t.data.tables})</dd>
                <dt>Stations</dt>
                <dd>{t.summary.stations}</dd>
                <dt>Printer</dt>
                <dd>{t.summary.printerWidth} mm</dd>
                <dt>Version</dt>
                <dd>{t.version}{t.builtin ? ' · built in' : ''}</dd>
              </dl>
              {t.data.outsideGst.length ? <Banner kind="warn">{t.data.outsideGst.length} items are outside GST (alcohol). The owner reviews them before going live.</Banner> : null}
              {canEdit ? (
                <div>
                  <button className="btn" onClick={() => setEditing(t)} aria-label={`Edit ${t.name}`}>
                    <Icon name="edit" />
                    Edit
                  </button>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Copy setup (docs/onboarding-plan.md 7.4): menu, table layout, kitchen stations and printer from another restaurant's
 * outlet, found by its outlet code. Never staff or PINs. Audited.
 */
export function CopySetupCard({ id }: { id: string }) {
  const [code, setCode] = useState('');
  const [parts, setParts] = useState<string[]>(['menu', 'tables', 'stations', 'printer']);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const PARTS: [string, string][] = [['menu', 'Menu'], ['tables', 'Table layout'], ['stations', 'Kitchen stations'], ['printer', 'Printer settings']];
  const toggle = (k: string) => setParts((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setFields({});
    setError('');
    setNote('');
    try {
      setNote((await post<{ message: string }>(`/api/admin/restaurants/${id}/copy-setup`, { fromOutletCode: code, parts })).message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(errorText(err, 'Could not copy the setup.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Copy setup" noValidate>
      <h2 className="section-title">Copy setup</h2>
      <p className="muted small" style={{ margin: 0 }}>From another restaurant's outlet. Staff and PINs are never copied.</p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      <Field label="Copy from" value={code} maxLength={4} onChange={(e) => setCode(e.target.value.toUpperCase())} error={fields.fromOutletCode} hint="The other outlet's code, like DEMO." />
      <fieldset className="prices">
        <legend>What to copy</legend>
        {PARTS.map(([k, label]) => (
          <label className="radio" key={k}>
            <input type="checkbox" checked={parts.includes(k)} onChange={() => toggle(k)} /> {label}
          </label>
        ))}
        {fields.parts ? <span className="field-error">{fields.parts}</span> : null}
      </fieldset>
      <div>
        <button className="btn" type="submit" disabled={busy}>Copy setup</button>
      </div>
    </form>
  );
}

// ---------- onboarding board (docs/onboarding-plan.md 10 and 12) ----------

interface CareRow {
  key: string;
  day: number;
  label: string;
  ok: boolean;
  source: 'data' | 'agent' | null;
  note: string | null;
}
interface BoardRow {
  id: string;
  name: string;
  outletCode: string;
  agent: string | null;
  stage: string;
  stageName: string;
  minutesInStage: number;
  totalMinutes: number | null;
  firstRealBillAt: string | null;
  blockedReason: string | null;
  lastActivityAt: string;
  stuck: boolean;
  oldDraft: boolean;
  care: CareRow[] | null;
}
interface Board {
  rows: BoardRow[];
  tiles: {
    inOnboarding: number;
    stuck: number;
    measured: number;
    averageMinutes: number | null;
    medianMinutes: number | null;
    withinTargetPct: number | null;
    topBlockedStep: string | null;
  };
}

/** "45 min", "3 h 5 min", "2 days 4 h". */
export function duration(min: number | null) {
  if (min === null) return '—';
  if (min < 60) return `${min} min`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
  const d = Math.floor(min / (24 * 60));
  const h = Math.floor((min % (24 * 60)) / 60);
  return `${d} day${d === 1 ? '' : 's'}${h ? ` ${h} h` : ''}`;
}
const clock = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Every restaurant from draft to live (and confirmed in the last 7 days), with time per stage and first-week care. */
export function OnboardingBoardPage({ nav }: { nav: ReactNode }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [invite, setInvite] = useState<InviteShareBody | null>(null);
  const load = async () => {
    try {
      setBoard(await get<Board>('/api/admin/onboarding/board'));
    } catch (e) {
      setError(errorText(e, 'Could not load the onboarding board.'));
    }
  };
  useEffect(() => {
    void load();
  }, []);
  async function act(path: string, body: Record<string, unknown> | undefined, fallback: string) {
    setError('');
    setNote('');
    try {
      const r = await post<{ message: string } & Partial<InviteShareBody>>(path, body);
      if (r.inviteLink) setInvite(r as InviteShareBody);
      setNote(r.message);
      await load();
      return true;
    } catch (e) {
      setError(errorText(e, fallback));
      return false;
    }
  }
  const t = board?.tiles;
  return (
    <div className="stack">
      {nav}
      <h1 className="page-title">Onboarding board</h1>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {invite ? <InviteShare invite={invite} /> : null}
      {t ? (
        <section className="kpis" aria-label="Onboarding summary">
          <div className="card pad kpi"><span className="muted">In onboarding</span><b>{t.inOnboarding}</b></div>
          <div className="card pad kpi"><span className="muted">Stuck over 24 h</span><b>{t.stuck}</b></div>
          <div className="card pad kpi">
            <span className="muted">Create to first bill (median, last {t.measured})</span>
            <b>{duration(t.medianMinutes)}</b>
            <span className="muted small">Average {duration(t.averageMinutes)}</span>
          </div>
          <div className="card pad kpi"><span className="muted">Within 20 minutes</span><b>{t.withinTargetPct === null ? '—' : `${t.withinTargetPct}%`}</b></div>
          <div className="card pad kpi"><span className="muted">Most common blocked step</span><b>{t.topBlockedStep ?? 'None'}</b></div>
        </section>
      ) : null}
      {board && !board.rows.length ? <p className="muted">No restaurants are onboarding right now.</p> : null}
      <div className="board-rows stack">
        {board?.rows.map((r) => <BoardCard key={r.id} r={r} act={act} />)}
      </div>
    </div>
  );
}

function BoardCard({ r, act }: { r: BoardRow; act: (path: string, body: Record<string, unknown> | undefined, fallback: string) => Promise<boolean> }) {
  const [blocking, setBlocking] = useState(false);
  const [reason, setReason] = useState('');
  const base = `/api/admin/restaurants/${r.id}`;
  const live = r.stage === 'live' || r.stage === 'confirmed';
  const allCare = r.care?.every((c) => c.ok) ?? false;
  return (
    <article className={`card pad stack board-card${r.stuck ? ' stuck' : ''}`} aria-label={`${r.name} (${r.outletCode})`}>
      <div className="row">
        <h2 className="section-title">
          <Link to={`/restaurants/${r.id}`}>{r.name}</Link> <span className="muted">({r.outletCode})</span>
        </h2>
        <div className="actions">
          <span className={`chip ${live ? 'free' : 'neutral'}`}>{r.stageName}</span>
          {r.stuck ? <span className="chip busy"><Icon name="schedule" /> Stuck</span> : null}
          {r.oldDraft ? <span className="chip busy"><Icon name="hourglass_bottom" /> Draft over 30 days</span> : null}
          {r.blockedReason ? <span className="chip billed"><Icon name="block" /> Blocked</span> : null}
        </div>
      </div>
      <dl className="details">
        <dt>Agent</dt>
        <dd>{r.agent ?? 'Not assigned'}</dd>
        <dt>In this stage</dt>
        <dd>{duration(r.minutesInStage)}</dd>
        <dt>{r.firstRealBillAt ? 'Create to first real bill' : 'Since create'}</dt>
        <dd>{duration(r.totalMinutes)}</dd>
        {r.firstRealBillAt ? (
          <>
            <dt>First real bill</dt>
            <dd>{clock(r.firstRealBillAt)}</dd>
          </>
        ) : null}
        {r.blockedReason ? (
          <>
            <dt>Blocked because</dt>
            <dd>{r.blockedReason}</dd>
          </>
        ) : null}
        <dt>Last activity</dt>
        <dd>{clock(r.lastActivityAt)}</dd>
      </dl>
      <div className="actions">
        {r.stage === 'created' ? (
          <button className="btn small" onClick={() => void act(`${base}/invites/resend`, undefined, 'Could not send the invite again.')}>
            <Icon name="forward_to_inbox" /> Resend invite
          </button>
        ) : null}
        <Link className="btn small" to={`/restaurants/${r.id}`}><Icon name="visibility" /> Open (view as owner, new link)</Link>
        {r.stage !== 'draft' ? (
          <a className="btn small" href={`${base}/welcome-kit.pdf`} download><Icon name="picture_as_pdf" /> Welcome kit (PDF)</a>
        ) : null}
        {r.blockedReason ? (
          <button className="btn small" onClick={() => void act(`${base}/onboarding/unblock`, undefined, 'Could not clear the block.')}>
            <Icon name="lock_open" /> Unblock
          </button>
        ) : (
          <button className="btn small" aria-expanded={blocking} onClick={() => setBlocking(!blocking)}>
            <Icon name="block" /> Mark blocked
          </button>
        )}
      </div>
      {blocking && !r.blockedReason ? (
        <form
          className="row-left"
          aria-label={`Mark ${r.name} blocked`}
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act(`${base}/onboarding/block`, { reason }, 'Could not mark it blocked.')) {
              setBlocking(false);
              setReason('');
            }
          }}
        >
          <Field label="What is blocking it" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          <button className="btn primary small" type="submit">Save</button>
        </form>
      ) : null}
      {r.care ? (
        <section className="stack" aria-label={`First-week care for ${r.name}`}>
          <h3 className="section-title">First-week care</h3>
          <ul className="plain-list care-list">
            {r.care.map((c) => (
              <li key={c.key}>
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={c.ok}
                    disabled={c.source === 'data' || r.stage === 'confirmed'}
                    onChange={(e) => void act(`${base}/care/${c.key}`, { done: e.target.checked }, 'Could not save the check.')}
                  />{' '}
                  Day {c.day}: {c.label}
                </label>
                <span className="muted small">
                  {c.source === 'data' ? ' From the data.' : c.source === 'agent' ? ' Ticked by an agent.' : ''}
                  {c.note && !c.ok ? ` ${c.note}` : ''}
                </span>
              </li>
            ))}
          </ul>
          {r.stage === 'live' ? (
            <div className="row-left">
              <button className="btn primary" disabled={!allCare} onClick={() => void act(`${base}/confirm`, undefined, 'Could not confirm go-live.')}>
                <Icon name="verified" /> Go-live confirmed
              </button>
              {!allCare ? <span className="muted">Every check must be ticked first.</span> : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </article>
  );
}
