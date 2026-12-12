import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, del, get, patch, post } from '../api.ts';
import { Banner, Field, Icon } from '../components/ui.tsx';
import type { TableRow } from './TablesPage.tsx';

interface Price {
  id: string;
  name: string;
  pricePaise: number;
}
interface MenuItem {
  id: string;
  name: string;
  pricePaise: number;
  gstRate: number;
  outOfStock: boolean;
  variants: Price[];
  addons: Price[];
}
interface Category {
  id: string;
  name: string;
  items: MenuItem[];
}
interface Line {
  id: string;
  name: string;
  variantName: string | null;
  addons: Price[];
  qty: number;
  note: string;
  status: 'pending' | 'sent' | 'cancelled';
  unitPricePaise: number;
  linePaise: number;
  ticketNo: number | null;
  cancelReason: string | null;
}
interface OrderState {
  table: { id: string; label: string; code: string; seats: number };
  status: 'free' | 'occupied' | 'billed';
  order: null | { id: string; status: string; items: Line[]; pendingCount: number; subtotalPaise: number };
}

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
const STATUS_CHIP = {
  free: ['free', 'check_circle', 'Free'],
  occupied: ['busy', 'timer', 'Occupied'],
  billed: ['billed', 'receipt', 'Billed'],
} as const;

export function OrderPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [state, setState] = useState<OrderState | null>(null);
  const [cats, setCats] = useState<Category[]>([]);
  const [cat, setCat] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [choosing, setChoosing] = useState<MenuItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState<'move' | 'merge' | null>(null);

  const load = useCallback(async () => {
    try {
      const [o, m] = await Promise.all([get<OrderState>(`/api/tables/${id}/order`), get<{ categories: Category[] }>('/api/menu')]);
      setState(o);
      setCats(m.categories);
    } catch (e) {
      setError(message(e, 'Could not load the order.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = useCallback(async (fn: () => Promise<{ message?: string } & Partial<OrderState>>, okNote?: (r: any) => string) => {
    setBusy(true);
    try {
      const r = await fn();
      if (r.table && 'order' in r) setState({ table: r.table, status: r.status!, order: r.order ?? null });
      else await load();
      setError('');
      setNote(okNote ? okNote(r) : '');
      return r;
    } catch (e) {
      setError(message(e, 'That did not save. Try again.'));
      setNote('');
      return null;
    } finally {
      setBusy(false);
    }
  }, [load]);

  const add = (item: MenuItem, extra: { variantId?: string; addonIds?: string[]; qty?: number; note?: string } = {}) =>
    run(() => post(`/api/tables/${id}/items`, { menuItemId: item.id, qty: extra.qty ?? 1, ...extra }));

  const send = useCallback(
    () => run(async () => {
      const r = await post(`/api/tables/${id}/send`);
      return { ...r, ticketNo: r.ticket.number };
    }, (r) => `Sent to kitchen. KOT #${r.ticketNo}.`),
    [id, run],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        if (state?.order?.pendingCount && navigator.onLine) void send();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [send, state]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cats
      .filter((c) => cat === 'all' || c.id === cat)
      .flatMap((c) => c.items)
      .filter((i) => !q || i.name.toLowerCase().includes(q));
  }, [cats, cat, search]);

  if (!state) return error ? <Banner kind="error">{error}</Banner> : <p className="muted">Loading…</p>;
  const t = state.table;
  const billed = state.status === 'billed';
  const [chip, icon, label] = STATUS_CHIP[state.status];

  return (
    <div className="order-screen">
      <section aria-label="Menu" className="stack">
        <div className="row toolbar">
          <div>
            <Link to="/tables" className="back">
              <Icon name="arrow_back" /> Tables
            </Link>
            <h1 className="page-title">{t.label} · Order</h1>
          </div>
          <div className="field inline">
            <label htmlFor="menu-search">Search menu</label>
            <input id="menu-search" placeholder="Paneer" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
        <div className="actions cats" role="group" aria-label="Categories">
          <button type="button" className="btn" aria-pressed={cat === 'all'} onClick={() => setCat('all')}>All</button>
          {cats.map((c) => (
            <button type="button" key={c.id} className="btn" aria-pressed={cat === c.id} onClick={() => setCat(c.id)}>
              {c.name}
            </button>
          ))}
        </div>
        <div className="items">
          {shown.map((i) => (
            <button
              key={i.id}
              type="button"
              className="card it"
              disabled={i.outOfStock || billed || busy}
              onClick={() => (i.variants.length || i.addons.length ? setChoosing(i) : void add(i))}
            >
              <b>{i.name}</b>
              <div className="money">{formatPaise(i.variants.length ? Math.min(...i.variants.map((v) => v.pricePaise)) : i.pricePaise)}</div>
              {i.variants.length ? <div className="muted small">{i.variants.map((v) => v.name).join(' / ')}</div> : null}
              {i.addons.length ? <div className="muted small">Add-ons: {i.addons.map((a) => a.name).join(', ')}</div> : null}
              {i.outOfStock ? (
                <span className="chip busy">
                  <Icon name="block" />
                  Out of stock
                </span>
              ) : null}
            </button>
          ))}
          {!shown.length ? <p className="muted">No items match.</p> : null}
        </div>
      </section>

      <aside className="card panel" aria-label="Order panel">
        <div className="row">
          <b className="panel-title">
            {t.label} · {t.seats} seats
          </b>
          <span className={`chip ${chip}`}>
            <Icon name={icon} />
            {label}
          </span>
        </div>
        {note ? <Banner kind="ok">{note}</Banner> : null}
        {error ? <Banner kind="error">{error}</Banner> : null}
        {!state.order?.items.length ? <p className="muted">Tap items on the menu to start the order.</p> : null}
        {state.order?.items.map((l) => (
          <OrderLine key={l.id} line={l} locked={billed || busy} run={run} />
        ))}
        <div className="grow" />
        <div className="row">
          <span>Subtotal</span>
          <span className="money total">{formatPaise(state.order?.subtotalPaise ?? 0)}</span>
        </div>
        <button type="button" className="btn primary big" disabled={busy || billed || !state.order?.pendingCount} onClick={() => void send()}>
          Send to kitchen <span className="kbd">F2</span>
        </button>
        {state.order && !billed ? (
          <div className="actions">
            <button type="button" className="btn" onClick={() => setMoving('move')}>
              <Icon name="swap_horiz" />
              Move table
            </button>
            <button type="button" className="btn" onClick={() => setMoving('merge')}>
              <Icon name="call_merge" />
              Merge tables
            </button>
          </div>
        ) : null}
        {moving ? (
          <MoveDialog
            kind={moving}
            from={t}
            onClose={() => setMoving(null)}
            onDone={(to) => {
              setMoving(null);
              nav(`/tables/${to}`);
            }}
          />
        ) : null}
      </aside>
      {choosing ? (
        <OptionsDialog
          item={choosing}
          onClose={() => setChoosing(null)}
          onAdd={async (opts) => {
            const r = await add(choosing, opts);
            if (r) setChoosing(null);
          }}
        />
      ) : null}
    </div>
  );
}

function OrderLine({ line, locked, run }: { line: Line; locked: boolean; run: (fn: () => Promise<any>, ok?: (r: any) => string) => Promise<unknown> }) {
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [editingNote, setEditingNote] = useState(false);
  const [noteText, setNoteText] = useState(line.note);
  const title = `${line.name}${line.variantName ? ` (${line.variantName})` : ''}${line.addons.length ? ` + ${line.addons.map((a) => a.name).join(', ')}` : ''}`;

  return (
    <div className={`line ${line.status}`} aria-label={title}>
      <div className="row">
        <span>
          {line.status === 'sent' ? (
            <span className="chip free">
              <Icon name="check" />
              KOT {line.ticketNo}
            </span>
          ) : null}
          {line.status === 'cancelled' ? (
            <span className="chip busy">
              <Icon name="cancel" />
              Cancelled
            </span>
          ) : null}{' '}
          <span className="line-name">{title}</span>
          {line.note ? <span className="muted small block">Note: {line.note}</span> : null}
          {line.cancelReason ? <span className="muted small block">Reason: {line.cancelReason}</span> : null}
        </span>
        {line.status === 'pending' ? (
          <span className="q">
            <button
              type="button"
              aria-label={line.qty === 1 ? `Remove ${line.name}` : `One less ${line.name}`}
              disabled={locked}
              onClick={() => void run(() => (line.qty === 1 ? del(`/api/order-items/${line.id}`) : patch(`/api/order-items/${line.id}`, { qty: line.qty - 1 })))}
            >
              −
            </button>
            <b>{line.qty}</b>
            <button type="button" aria-label={`One more ${line.name}`} disabled={locked || line.qty >= 99} onClick={() => void run(() => patch(`/api/order-items/${line.id}`, { qty: line.qty + 1 }))}>
              +
            </button>
          </span>
        ) : (
          <span className="q">× {line.qty}</span>
        )}
        <span className="money">{formatPaise(line.status === 'cancelled' ? line.unitPricePaise * line.qty : line.linePaise)}</span>
      </div>
      {line.status === 'pending' && !locked ? (
        editingNote ? (
          <form
            className="inline-form"
            onSubmit={async (e: FormEvent) => {
              e.preventDefault();
              await run(() => patch(`/api/order-items/${line.id}`, { note: noteText }));
              setEditingNote(false);
            }}
          >
            <Field label={`Note for ${line.name}`} value={noteText} maxLength={120} onChange={(e) => setNoteText(e.target.value)} autoFocus />
            <button className="btn small" type="submit">Save note</button>
          </form>
        ) : (
          <button type="button" className="linkish" onClick={() => setEditingNote(true)}>
            {line.note ? 'Edit note' : 'Add note'}
          </button>
        )
      ) : null}
      {line.status === 'sent' && !locked ? (
        cancelling ? (
          <form
            className="inline-form"
            onSubmit={async (e: FormEvent) => {
              e.preventDefault();
              const r = await run(() => post(`/api/order-items/${line.id}/cancel`, { reason }), (x) => x.message);
              if (r) setCancelling(false);
            }}
          >
            <Field label={`Reason to cancel ${line.name}`} value={reason} maxLength={120} onChange={(e) => setReason(e.target.value)} autoFocus />
            <div className="actions">
              <button className="btn danger small" type="submit">Cancel item</button>
              <button className="btn small" type="button" onClick={() => setCancelling(false)}>Keep</button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn danger small" onClick={() => setCancelling(true)}>
            <Icon name="cancel" />
            Cancel item
          </button>
        )
      ) : null}
    </div>
  );
}

function OptionsDialog({ item, onClose, onAdd }: { item: MenuItem; onClose: () => void; onAdd: (o: { variantId?: string; addonIds: string[]; qty: number; note: string }) => Promise<void> }) {
  const [variantId, setVariantId] = useState<string | undefined>(item.variants.length === 1 ? item.variants[0].id : undefined);
  const [addonIds, setAddonIds] = useState<string[]>([]);
  const [qty, setQty] = useState(1);
  const [lineNote, setLineNote] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const unit = (item.variants.find((v) => v.id === variantId)?.pricePaise ?? item.pricePaise) + item.addons.filter((a) => addonIds.includes(a.id)).reduce((s, a) => s + a.pricePaise, 0);
  return (
    <div className="modal-backdrop">
      <form
        className="modal stack"
        role="dialog"
        aria-modal="true"
        aria-labelledby="opt-title"
        onSubmit={async (e) => {
          e.preventDefault();
          if (item.variants.length && !variantId) {
            setErr(`Choose a variant for ${item.name}.`);
            return;
          }
          await onAdd({ variantId, addonIds, qty, note: lineNote });
        }}
      >
        <div className="row">
          <h2 id="opt-title" className="section-title">{item.name}</h2>
          <button type="button" className="btn" onClick={onClose} aria-label="Close">
            <Icon name="close" /> <span className="kbd">Esc</span>
          </button>
        </div>
        {item.variants.length ? (
          <fieldset className="prices">
            <legend>Variant</legend>
            {item.variants.map((v) => (
              <label key={v.id} className="choice">
                <input type="radio" name="variant" checked={variantId === v.id} onChange={() => setVariantId(v.id)} />
                {v.name} <span className="muted">{formatPaise(v.pricePaise)}</span>
              </label>
            ))}
            {err ? (
              <span className="field-error" role="alert">
                <Icon name="error" /> {err}
              </span>
            ) : null}
          </fieldset>
        ) : null}
        {item.addons.length ? (
          <fieldset className="prices">
            <legend>Add-ons</legend>
            {item.addons.map((a) => (
              <label key={a.id} className="choice">
                <input
                  type="checkbox"
                  checked={addonIds.includes(a.id)}
                  onChange={(e) => setAddonIds(e.target.checked ? [...addonIds, a.id] : addonIds.filter((x) => x !== a.id))}
                />
                {a.name} <span className="muted">+{formatPaise(a.pricePaise)}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <div className="row">
          <span>Quantity</span>
          <span className="q">
            <button type="button" aria-label="One less" onClick={() => setQty(Math.max(1, qty - 1))}>−</button>
            <b>{qty}</b>
            <button type="button" aria-label="One more" onClick={() => setQty(Math.min(99, qty + 1))}>+</button>
          </span>
        </div>
        <Field label="Note (optional)" value={lineNote} maxLength={120} onChange={(e) => setLineNote(e.target.value)} />
        <button className="btn primary big" type="submit">
          Add {qty} · {formatPaise(unit * qty)}
        </button>
      </form>
    </div>
  );
}

function MoveDialog({ kind, from, onClose, onDone }: { kind: 'move' | 'merge'; from: { id: string; label: string }; onClose: () => void; onDone: (toId: string) => void }) {
  const [tables, setTables] = useState<TableRow[]>([]);
  const [to, setTo] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    get<{ tables: TableRow[] }>('/api/tables')
      .then((r) => setTables(r.tables.filter((x) => x.id !== from.id && (kind === 'move' ? x.status === 'free' : x.status === 'occupied'))))
      .catch((e) => setErr(message(e, 'Could not load tables.')));
  }, [from.id, kind]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!to) return setErr('Choose a table.');
    try {
      await post(`/api/tables/${from.id}/${kind}`, kind === 'move' ? { toTableId: to } : { intoTableId: to });
      onDone(to);
    } catch (x) {
      setErr(message(x, 'That did not work.'));
    }
  }
  const title = kind === 'move' ? `Move ${from.label} to a free table` : `Merge ${from.label} into another table`;
  return (
    <div className="modal-backdrop">
      <form className="modal stack" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <h2 className="section-title">{title}</h2>
        {err ? <Banner kind="error">{err}</Banner> : null}
        <div className="field">
          <label htmlFor="move-to">{kind === 'move' ? 'Free table' : 'Occupied table'}</label>
          <select id="move-to" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Choose…</option>
            {tables.map((x) => (
              <option key={x.id} value={x.id}>{x.label}</option>
            ))}
          </select>
        </div>
        <div className="actions">
          <button className="btn primary" type="submit">{kind === 'move' ? 'Move' : 'Merge'}</button>
          <button className="btn" type="button" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
