import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { formatPaise, parseRupees } from '../../shared/money.ts';
import { ApiError, del, get, patch, post, postCsv, put, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading, EmptyState } from '../components/ui.tsx';
import { FastImport } from './MenuImport.tsx';
import { usePos } from './session.tsx';

interface Price {
  id?: string;
  name: string;
  pricePaise: number;
}
interface Item {
  id: string;
  categoryId: string;
  name: string;
  pricePaise: number;
  gstRate: number;
  outOfStock: boolean;
  /** Shared by every outlet (chain menu). */
  chain?: boolean;
  override?: { pricePaise: number | null; gstRate: number | null; available: boolean } | null;
  chainPricePaise?: number;
  chainGstRate?: number;
  variants: Price[];
  addons: Price[];
}
interface Category {
  id: string;
  name: string;
  displayOrder: number;
  chain?: boolean;
  items: Item[];
}

/** "All outlets" marker for the chain menu: icon + word, never colour alone. */
function ChainChip() {
  return (
    <span className="chip billed">
      <Icon name="hub" /> All outlets
    </span>
  );
}

const rupees = (p: number) => (p / 100).toFixed(p % 100 ? 2 : 0);
const message = errorText;

export function MenuPage() {
  const { can, me } = usePos();
  const owner = can('menu.manage');
  const multi = (me?.outletCount ?? 1) > 1;
  const [cats, setCats] = useState<Category[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [panel, setPanel] = useState<'none' | 'import' | 'fast' | 'category' | 'item' | 'override'>('none');
  const [editing, setEditing] = useState<Item | null>(null);

  const load = useCallback(async () => {
    try {
      // With several outlets the owner also sees chain items this outlet does not sell, to switch them back on.
      setCats((await get<{ categories: Category[] }>(owner && multi ? '/api/menu?all=1' : '/api/menu')).categories);
      setLoaded(true);
    } catch (e) {
      setError(message(e, 'Could not load the menu.'));
    }
  }, [owner, multi]);
  useEffect(() => {
    void load();
  }, [load]);

  const done = async (msg: string) => {
    setNote(msg);
    setError('');
    setPanel('none');
    setEditing(null);
    await load();
  };

  async function toggleStock(it: Item) {
    try {
      const r = await patch(`/api/menu/items/${it.id}/stock`, { outOfStock: !it.outOfStock });
      setNote(r.message);
      setError('');
      await load();
    } catch (e) {
      setError(message(e, 'Could not change stock.'));
    }
  }

  const [confirming, setConfirming] = useState<string | null>(null);
  async function remove(it: Item) {
    if (confirming !== it.id) {
      setConfirming(it.id);
      return;
    }
    setConfirming(null);
    try {
      await done((await del(`/api/menu/items/${it.id}`)).message);
    } catch (e) {
      setError(message(e, 'Could not delete.'));
    }
  }

  return (
    <div className="stack">
      <div className="row toolbar">
        <h1 className="page-title">Menu</h1>
        {owner ? (
          <div className="actions">
            <button className="btn" onClick={() => setPanel(panel === 'import' ? 'none' : 'import')}>
              <Icon name="upload_file" />
              Import CSV
            </button>
            <button className="btn" onClick={() => setPanel(panel === 'fast' ? 'none' : 'fast')}>
              <Icon name="bolt" />
              Fast import
            </button>
            <button className="btn" onClick={() => setPanel(panel === 'category' ? 'none' : 'category')}>
              <Icon name="create_new_folder" />
              Add category
            </button>
            <button className="btn primary" onClick={() => { setEditing(null); setPanel('item'); }} disabled={!cats.length}>
              <Icon name="add" />
              Add item
            </button>
          </div>
        ) : null}
      </div>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {panel === 'import' ? <ImportPanel onDone={done} multi={multi} /> : null}
      {panel === 'fast' ? (
        <FastImport
          onDone={done}
          onCancel={() => setPanel('none')}
          scopeChoice={multi ? (value, onChange) => <ScopeChoice value={value} onChange={onChange} what="New categories" /> : undefined}
        />
      ) : null}
      {panel === 'category' ? <CategoryForm onDone={done} onCancel={() => setPanel('none')} multi={multi} /> : null}
      {panel === 'item' ? <ItemForm cats={cats} item={editing} onDone={done} onCancel={() => { setPanel('none'); setEditing(null); }} /> : null}
      {panel === 'override' && editing ? (
        <OverrideForm item={editing} outlet={me?.outlet?.name ?? 'this outlet'} onDone={done} onCancel={() => { setPanel('none'); setEditing(null); }} />
      ) : null}
      {!loaded && !error ? <Loading label="Loading the menu…" /> : null}
      {loaded && !cats.length ? (
        <EmptyState icon="restaurant_menu">The menu is empty. {owner ? 'Add a category or import a CSV file to start.' : 'Ask the owner to add items.'}</EmptyState>
      ) : null}
      {cats.map((c) => (
        <section key={c.id} className="card menu-cat" aria-label={c.name}>
          <h2>
            {c.name} {c.chain && multi ? <ChainChip /> : null}
          </h2>
          {c.items.length ? (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="hide-sm">Variants / add-ons</th>
                  <th className="num">Price</th>
                  <th>Stock</th>
                  {owner ? <th className="hide-sm"><span className="sr-only">Actions</span></th> : null}
                </tr>
              </thead>
              <tbody>
                {c.items.map((it) => (
                  <tr key={it.id} className={it.outOfStock || it.override?.available === false ? 'oos' : undefined}>
                    <td>
                      {it.name}
                      <div className="muted small">GST {it.gstRate}%{it.chain && it.override?.gstRate != null ? ` (chain ${it.chainGstRate}%)` : ''}</div>
                    </td>
                    <td className="hide-sm">{extras(it)}</td>
                    <td className="num">
                      {formatPaise(it.pricePaise)}
                      {it.chain && it.override?.pricePaise != null ? <div className="muted small">Outlet price · chain {formatPaise(it.chainPricePaise ?? 0)}</div> : null}
                    </td>
                    <td>
                      {it.override?.available === false ? (
                        <span className="chip busy">
                          <Icon name="visibility_off" /> Not sold here
                        </span>
                      ) : (
                      <button
                        className={`chip-btn chip ${it.outOfStock ? 'busy' : 'free'}`}
                        onClick={() => toggleStock(it)}
                      >
                        <Icon name={it.outOfStock ? 'block' : 'check'} />
                        {it.outOfStock ? 'Out of stock' : 'In stock'}
                        <span className="sr-only">{it.outOfStock ? `, mark ${it.name} in stock` : `, mark ${it.name} out of stock`}</span>
                      </button>
                      )}
                    </td>
                    {owner ? (
                      <td className="num hide-sm">
                        {it.chain && multi ? (
                          <>
                            <button className="btn" onClick={() => { setEditing(it); setPanel('override'); window.scrollTo({ top: 0 }); }} aria-label={`Outlet price for ${it.name}`}>
                              Outlet price
                            </button>{' '}
                          </>
                        ) : null}
                        <button className="btn" onClick={() => { setEditing(it); setPanel('item'); window.scrollTo({ top: 0 }); }} aria-label={`Edit ${it.name}`}>
                          Edit
                        </button>{' '}
                        <button className="btn danger" onClick={() => remove(it)} aria-label={confirming === it.id ? `Confirm delete ${it.name}` : `Delete ${it.name}`}>
                          {confirming === it.id ? 'Confirm delete' : 'Delete'}
                        </button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No items yet.</p>
          )}
        </section>
      ))}
    </div>
  );
}

function extras(it: Item) {
  const parts = [
    it.variants.map((v) => `${v.name} ${formatPaise(v.pricePaise)}`).join(' / '),
    it.addons.map((a) => `${a.name} +${formatPaise(a.pricePaise)}`).join(', '),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}

function ImportPanel({ onDone, multi }: { onDone: (msg: string) => Promise<void>; multi: boolean }) {
  const id = useId();
  const [scope, setScope] = useState<'outlet' | 'chain'>('outlet');
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) {
      setSummary('Choose a CSV file first.');
      return;
    }
    setBusy(true);
    try {
      const r = await postCsv(`/api/menu/import${scope === 'chain' ? '?scope=chain' : ''}`, await file.text());
      await onDone(r.message);
    } catch (err) {
      setSummary(message(err, 'Could not import.'));
      setErrors(err instanceof ApiError ? err.errors : []);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Import CSV">
      <b>Import CSV</b>
      <p className="muted small">
        Columns: category,item,variant,price,gst_rate,addons. Price in rupees like 250 or 250.50; add-ons like Extra butter:15; Raita:40.
      </p>
      <div className="field">
        <label htmlFor={id}>CSV file</label>
        <input id={id} type="file" accept=".csv,text/csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </div>
      {multi ? <ScopeChoice value={scope} onChange={setScope} what="New categories" /> : null}
      <div>
        <button className="btn primary" type="submit" disabled={busy}>
          Import
        </button>
      </div>
      {summary ? (
        <div className="ban er" role="alert">
          <b>{summary}</b>
          {errors.length && errors[0] !== summary ? (
            <ul className="errs">
              {errors.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}

function CategoryForm({ onDone, onCancel, multi }: { onDone: (msg: string) => Promise<void>; onCancel: () => void; multi: boolean }) {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'outlet' | 'chain'>('outlet');
  const [order, setOrder] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      const body: Record<string, unknown> = { name };
      if (order.trim()) body.displayOrder = Number(order);
      if (multi) body.scope = scope;
      await onDone((await post('/api/categories', body)).message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(message(err, 'Could not add.'));
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label="Add category">
      <b>Add category</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Category name" value={name} onChange={(e) => setName(e.target.value)} error={fields.name} autoFocus />
        <Field label="Display order" inputMode="numeric" value={order} onChange={(e) => setOrder(e.target.value)} error={fields.displayOrder} hint="Lower numbers come first." />
      </div>
      {multi ? <ScopeChoice value={scope} onChange={setScope} what="This category" /> : null}
      <div className="actions">
        <button className="btn primary" type="submit">Save category</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

interface PriceRow {
  name: string;
  price: string;
}
const toRows = (l: Price[]): PriceRow[] => l.map((p) => ({ name: p.name, price: rupees(p.pricePaise) }));

function ItemForm({ cats, item, onDone, onCancel }: { cats: Category[]; item: Item | null; onDone: (msg: string) => Promise<void>; onCancel: () => void }) {
  const catId = useId();
  const gstId = useId();
  const [name, setName] = useState(item?.name ?? '');
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? cats[0]?.id ?? '');
  const [price, setPrice] = useState(item ? rupees(item.pricePaise) : '');
  const [gst, setGst] = useState(String(item?.gstRate ?? 5));
  const [variants, setVariants] = useState<PriceRow[]>(toRows(item?.variants ?? []));
  const [addons, setAddons] = useState<PriceRow[]>(toRows(item?.addons ?? []));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');

  function convert(rows: PriceRow[], what: string, key: string, errs: Record<string, string>) {
    const out: Price[] = [];
    for (const r of rows) {
      if (!r.name.trim() && !r.price.trim()) continue;
      const p = parseRupees(r.price);
      if (!r.name.trim() || p === null || p < 0) {
        errs[key] = `Each ${what} needs a name and a price like 250 or 250.50.`;
        continue;
      }
      out.push({ name: r.name.trim(), pricePaise: p });
    }
    return out;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const errs: Record<string, string> = {};
    const v = convert(variants, 'variant', 'variants', errs);
    const a = convert(addons, 'add-on', 'addons', errs);
    const p = parseRupees(price);
    if (!v.length && (p === null || p < 0)) errs.pricePaise = 'Enter a price like 250 or 250.50.';
    if (Object.keys(errs).length) {
      setFields(errs);
      return;
    }
    const body: Record<string, unknown> = { name, categoryId, gstRate: Number(gst), variants: v, addons: a };
    if (p !== null && !v.length) body.pricePaise = p;
    try {
      const r = item ? await patch(`/api/menu/items/${item.id}`, body) : await post('/api/menu/items', body);
      await onDone(item ? `${r.item.name} saved.` : r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(message(err, 'Could not save.'));
    }
  }

  return (
    <form className="card pad stack" onSubmit={submit} aria-label={item ? `Edit ${item.name}` : 'Add item'}>
      <b>{item ? `Edit ${item.name}` : 'Add item'}</b>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field label="Item name" value={name} onChange={(e) => setName(e.target.value)} error={fields.name} autoFocus />
        <div className={`field${fields.categoryId ? ' has-error' : ''}`}>
          <label htmlFor={catId}>Category</label>
          <select id={catId} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            {cats.filter((c) => !item || Boolean(c.chain) === Boolean(item.chain)).map((c) => (
              <option key={c.id} value={c.id}>{c.chain ? `${c.name} (all outlets)` : c.name}</option>
            ))}
          </select>
        </div>
        <Field
          label="Price (₹)"
          inputMode="decimal"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          error={fields.pricePaise}
          disabled={variants.some((r) => r.name.trim())}
          hint={variants.some((r) => r.name.trim()) ? 'Variant prices are used.' : undefined}
        />
        <div className="field">
          <label htmlFor={gstId}>GST rate</label>
          <select id={gstId} value={gst} onChange={(e) => setGst(e.target.value)}>
            {[0, 5, 12, 18].map((g) => (
              <option key={g} value={g}>{g}%</option>
            ))}
          </select>
        </div>
      </div>
      <PriceRows title="Variants" what="variant" rows={variants} setRows={setVariants} error={fields.variants} />
      <PriceRows title="Add-ons" what="add-on" rows={addons} setRows={setAddons} error={fields.addons} />
      <div className="actions">
        <button className="btn primary" type="submit">{item ? 'Save item' : 'Add item'}</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function PriceRows({ title, what, rows, setRows, error }: { title: string; what: string; rows: PriceRow[]; setRows: (r: PriceRow[]) => void; error?: string }) {
  const set = (i: number, k: keyof PriceRow, v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <fieldset className="prices">
      <legend>{title}</legend>
      {rows.map((r, i) => (
        <div key={i} className="price-row">
          <Field label={`${title} ${i + 1} name`} value={r.name} onChange={(e) => set(i, 'name', e.target.value)} />
          <Field label="Price (₹)" inputMode="decimal" value={r.price} onChange={(e) => set(i, 'price', e.target.value)} />
          <button type="button" className="btn" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove ${what} ${i + 1}`}>
            <Icon name="delete" />
          </button>
        </div>
      ))}
      {error ? (
        <span className="field-error">
          <Icon name="error" /> {error}
        </span>
      ) : null}
      <div>
        <button type="button" className="btn" onClick={() => setRows([...rows, { name: '', price: '' }])}>
          <Icon name="add" />
          Add {what}
        </button>
      </div>
    </fieldset>
  );
}

/** This outlet only, or the chain menu that every outlet sells. */
function ScopeChoice({ value, onChange, what }: { value: 'outlet' | 'chain'; onChange: (v: 'outlet' | 'chain') => void; what: string }) {
  const name = useId();
  return (
    <fieldset className="prices">
      <legend>{what} is for</legend>
      <label className="radio">
        <input type="radio" name={name} checked={value === 'outlet'} onChange={() => onChange('outlet')} /> This outlet only
      </label>
      <label className="radio">
        <input type="radio" name={name} checked={value === 'chain'} onChange={() => onChange('chain')} /> All outlets (chain menu)
      </label>
    </fieldset>
  );
}

/** This outlet's price, GST rate and availability for a chain item. Empty price keeps the chain price. */
function OverrideForm({ item, outlet, onDone, onCancel }: { item: Item; outlet: string; onDone: (msg: string) => Promise<void>; onCancel: () => void }) {
  const gstId = useId();
  const hasVariants = item.variants.length > 0;
  const [price, setPrice] = useState(item.override?.pricePaise != null ? rupees(item.override.pricePaise) : '');
  const [gst, setGst] = useState(item.override?.gstRate != null ? String(item.override.gstRate) : '');
  const [sold, setSold] = useState(item.override?.available !== false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const p = price.trim() ? parseRupees(price) : null;
    if (price.trim() && (p === null || p < 0)) {
      setFields({ pricePaise: 'Enter a price like 250 or 250.50, or leave it empty to use the chain price.' });
      return;
    }
    try {
      const r = await put(`/api/menu/items/${item.id}/override`, { pricePaise: p, gstRate: gst ? Number(gst) : null, available: sold });
      await onDone(r.message);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else setError(message(err, 'Could not save.'));
    }
  }
  async function reset() {
    try {
      await onDone((await del(`/api/menu/items/${item.id}/override`)).message);
    } catch (err) {
      setError(message(err, 'Could not save.'));
    }
  }
  return (
    <form className="card pad stack" onSubmit={submit} aria-label={`Outlet price for ${item.name}`}>
      <b>
        {item.name} at {outlet}
      </b>
      <p className="muted small" style={{ margin: 0 }}>
        Chain price {formatPaise(item.chainPricePaise ?? item.pricePaise)}, GST {item.chainGstRate ?? item.gstRate}%. Changes here apply to this outlet only.
      </p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="g2">
        <Field
          label="Outlet price (₹)"
          inputMode="decimal"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          error={fields.pricePaise}
          disabled={hasVariants}
          hint={hasVariants ? 'Variant prices are the same at every outlet.' : 'Leave empty to use the chain price.'}
        />
        <div className={`field${fields.gstRate ? ' has-error' : ''}`}>
          <label htmlFor={gstId}>GST rate</label>
          <select id={gstId} value={gst} onChange={(e) => setGst(e.target.value)}>
            <option value="">Chain rate ({item.chainGstRate ?? item.gstRate}%)</option>
            {[0, 5, 12, 18].map((g) => (
              <option key={g} value={g}>{g}%</option>
            ))}
          </select>
        </div>
      </div>
      <label className="radio">
        <input type="checkbox" checked={sold} onChange={(e) => setSold(e.target.checked)} /> Sell {item.name} at this outlet
      </label>
      <div className="actions">
        <button className="btn primary" type="submit">Save for this outlet</button>
        {item.override ? (
          <button className="btn" type="button" onClick={() => void reset()}>
            Use chain price
          </button>
        ) : null}
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
