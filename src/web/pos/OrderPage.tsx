import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatPaise, parseRupees } from '../../shared/money.ts';
import { ApiError, del, get, patch, post, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';
import type { TableRow } from './TablesPage.tsx';
import { isOrderLabel } from '../../shared/place.ts';
import { usePos } from './session.tsx';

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
  kitchenStatus: 'new' | 'preparing' | 'ready' | 'served' | null;
  cancelReason: string | null;
}

/** The KOT's state on the kitchen display, shown to waiters as icon + word. */
const KITCHEN_STATE: Record<'preparing' | 'ready' | 'served', { icon: string; label: string; chip: string }> = {
  preparing: { icon: 'skillet', label: 'Preparing', chip: 'busy' },
  ready: { icon: 'room_service', label: 'Ready', chip: 'free' },
  served: { icon: 'done_all', label: 'Served', chip: 'billed' },
};
interface OrderState {
  table: { id: string; label: string; code: string; seats: number; kind?: 'table' | 'counter'; orderNo?: number | null };
  status: 'free' | 'occupied' | 'billed';
  order: null | { id: string; status: string; items: Line[]; pendingCount: number; subtotalPaise: number; billId: string | null };
}

const message = errorText;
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
  const [billing, setBilling] = useState(false);
  const { can, feature } = usePos();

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
    }, (r) => (r.tickets?.length > 1 ? String(r.message) : `Sent to kitchen. KOT #${r.ticketNo}.`)),
    [id, run],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === 'F3' || (e.key === '/' && !typing)) {
        e.preventDefault();
        document.getElementById('menu-search')?.focus();
      }
      if (e.key === 'F2') {
        e.preventDefault();
        if (state?.order?.pendingCount && navigator.onLine) void send();
      }
      if (e.key === 'F4' && state?.order?.items.some((i) => i.status !== 'cancelled') && state.status === 'occupied' && can('bill.issue')) {
        e.preventDefault();
        setBilling(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [send, state, can]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cats
      .filter((c) => cat === 'all' || c.id === cat)
      .flatMap((c) => c.items)
      .filter((i) => !q || i.name.toLowerCase().includes(q));
  }, [cats, cat, search]);

  if (!state) return error ? <Banner kind="error">{error}</Banner> : <Loading />;
  const t = state.table;
  const counter = t.kind === 'counter';
  const billed = state.status === 'billed';
  const cancelEmpty = async () => {
    setBusy(true);
    try {
      await post(`/api/counter-orders/${t.id}/cancel`);
      nav('/orders');
    } catch (e) {
      setError(errorText(e, 'Could not cancel the order.'));
      setBusy(false);
    }
  };
  const [chip, icon, label] = STATUS_CHIP[state.status];

  return (
    <div className="order-screen">
      <section aria-label="Menu" className="stack">
        <div className="row toolbar">
          <div>
            <Link to={counter ? '/orders' : '/tables'} className="back">
              <Icon name="arrow_back" /> {counter ? 'Orders' : 'Tables'}
            </Link>
            <h1 className="page-title">{counter ? `Order ${t.label}` : `${t.label} · Order`}</h1>
          </div>
          <div className="field inline">
            <label htmlFor="menu-search">
              Search menu <span className="kbd hide-phone" aria-hidden="true">F3</span>
            </label>
            <input id="menu-search" type="search" placeholder="Paneer" aria-keyshortcuts="F3 /" value={search} onChange={(e) => setSearch(e.target.value)} />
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
            {counter ? `Order ${t.label}` : `${t.label} · ${t.seats} seats`}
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
        <button
          type="button"
          className={`btn primary big send${state.order?.pendingCount && !billed ? ' send-bar' : ''}`}
          disabled={busy || billed || !state.order?.pendingCount}
          aria-keyshortcuts="F2"
          onClick={() => void send()}
        >
          Send to kitchen
          {state.order?.pendingCount ? <span className="hide-desktop"> ({state.order.pendingCount} new {state.order.pendingCount === 1 ? 'item' : 'items'})</span> : null}
          <span className="kbd hide-phone">F2</span>
        </button>
        {billed && state.order?.billId ? (
          <Link className="btn big" to={`/bills/${state.order.billId}`}>
            <Icon name="receipt_long" />
            Open bill
          </Link>
        ) : null}
        {!billed && can('bill.issue') && state.order?.items.some((i) => i.status !== 'cancelled') ? (
          <button type="button" className="btn big" disabled={busy} onClick={() => setBilling(true)}>
            <Icon name="receipt_long" />
            Bill <span className="kbd">F4</span>
          </button>
        ) : null}
        {counter && state.order && !billed && !state.order.items.some((i) => i.status !== 'cancelled') ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void cancelEmpty()}>
            <Icon name="close" />
            Cancel empty order
          </button>
        ) : null}
        {billing ? <BillDialog tableId={t.id} label={t.label} onClose={() => setBilling(false)} onIssued={(billId) => nav(`/bills/${billId}`)} /> : null}
        {state.order && !billed && !counter && feature('tables_move_and_merge').on ? (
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
          {line.status === 'sent' && line.kitchenStatus && line.kitchenStatus !== 'new' ? (
            <>
              {' '}
              <span className={`chip ${KITCHEN_STATE[line.kitchenStatus].chip}`} data-testid="kitchen-state">
                <Icon name={KITCHEN_STATE[line.kitchenStatus].icon} />
                {KITCHEN_STATE[line.kitchenStatus].label}
              </span>
            </>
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
          <button type="button" className="btn" onClick={onClose}>
            <Icon name="close" /><span className="sr-only">Close</span> <span className="kbd">Esc</span>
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

interface Preview {
  subtotal: number;
  discount: number;
  taxes: { rate: number; cgst: number; sgst: number }[];
  roundOff: number;
  total: number;
}

function BillDialog({ tableId, label, onClose, onIssued }: { tableId: string; label: string; onClose: () => void; onIssued: (billId: string) => void }) {
  const { can } = usePos();
  const [kind, setKind] = useState<'none' | 'percent' | 'amount'>('none');
  const [value, setValue] = useState('');
  const [pin, setPin] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const discount = (() => {
    if (kind === 'none' || !value.trim()) return { ok: true as const, d: undefined };
    if (kind === 'percent') {
      const n = Number(value);
      return Number.isInteger(n) && n >= 0 && n <= 100 ? { ok: true as const, d: { type: 'percent', value: n } } : { ok: false as const, msg: 'Enter a whole percentage from 0 to 100.' };
    }
    const p = parseRupees(value);
    return p !== null && p >= 0 ? { ok: true as const, d: { type: 'amount', value: p } } : { ok: false as const, msg: 'Enter an amount like 50 or 50.50.' };
  })();
  const needsPin = Boolean(discount.ok && discount.d && discount.d.value > 0 && !can('discount.apply'));

  useEffect(() => {
    if (!discount.ok) return;
    const h = window.setTimeout(() => {
      post<Preview>(`/api/tables/${tableId}/bill/preview`, { discount: discount.d })
        .then((p) => { setPreview(p); setFields({}); })
        .catch((e) => (e instanceof ApiError && Object.keys(e.fields).length ? setFields(e.fields) : setErr(message(e, 'Could not work out the bill.'))));
    }, 200);
    return () => window.clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableId, kind, value]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'F6') {
        e.preventDefault();
        document.getElementById('disc-kind')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function issue(e: FormEvent) {
    e.preventDefault();
    if (!discount.ok) return setFields({ discount: discount.msg });
    setBusy(true);
    try {
      const r = await post(`/api/tables/${tableId}/bill`, { discount: discount.d, ...(needsPin ? { approverPin: pin } : {}) });
      onIssued(r.bill.id);
    } catch (x) {
      if (x instanceof ApiError && (x.code === 'approval_required' || x.code === 'wrong_approver' || x.code === 'too_many_attempts')) setFields({ pin: x.message });
      else if (x instanceof ApiError && Object.keys(x.fields).length) setFields(x.fields);
      else setErr(message(x, 'Could not issue the bill.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal stack" role="dialog" aria-modal="true" aria-label={`Bill ${isOrderLabel(label) ? 'order' : 'table'} ${label}`} onSubmit={issue}>
        <div className="row">
          <h2 className="section-title">Bill {isOrderLabel(label) ? 'order' : 'table'} {label}</h2>
          <button type="button" className="btn" onClick={onClose}>
            <Icon name="close" /><span className="sr-only">Close</span> <span className="kbd">Esc</span>
          </button>
        </div>
        {err ? <Banner kind="error">{err}</Banner> : null}
        <div className="field">
          <label htmlFor="disc-kind">Discount</label> <span className="kbd hide-phone" aria-hidden="true">F6</span>
          <select id="disc-kind" aria-keyshortcuts="F6" value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setValue(''); }}>
            <option value="none">No discount</option>
            <option value="percent">Percentage (%)</option>
            <option value="amount">Flat amount (₹)</option>
          </select>
        </div>
        {kind !== 'none' ? (
          <Field
            label={kind === 'percent' ? 'Discount (%)' : 'Discount (₹)'}
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            error={fields.discount ?? (!discount.ok ? discount.msg : undefined)}
          />
        ) : null}
        {needsPin ? (
          <Field
            label="Manager or owner PIN"
            type="password"
            inputMode="numeric"
            maxLength={4}
            autoComplete="off"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            error={fields.pin}
            hint="A manager or owner must approve this discount."
          />
        ) : null}
        {preview ? (
          <dl className="totals">
            <dt>Subtotal</dt>
            <dd>{formatPaise(preview.subtotal)}</dd>
            {preview.discount ? (
              <>
                <dt>Discount</dt>
                <dd>−{formatPaise(preview.discount)}</dd>
              </>
            ) : null}
            {preview.taxes.map((t) => (
              <TaxRows key={t.rate} rate={t.rate} cgst={t.cgst} sgst={t.sgst} />
            ))}
            {preview.roundOff ? (
              <>
                <dt>Round off</dt>
                <dd>{preview.roundOff < 0 ? '−' : '+'}{formatPaise(Math.abs(preview.roundOff))}</dd>
              </>
            ) : null}
            <dt className="grand">TOTAL</dt>
            <dd className="grand">{formatPaise(preview.total)}</dd>
          </dl>
        ) : (
          <p className="muted">Working out the bill…</p>
        )}
        <p className="muted small">Unsent items go to the kitchen first.</p>
        <button className="btn primary big" type="submit" disabled={busy}>Issue bill</button>
      </form>
    </div>
  );
}

function TaxRows({ rate, cgst, sgst }: { rate: number; cgst: number; sgst: number }) {
  const r = String(rate / 2).replace(/\.0$/, '');
  return (
    <>
      <dt>CGST {r}%</dt>
      <dd>{formatPaise(cgst)}</dd>
      <dt>SGST {r}%</dt>
      <dd>{formatPaise(sgst)}</dd>
    </>
  );
}
