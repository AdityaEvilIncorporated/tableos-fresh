import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, api, del, errorText, get, patch, post, put } from '../api.ts';
import { Banner, Field, Icon, Loading, SelectField } from '../components/ui.tsx';
import { MODULE_NAMES } from '../pos/FeaturesPage.tsx';
import { AdminNav, isSuper, useAdmin } from './Restaurants.tsx';

const day = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const paise = (rupees: string) => (rupees.trim() === '' ? null : Math.round(Number(rupees) * 100));
const rupees = (p: number) => String(p / 100);
/** A date input's value (yyyy-mm-dd) as the start of that day in UTC, as the server bills by day. */
const dateValue = (v: string) => (v ? `${v}T00:00:00.000Z` : null);

const fieldsOf = (e: unknown) => (e instanceof ApiError ? e.fields : {});

interface Price {
  monthlyPaise: number;
  usageRatePaise: number;
  usageCap: number | null;
}
interface PriceItem {
  key: string;
  name: string;
  kind: 'plan' | 'level' | 'pack' | 'usage';
  current: Price;
  scheduled: (Price & { effectiveFrom: string; reason: string })[];
  history: (Price & { effectiveFrom: string; reason: string; by: string; at: string })[];
}

const KIND_NAMES: Record<PriceItem['kind'], string> = { level: 'Levels', pack: 'Packs', usage: 'Usage add-ons', plan: 'Older plans' };
const priceText = (p: Price) =>
  `${formatPaise(p.monthlyPaise)} a month${p.usageRatePaise ? ` + ${formatPaise(p.usageRatePaise)} each${p.usageCap ? ` (cap ${p.usageCap} a month)` : ''}` : ''}`;

// ---------- price list (Plans page, super admins change) ----------

function PriceEditor({ item, onDone, onCancel }: { item: PriceItem; onDone: (m: string) => Promise<void>; onCancel: () => void }) {
  const [f, setF] = useState({
    monthly: rupees(item.current.monthlyPaise), rate: rupees(item.current.usageRatePaise), cap: item.current.usageCap?.toString() ?? '',
    from: '', reason: '', existing: true,
  });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((o) => ({ ...o, [k]: e.target.value }));
  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await put<{ message: string }>('/api/admin/prices', {
        itemKey: item.key, monthlyPaise: paise(f.monthly), usageRatePaise: paise(f.rate) ?? 0, usageCap: f.cap || null,
        effectiveFrom: dateValue(f.from), reason: f.reason, applyToExisting: f.existing,
      });
      await onDone(r.message);
    } catch (err) {
      setFields(fieldsOf(err));
      setError(Object.keys(fieldsOf(err)).length ? '' : errorText(err, 'Could not save the price.'));
    }
  }
  return (
    <form className="price-form stack" onSubmit={save} aria-label={`Change price of ${item.name}`} noValidate>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Price a month (₹)" inputMode="decimal" value={f.monthly} onChange={set('monthly')} error={fields.monthlyPaise} />
        {item.kind === 'usage' ? (
          <>
            <Field label="Price for each use (₹)" inputMode="decimal" value={f.rate} onChange={set('rate')} error={fields.usageRatePaise} />
            <Field label="Monthly cap (uses)" inputMode="numeric" value={f.cap} onChange={set('cap')} error={fields.usageCap} hint="Empty for no cap." />
          </>
        ) : null}
        <Field label="Starts on" type="date" value={f.from} onChange={set('from')} error={fields.effectiveFrom} hint="Empty for today." />
      </div>
      <Field label="Why the price changes" value={f.reason} maxLength={500} onChange={set('reason')} error={fields.reason} />
      <label className="row" style={{ justifyContent: 'flex-start', gap: 'var(--s2)' }}>
        <input type="checkbox" checked={f.existing} onChange={(e) => setF((o) => ({ ...o, existing: e.target.checked }))} />
        Move restaurants that have it now to this price at their next billing cycle
      </label>
      <p className="muted hint" style={{ margin: 0 }}>
        Restaurants with a custom price keep it. Invoices already issued never change.
      </p>
      <div className="actions">
        <button className="btn primary" type="submit">Save price</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** The live price list: every level, pack and usage add-on, with scheduled changes and history. */
export function PriceListSection({ canEdit }: { canEdit: boolean }) {
  const [items, setItems] = useState<PriceItem[] | null>(null);
  const [editing, setEditing] = useState('');
  const [open, setOpen] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setItems((await get<{ items: PriceItem[] }>('/api/admin/prices')).items);
    } catch (e) {
      setError(errorText(e, 'Could not load the price list.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section className="card pad stack" aria-label="Price list">
      <h2 className="section-title">Price list</h2>
      <p className="muted" style={{ margin: 0 }}>
        Prices apply from the date you choose. A restaurant keeps the price it started on until you move it. Prices are ₹0 until set.
      </p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!items ? <Loading label="Loading prices…" /> : null}
      {items
        ? (Object.keys(KIND_NAMES) as PriceItem['kind'][]).filter((k) => items.some((i) => i.kind === k)).map((k) => (
            <div key={k} className="stack">
              <h3 className="section-title">{KIND_NAMES[k]}</h3>
              <ul className="feature-list">
                {items.filter((i) => i.kind === k).map((i) => (
                  <li key={i.key}>
                    <div className="row">
                      <span>
                        <b>{i.name}</b> <span className="money">{priceText(i.current)}</span>
                        {i.scheduled.map((s) => (
                          <span key={s.effectiveFrom} className="muted hint">
                            From {day(s.effectiveFrom)}: {priceText(s)}
                          </span>
                        ))}
                      </span>
                      <span className="actions">
                        <button className="btn small" type="button" aria-expanded={open === i.key} onClick={() => setOpen(open === i.key ? '' : i.key)}>
                          History<span className="sr-only"> of {i.name}</span>
                        </button>
                        {canEdit ? (
                          <button className="btn small" type="button" onClick={() => setEditing(i.key)}>
                            Change<span className="sr-only"> price of {i.name}</span>
                          </button>
                        ) : null}
                      </span>
                    </div>
                    {open === i.key ? (
                      i.history.length ? (
                        <ul className="feed">
                          {i.history.map((h) => (
                            <li key={h.at + h.effectiveFrom}>
                              From {day(h.effectiveFrom)}: <span className="money">{priceText(h)}</span> <span className="muted">· {h.reason} · {h.by}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="muted">No changes yet.</p>
                      )
                    ) : null}
                    {editing === i.key ? (
                      <PriceEditor
                        item={i}
                        onCancel={() => setEditing('')}
                        onDone={async (m) => {
                          setEditing('');
                          setNote(m);
                          await load();
                        }}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))
        : null}
    </section>
  );
}

// ---------- one restaurant: prices and invoice preview ----------

interface RestaurantPrices {
  items: (Price & { itemKey: string; name: string; source: 'list' | 'locked' | 'custom' })[];
  history: (Price & { itemKey: string; kind: string; effectiveFrom: string; reason: string; by: string })[];
  pending: { description: string; amountPaise: number }[];
  nextCycle: string;
}
interface InvoicePreview {
  periodStart: string;
  periodEnd: string;
  lines: { description: string; periodStart: string; periodEnd: string; amountPaise: number }[];
  totalPaise: number;
}
const SOURCE: Record<string, string> = { list: 'List price', locked: 'Price when started', custom: 'Custom price' };

export function RestaurantPricesCard({ id }: { id: string }) {
  const me = useAdmin();
  const [v, setV] = useState<RestaurantPrices | null>(null);
  const [inv, setInv] = useState<InvoicePreview | null>(null);
  const [months, setMonths] = useState('1');
  const [custom, setCustom] = useState(false);
  const [f, setF] = useState({ itemKey: '', monthly: '', from: '', reason: '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const [p, i] = await Promise.all([
        get<RestaurantPrices>(`/api/admin/restaurants/${id}/prices`),
        get<InvoicePreview>(`/api/admin/restaurants/${id}/invoices/preview?months=${months}`).catch(() => null),
      ]);
      setV(p);
      setInv(i);
    } catch (e) {
      setError(errorText(e, 'Could not load prices.'));
    }
  }, [id, months]);
  useEffect(() => {
    void load();
  }, [load]);
  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await post<{ message: string }>(`/api/admin/restaurants/${id}/prices`, {
        itemKey: f.itemKey, monthlyPaise: paise(f.monthly), effectiveFrom: dateValue(f.from), reason: f.reason,
      });
      setNote(r.message);
      setError('');
      setFields({});
      setCustom(false);
      await load();
    } catch (err) {
      setFields(fieldsOf(err));
      setError(Object.keys(fieldsOf(err)).length ? '' : errorText(err, 'Could not save the price.'));
    }
  }
  async function useList(itemKey: string) {
    try {
      const r = await post<{ message: string }>(`/api/admin/restaurants/${id}/prices`, { useList: true, itemKey, reason: 'Moved to the list price' });
      setNote(r.message);
      await load();
    } catch (err) {
      setError(errorText(err, 'Could not move to the list price.'));
    }
  }
  if (!v) return error ? <Banner kind="error">{error}</Banner> : <Loading label="Loading prices…" />;
  return (
    <section className="card pad stack" aria-label="Prices and invoice">
      <div className="row toolbar">
        <h2 className="section-title">Prices and invoice</h2>
        {isSuper(me) && !custom ? (
          <button className="btn" type="button" onClick={() => { setCustom(true); setF({ itemKey: v.items[0]?.itemKey ?? '', monthly: '', from: '', reason: '' }); }}>
            <Icon name="sell" />
            Custom price
          </button>
        ) : null}
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {v.items.length ? (
        <ul className="feature-list">
          {v.items.map((i) => (
            <li key={i.itemKey} className="row">
              <span>
                <b>{i.name}</b> <span className="money">{priceText(i)}</span> <span className="muted">· {SOURCE[i.source] ?? i.source}</span>
              </span>
              {isSuper(me) && i.source === 'custom' ? (
                <button className="btn small" type="button" onClick={() => useList(i.itemKey)}>
                  Use list price<span className="sr-only"> for {i.name}</span>
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No plan, level or pack yet.</p>
      )}
      <p className="muted" style={{ margin: 0 }}>Next billing cycle starts {day(v.nextCycle)}.</p>
      {custom ? (
        <form className="price-form stack" onSubmit={save} aria-label="Custom price" noValidate>
          <div className="g2">
            <SelectField label="For" value={f.itemKey} onChange={(e) => setF({ ...f, itemKey: e.target.value })} error={fields.itemKey}
              options={v.items.map((i) => ({ value: i.itemKey, label: i.name }))} />
            <Field label="Price a month (₹)" inputMode="decimal" value={f.monthly} onChange={(e) => setF({ ...f, monthly: e.target.value })} error={fields.monthlyPaise} />
            <Field label="Starts on" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} error={fields.effectiveFrom} hint="Empty for the next billing cycle." />
          </div>
          <Field label="Reason" value={f.reason} maxLength={500} onChange={(e) => setF({ ...f, reason: e.target.value })} error={fields.reason} />
          <div className="actions">
            <button className="btn primary" type="submit">Save custom price</button>
            <button className="btn" type="button" onClick={() => setCustom(false)}>Cancel</button>
          </div>
        </form>
      ) : null}
      {v.pending.length ? (
        <>
          <h3 className="section-title">Charges for the next invoice</h3>
          <ul className="feed">
            {v.pending.map((p, n) => (
              <li key={n}>
                {p.description} <span className="money">{formatPaise(p.amountPaise)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="row toolbar">
        <h3 className="section-title">Invoice preview</h3>
        <SelectField label="Months" value={months} onChange={(e) => setMonths(e.target.value)}
          options={['1', '3', '6', '12'].map((m) => ({ value: m, label: m }))} />
      </div>
      {inv ? (
        <div className="scroll-x" tabIndex={0} aria-label="Invoice preview">
          <table className="tbl">
            <thead>
              <tr>
                <th>Line</th>
                <th>Period</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {inv.lines.map((l, n) => (
                <tr key={n}>
                  <td>{l.description}</td>
                  <td>{day(l.periodStart)} to {day(l.periodEnd)}</td>
                  <td className="num money">{formatPaise(l.amountPaise)}</td>
                </tr>
              ))}
              <tr>
                <td colSpan={2}><b>Total</b></td>
                <td className="num money"><b>{formatPaise(inv.totalPaise)}</b></td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">Nothing to invoice yet.</p>
      )}
      {v.history.length ? (
        <details>
          <summary>Price history</summary>
          <ul className="feed">
            {v.history.map((h, n) => (
              <li key={n}>
                {h.itemKey} from {day(h.effectiveFrom)}: <span className="money">{priceText(h)}</span> <span className="muted">· {h.reason} · {h.by}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

// ---------- one restaurant: features ----------

interface AdminFeature {
  key: string;
  name: string;
  module: string;
  built: boolean;
  on: boolean;
  reason: string | null;
  message?: string;
  entitled: boolean;
  switch: boolean | null;
}
interface AdminFeatures {
  level: number | null;
  levelName: string | null;
  businessType: string | null;
  grandfathered: boolean;
  features: AdminFeature[];
  addons: { addonKey: string; startedAt: string; endsAt: string | null; approvedBy: string | null }[];
  overrides: { featureKey: string; outletId: string | null; enabled: boolean; limitValue: number | null; expiresAt: string | null; reason: string; createdBy: string }[];
}
interface Preview {
  changes: { key: string; name: string; built: boolean; from: boolean; to: boolean }[];
  priceFromPaise: number;
  priceToPaise: number;
  suggestedPacks: string[];
}

export const LEVELS = [
  { value: '', label: 'Every built feature (no level)' },
  { value: '1', label: 'Level 1 Basic' },
  { value: '2', label: 'Level 2 Standard' },
  { value: '3', label: 'Level 3 Full service' },
  { value: '4', label: 'Level 4 Connected' },
  { value: '5', label: 'Level 5 Automated' },
];
export const BUSINESS_TYPES = [
  { value: '', label: 'Not set' },
  { value: 'cafe', label: 'Cafe' },
  { value: 'dhaba', label: 'Dhaba' },
  { value: 'fine_dining', label: 'Fine dining' },
  { value: 'qsr', label: 'Quick service' },
  { value: 'bar', label: 'Bar' },
];
export const PACKS: Record<string, string> = { cafe: 'Cafe', outlet: 'Outlet', bar: 'Bar' };

export function FeaturesCard({ id, canSwitch }: { id: string; canSwitch: boolean }) {
  const me = useAdmin();
  const sup = isSuper(me);
  const [v, setV] = useState<AdminFeatures | null>(null);
  const [level, setLevel] = useState('');
  const [btype, setBtype] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pack, setPack] = useState('');
  const [ov, setOv] = useState({ featureKey: '', enabled: 'true', reason: '', expiresAt: '' });
  const [ovFields, setOvFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const f = await get<AdminFeatures>(`/api/admin/restaurants/${id}/features`);
      setV(f);
      setLevel(f.level?.toString() ?? '');
      setBtype(f.businessType ?? '');
    } catch (e) {
      setError(errorText(e, 'Could not load features.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  const run = async (fn: () => Promise<{ message?: string } | unknown>, done: string) => {
    try {
      const r = (await fn()) as { message?: string };
      setNote(r?.message ?? done);
      setError('');
      await load();
      return true;
    } catch (e) {
      setError(errorText(e, 'That did not work.'));
      return false;
    }
  };
  async function showPreview() {
    try {
      setPreview(await get<Preview>(`/api/admin/restaurants/${id}/features/preview?level=${level || 'none'}&businessType=${btype || 'none'}`));
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not preview the change.'));
    }
  }
  if (!v) return error ? <Banner kind="error">{error}</Banner> : <Loading label="Loading features…" />;
  const built = v.features.filter((f) => f.built);
  const modules = Object.keys(MODULE_NAMES).filter((m) => built.some((f) => f.module === m));
  const activePacks = v.addons.map((a) => a.addonKey);
  return (
    <section className="card pad stack" aria-label="Features">
      <h2 className="section-title">Features</h2>
      <p className="muted" style={{ margin: 0 }}>
        {v.level ? `Level ${v.levelName}` : 'No level: every built feature'}
        {v.businessType ? ` · ${BUSINESS_TYPES.find((b) => b.value === v.businessType)?.label}` : ''}
        {v.grandfathered ? ' · Grandfathered' : ''} · {built.filter((f) => f.on).length} of {built.length} on
      </p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {canSwitch ? (
        <div className="stack">
          <div className="g2">
            <SelectField label="Level" value={level} onChange={(e) => { setLevel(e.target.value); setPreview(null); }} options={LEVELS} />
            <SelectField label="Business type" value={btype} onChange={(e) => { setBtype(e.target.value); setPreview(null); }} options={BUSINESS_TYPES} />
          </div>
          <div className="actions">
            <button className="btn" type="button" onClick={showPreview}>Preview change</button>
            {preview ? (
              <button className="btn primary" type="button"
                onClick={async () => { if (await run(() => patch(`/api/admin/restaurants/${id}/level`, { level: level ? Number(level) : null, businessType: btype || null }), 'Level saved.')) setPreview(null); }}>
                Apply
              </button>
            ) : null}
          </div>
          {preview ? (
            <div className="stack" role="status">
              <p style={{ margin: 0 }}>
                Price {formatPaise(preview.priceFromPaise)} → {formatPaise(preview.priceToPaise)} a month. An upgrade is charged pro rata to the next billing cycle.
              </p>
              {preview.changes.filter((c) => c.built).length ? (
                <ul className="feed">
                  {preview.changes.filter((c) => c.built).map((c) => (
                    <li key={c.key}>{c.to ? 'Turns on' : 'Turns off'}: {c.name}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted" style={{ margin: 0 }}>No built feature changes.</p>
              )}
              {preview.suggestedPacks.filter((p) => !activePacks.includes(p)).length ? (
                <p className="muted" style={{ margin: 0 }}>Usual packs for this type: {preview.suggestedPacks.map((p) => PACKS[p] ?? p).join(', ')}.</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <h3 className="section-title">Packs and add-ons</h3>
      {v.addons.length ? (
        <ul className="feature-list">
          {v.addons.map((a) => (
            <li key={a.addonKey} className="row">
              <span>
                <b>{PACKS[a.addonKey] ? `${PACKS[a.addonKey]} pack` : a.addonKey}</b>{' '}
                <span className="muted">· since {day(a.startedAt)}{a.endsAt ? ` · ends ${day(a.endsAt)}` : ''}</span>
              </span>
              {sup && !a.endsAt ? (
                <button className="btn small" type="button" onClick={() => run(() => del(`/api/admin/restaurants/${id}/addons/${a.addonKey}`), 'Ending.')}>
                  End at next cycle<span className="sr-only"> for {a.addonKey}</span>
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted" style={{ margin: 0 }}>None.</p>
      )}
      {sup ? (
        <div className="row" style={{ justifyContent: 'flex-start', alignItems: 'flex-end', gap: 'var(--s3)' }}>
          <SelectField label="Add a pack" value={pack} onChange={(e) => setPack(e.target.value)}
            options={[{ value: '', label: 'Choose' }, ...Object.entries(PACKS).filter(([k]) => !activePacks.includes(k)).map(([k, n]) => ({ value: k, label: `${n} pack` })),
              ...v.features.filter((f) => f.key === 'photo_menu_import' || f.key === 'whatsapp_messages').filter((f) => !activePacks.includes(f.key)).map((f) => ({ value: f.key, label: f.name }))]} />
          <button className="btn" type="button" disabled={!pack} onClick={async () => { if (await run(() => post(`/api/admin/restaurants/${id}/addons`, { addonKey: pack }), 'Added.')) setPack(''); }}>
            Add
          </button>
        </div>
      ) : null}
      {modules.map((m) => (
        <details key={m} open={m === 'kitchen_print_cash'}>
          <summary>{MODULE_NAMES[m]} ({built.filter((f) => f.module === m && f.on).length} of {built.filter((f) => f.module === m).length} on)</summary>
          <ul className="feature-list">
            {built.filter((f) => f.module === m).map((f) => (
              <li key={f.key} className="row">
                <span>
                  <span className={`chip ${f.on ? 'free' : 'neutral'}`}>{f.on ? 'On' : 'Off'}</span> {f.name}
                  {!f.on && f.message ? <span className="muted hint">{f.message}</span> : null}
                </span>
                {canSwitch && f.entitled && f.reason !== 'kill_switch' ? (
                  <button className="btn small" type="button" aria-pressed={f.switch !== false}
                    onClick={() => run(() => put(`/api/admin/restaurants/${id}/features/switch`, { featureKey: f.key, enabled: f.switch === false }), 'Saved.')}>
                    {f.switch === false ? 'Switch on' : 'Switch off'}<span className="sr-only"> {f.name}</span>
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ))}
      <h3 className="section-title">Overrides</h3>
      {v.overrides.length ? (
        <ul className="feed">
          {v.overrides.map((o) => (
            <li key={o.featureKey + (o.outletId ?? '')}>
              <b>{v.features.find((f) => f.key === o.featureKey)?.name ?? o.featureKey}</b>: {o.limitValue != null ? `limit ${o.limitValue}` : o.enabled ? 'on' : 'off'}
              <span className="muted"> · {o.reason} · {o.createdBy}{o.expiresAt ? ` · until ${day(o.expiresAt)}` : ''}</span>{' '}
              {sup ? (
                <button className="btn small" type="button"
                  onClick={() => run(() => api('DELETE', `/api/admin/restaurants/${id}/features/overrides`, { featureKey: o.featureKey, outletId: o.outletId }), 'Override removed.')}>
                  Remove<span className="sr-only"> override for {o.featureKey}</span>
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted" style={{ margin: 0 }}>None.</p>
      )}
      {sup ? (
        <form className="price-form stack" aria-label="Add override" noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await post<{ message: string }>(`/api/admin/restaurants/${id}/features/overrides`, {
                featureKey: ov.featureKey, enabled: ov.enabled === 'true', reason: ov.reason, expiresAt: dateValue(ov.expiresAt),
              });
              setNote(r.message);
              setOvFields({});
              setOv({ featureKey: '', enabled: 'true', reason: '', expiresAt: '' });
              await load();
            } catch (err) {
              setOvFields(fieldsOf(err));
              if (!Object.keys(fieldsOf(err)).length) setError(errorText(err, 'Could not save the override.'));
            }
          }}>
          <div className="g2">
            <SelectField label="Feature" value={ov.featureKey} onChange={(e) => setOv({ ...ov, featureKey: e.target.value })} error={ovFields.featureKey}
              options={[{ value: '', label: 'Choose' }, ...built.map((f) => ({ value: f.key, label: f.name }))]} />
            <SelectField label="Make it" value={ov.enabled} onChange={(e) => setOv({ ...ov, enabled: e.target.value })} options={[{ value: 'true', label: 'On' }, { value: 'false', label: 'Off' }]} />
            <Field label="Until" type="date" value={ov.expiresAt} onChange={(e) => setOv({ ...ov, expiresAt: e.target.value })} error={ovFields.expiresAt} hint="Empty for no end." />
            <Field label="Reason" value={ov.reason} maxLength={500} onChange={(e) => setOv({ ...ov, reason: e.target.value })} error={ovFields.reason} />
          </div>
          <div className="actions">
            <button className="btn" type="submit">Save override</button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

// ---------- /admin/features: pause a feature everywhere ----------

interface KillView {
  features: { key: string; name: string; module: string; built: boolean }[];
  killSwitches: { featureKey: string; killed: boolean; reason: string; changedBy: string; changedAt: string }[];
}

function KillSwitchPage() {
  const me = useAdmin();
  const [v, setV] = useState<KillView | null>(null);
  const [acting, setActing] = useState('');
  const [reason, setReason] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setV(await get<KillView>('/api/admin/features'));
    } catch (e) {
      setError(errorText(e, 'Could not load features.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  async function toggle(key: string, killed: boolean) {
    try {
      const r = await put<{ message: string }>(`/api/admin/features/${key}/kill`, { killed, reason });
      setNote(r.message);
      setError('');
      setActing('');
      setReason('');
      setFields({});
      await load();
    } catch (e) {
      setFields(fieldsOf(e));
      if (!Object.keys(fieldsOf(e)).length) setError(errorText(e, 'That did not work.'));
    }
  }
  return (
    <div className="stack">
      <AdminNav />
      <h1 className="page-title">Pause a feature</h1>
      <p className="muted" style={{ margin: 0 }}>
        Pausing stops a feature for every restaurant at once, for example while a fault is fixed. Open bills and orders can still be finished.
      </p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!v ? <Loading /> : (
        <section className="card pad stack" aria-label="Features">
          <ul className="feature-list">
            {v.features.filter((f) => f.built).map((f) => {
              const k = v.killSwitches.find((x) => x.featureKey === f.key);
              const killed = Boolean(k?.killed);
              return (
                <li key={f.key}>
                  <div className="row">
                    <span>
                      <span className={`chip ${killed ? 'billed' : 'free'}`}>{killed ? 'Paused' : 'Running'}</span> {f.name}
                      {k ? <span className="muted hint">{k.reason} · {k.changedBy} · {day(k.changedAt)}</span> : null}
                    </span>
                    {isSuper(me) && acting !== f.key ? (
                      <button className={`btn small${killed ? '' : ' danger'}`} type="button" onClick={() => { setActing(f.key); setReason(''); setFields({}); }}>
                        {killed ? 'Run again' : 'Pause'}<span className="sr-only"> {f.name}</span>
                      </button>
                    ) : null}
                  </div>
                  {acting === f.key ? (
                    <div className="stack price-form">
                      <Field label={killed ? 'Why it runs again' : 'Why pause it'} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} error={fields.reason} />
                      <div className="actions">
                        <button className={`btn${killed ? ' primary' : ' danger'}`} type="button" onClick={() => toggle(f.key, !killed)}>
                          {killed ? 'Run again for everyone' : 'Pause for everyone'}
                        </button>
                        <button className="btn" type="button" onClick={() => setActing('')}>Cancel</button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
export const KillSwitchRoute = KillSwitchPage;

// ---------- /admin/feature-requests: the owners' requests ----------

interface FeatureRequest {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  featureKey: string;
  featureName: string;
  status: 'open' | 'quoted' | 'accepted' | 'declined' | 'done';
  requestedBy: string;
  note: string;
  quoteMonthlyPaise: number | null;
  ownerApprovedBy: string | null;
  ownerApprovalHow: string | null;
  declineNote: string | null;
  createdAt: string;
}
const REQ_STATUS: Record<FeatureRequest['status'], string> = { open: 'New', quoted: 'Quoted', accepted: 'Owner said yes', declined: 'Declined', done: 'Switched on' };
const HOW = [
  { value: 'phone', label: 'Phone call' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'email', label: 'Email' },
  { value: 'in_person', label: 'In person' },
];

function RequestRow({ r, canAct, onDone }: { r: FeatureRequest; canAct: boolean; onDone: (m: string) => Promise<void> }) {
  const [f, setF] = useState({ monthly: '', approvedBy: '', how: 'phone', note: '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [declining, setDeclining] = useState(false);
  async function act(body: Record<string, unknown>) {
    try {
      const out = await post<{ message: string }>(`/api/admin/feature-requests/${r.id}`, body);
      setFields({});
      setError('');
      await onDone(out.message);
    } catch (e) {
      setFields(fieldsOf(e));
      if (!Object.keys(fieldsOf(e)).length) setError(errorText(e, 'That did not work.'));
    }
  }
  const live = r.status !== 'done' && r.status !== 'declined';
  return (
    <li className="stack">
      <div>
        <b>{r.featureName}</b> for <a href={`/restaurants/${r.restaurantId}`}>{r.restaurantName ?? 'restaurant'}</a>{' '}
        <span className="chip neutral">{REQ_STATUS[r.status]}</span>
        <span className="muted hint">
          Asked by {r.requestedBy} on {day(r.createdAt)}{r.note ? `: ${r.note}` : ''}
          {r.quoteMonthlyPaise != null ? ` · quote ${formatPaise(r.quoteMonthlyPaise)} a month` : ''}
          {r.ownerApprovedBy ? ` · yes from ${r.ownerApprovedBy} (${HOW.find((h) => h.value === r.ownerApprovalHow)?.label ?? r.ownerApprovalHow})` : ''}
          {r.declineNote ? ` · ${r.declineNote}` : ''}
        </span>
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {canAct && live ? (
        <div className="stack price-form">
          {r.status === 'open' || r.status === 'quoted' ? (
            <div className="row" style={{ justifyContent: 'flex-start', alignItems: 'flex-end', gap: 'var(--s3)', flexWrap: 'wrap' }}>
              <Field label="Quote a month (₹)" inputMode="decimal" value={f.monthly} onChange={(e) => setF({ ...f, monthly: e.target.value })} error={fields.monthlyPaise} />
              <button className="btn" type="button" onClick={() => act({ action: 'quote', monthlyPaise: paise(f.monthly) })}>Save quote</button>
            </div>
          ) : null}
          {r.status === 'quoted' ? (
            <div className="row" style={{ justifyContent: 'flex-start', alignItems: 'flex-end', gap: 'var(--s3)', flexWrap: 'wrap' }}>
              <Field label="Who said yes" value={f.approvedBy} onChange={(e) => setF({ ...f, approvedBy: e.target.value })} error={fields.approvedBy} />
              <SelectField label="How" value={f.how} onChange={(e) => setF({ ...f, how: e.target.value })} options={HOW} error={fields.how} />
              <button className="btn" type="button" onClick={() => act({ action: 'approve', approvedBy: f.approvedBy, how: f.how })}>Record yes</button>
            </div>
          ) : null}
          <div className="actions">
            {r.status === 'accepted' ? (
              <button className="btn primary" type="button" onClick={() => act({ action: 'switch_on' })}>Switch on</button>
            ) : null}
            {!declining ? (
              <button className="btn" type="button" onClick={() => setDeclining(true)}>Decline</button>
            ) : null}
          </div>
          {declining ? (
            <div className="row" style={{ justifyContent: 'flex-start', alignItems: 'flex-end', gap: 'var(--s3)', flexWrap: 'wrap' }}>
              <Field label="Note for the owner" value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} error={fields.note} />
              <button className="btn danger" type="button" onClick={() => act({ action: 'decline', note: f.note })}>Decline request</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function FeatureRequestsPage() {
  const me = useAdmin();
  const [status, setStatus] = useState('');
  const [list, setList] = useState<FeatureRequest[] | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setList((await get<{ requests: FeatureRequest[] }>(`/api/admin/feature-requests${status ? `?status=${status}` : ''}`)).requests);
    } catch (e) {
      setError(errorText(e, 'Could not load requests.'));
    }
  }, [status]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="stack">
      <AdminNav />
      <h1 className="page-title">Feature requests</h1>
      <p className="muted" style={{ margin: 0 }}>
        Owners ask for features here. Quote a price, record the owner&apos;s yes, then switch it on. The price is charged pro rata to the next billing cycle.
      </p>
      <div className="filters">
        <SelectField label="Show" value={status} onChange={(e) => setStatus(e.target.value)}
          options={[{ value: '', label: 'All' }, ...Object.entries(REQ_STATUS).map(([value, label]) => ({ value, label }))]} />
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!list ? <Loading /> : list.length ? (
        <section className="card pad" aria-label="Requests">
          <ul className="feature-list">
            {list.map((r) => (
              <RequestRow key={r.id} r={r} canAct={me?.role !== 'agent'} onDone={async (m) => { setNote(m); await load(); }} />
            ))}
          </ul>
        </section>
      ) : (
        <p className="muted">No requests.</p>
      )}
    </div>
  );
}
export const FeatureRequestsRoute = FeatureRequestsPage;
