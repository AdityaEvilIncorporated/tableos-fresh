import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { newRequestKey, RETRY_DELAYS_MS } from '../api.ts';

interface Price {
  id: string;
  name: string;
  pricePaise: number;
}
interface Item {
  id: string;
  name: string;
  description: string;
  pricePaise: number;
  outOfStock: boolean;
  variants: Price[];
  addons: Price[];
}
interface Menu {
  restaurant: string;
  table: { code: string; label: string };
  available: boolean;
  unavailableMessage?: string;
  categories: { id: string; name: string; items: Item[] }[];
}
interface CartLine {
  key: string;
  item: Item;
  variant: Price | null;
  addons: Price[];
  qty: number;
  note: string;
}

const STORE = (code: string) => `tableos-qr-orders-${code}`;
const unit = (l: Pick<CartLine, 'item' | 'variant' | 'addons'>) => (l.variant?.pricePaise ?? l.item.pricePaise) + l.addons.reduce((n, a) => n + a.pricePaise, 0);

async function call<T>(method: string, url: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: { message: string } } }> {
  const headers: Record<string, string> = body ? { 'content-type': 'application/json' } : {};
  // Phones lose signal: an order is sent again with the same key, and the server never places it twice.
  if (method !== 'GET') headers['idempotency-key'] = newRequestKey();
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
      return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
    } catch {
      if (method === 'GET' || attempt >= RETRY_DELAYS_MS.length) {
        return { ok: false, status: 0, data: { error: { message: 'No connection. Check your internet and try again.' } } as T & { error: { message: string } } };
      }
      await new Promise((res) => setTimeout(res, RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** The customer's QR ordering page: no sign-in, no personal details. */
export function CustomerOrder() {
  const code = (useParams().tableCode ?? '').toUpperCase();
  const [menu, setMenu] = useState<Menu | null>(null);
  const [fatal, setFatal] = useState('');
  const [cat, setCat] = useState('');
  const [cart, setCart] = useState<CartLine[]>([]);
  const [choosing, setChoosing] = useState<Item | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [placed, setPlaced] = useState<{ id: string; message: string }[]>([]);

  const loadMenu = useCallback(async () => {
    const r = await call<Menu>('GET', `/api/public/tables/${encodeURIComponent(code)}/menu`);
    if (!r.ok) return setFatal(r.data.error?.message ?? 'This table code is not valid. Please ask the staff.');
    setMenu(r.data);
    setCat((c) => c || r.data.categories[0]?.id || '');
  }, [code]);

  // Orders placed from this phone, so their status survives a reload.
  const refreshPlaced = useCallback(async () => {
    const ids: string[] = JSON.parse(localStorage.getItem(STORE(code)) ?? '[]');
    const out: { id: string; message: string }[] = [];
    for (const id of ids.slice(-5)) {
      const r = await call<{ message: string }>('GET', `/api/public/orders/${id}`);
      if (r.ok) out.push({ id, message: r.data.message });
    }
    setPlaced(out);
  }, [code]);

  useEffect(() => {
    void loadMenu();
    void refreshPlaced();
    const t = window.setInterval(() => {
      void refreshPlaced();
      void loadMenu();
    }, 10_000);
    return () => window.clearInterval(t);
  }, [loadMenu, refreshPlaced]);

  const total = useMemo(() => cart.reduce((n, l) => n + unit(l) * l.qty, 0), [cart]);
  const count = cart.reduce((n, l) => n + l.qty, 0);

  function add(item: Item, variant: Price | null = null, addons: Price[] = [], qty = 1, note = '') {
    const key = `${item.id}|${variant?.id ?? ''}|${addons.map((a) => a.id).sort().join(',')}|${note}`;
    setCart((c) => (c.some((l) => l.key === key) ? c.map((l) => (l.key === key ? { ...l, qty: Math.min(99, l.qty + qty) } : l)) : [...c, { key, item, variant, addons, qty, note }]));
  }
  const change = (key: string, d: number) => setCart((c) => c.map((l) => (l.key === key ? { ...l, qty: l.qty + d } : l)).filter((l) => l.qty > 0));

  async function place() {
    setBusy(true);
    setError('');
    const r = await call<{ order: { id: string }; message: string }>('POST', `/api/public/tables/${encodeURIComponent(code)}/orders`, {
      items: cart.map((l) => ({ menuItemId: l.item.id, variantId: l.variant?.id, addonIds: l.addons.map((a) => a.id), qty: l.qty, note: l.note })),
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.data.error?.message ?? 'Your order did not go through. Please try again.');
      if (r.status === 409) void loadMenu();
      return;
    }
    const ids: string[] = JSON.parse(localStorage.getItem(STORE(code)) ?? '[]');
    localStorage.setItem(STORE(code), JSON.stringify([...ids, r.data.order.id].slice(-10)));
    setCart([]);
    setPlaced((p) => [...p, { id: r.data.order.id, message: r.data.message }]);
    window.scrollTo({ top: 0 });
  }

  if (fatal) {
    return (
      <div className="qr-page qr-center">
        <span className="ms big-icon" aria-hidden="true">qr_code_2</span>
        <p role="alert">{fatal}</p>
      </div>
    );
  }
  if (!menu) return <div className="qr-page qr-center"><p className="muted">Loading the menu…</p></div>;
  const title = `${menu.restaurant} · Table ${menu.table.label}`;

  if (!menu.available) {
    return (
      <div className="qr-page qr-center">
        <span className="ms big-icon warn" aria-hidden="true">storefront</span>
        <h1>{title}</h1>
        <p role="alert">{menu.unavailableMessage}</p>
      </div>
    );
  }

  const items = menu.categories.find((c) => c.id === cat)?.items ?? [];
  return (
    <div className="qr-page">
      <header className="qr-head">
        <h1>{title}</h1>
        <div>Pick what you like. No sign-in needed.</div>
      </header>
      {placed.length ? (
        <section className="qr-status" aria-label="Your orders">
          {placed.map((p, i) => (
            <div key={p.id} className="card qr-note" role="status">
              <span className="ms" aria-hidden="true">{p.message.startsWith('Order sent') ? 'hourglass_top' : p.message.startsWith('Your order was accepted') ? 'check_circle' : 'info'}</span>{' '}
              {placed.length > 1 ? `Order ${i + 1}: ` : ''}
              {p.message}
            </div>
          ))}
        </section>
      ) : null}
      <div className="chips" role="group" aria-label="Categories">
        {menu.categories.map((c) => (
          <button key={c.id} type="button" className="btn" aria-pressed={cat === c.id} onClick={() => setCat(c.id)}>
            {c.name}
          </button>
        ))}
      </div>
      {items.map((it) => (
        <div key={it.id} className={`card qr-item${it.outOfStock ? ' oos' : ''}`}>
          <div>
            <b>{it.name}</b>
            {it.description ? <span className="muted">{it.description}</span> : null}
            <div className="money">{formatPaise(it.variants.length ? Math.min(...it.variants.map((v) => v.pricePaise)) : it.pricePaise)}</div>
            {it.outOfStock ? (
              <span className="chip busy">
                <span className="ms" aria-hidden="true">block</span>Out of stock
              </span>
            ) : null}
          </div>
          {!it.outOfStock ? (
            <button type="button" className="btn add" aria-label={`Add ${it.name}`} onClick={() => (it.variants.length || it.addons.length ? setChoosing(it) : add(it))}>
              Add
            </button>
          ) : null}
        </div>
      ))}
      {cart.length ? (
        <section className="qr-cart" aria-label="Your order">
          <h2>Your order</h2>
          {cart.map((l) => (
            <div key={l.key} className="row qr-line">
              <span>
                {l.item.name}
                {l.variant ? ` (${l.variant.name})` : ''}
                {l.addons.length ? ` + ${l.addons.map((a) => a.name).join(', ')}` : ''}
                {l.note ? <span className="muted block">Note: {l.note}</span> : null}
              </span>
              <span className="q">
                <button type="button" aria-label={`One less ${l.item.name}`} onClick={() => change(l.key, -1)}>−</button>
                <b>{l.qty}</b>
                <button type="button" aria-label={`One more ${l.item.name}`} onClick={() => change(l.key, 1)}>+</button>
              </span>
            </div>
          ))}
        </section>
      ) : null}
      <div className="bar">
        {error ? <p className="field-error" role="alert">{error}</p> : null}
        <div className="row">
          <span>
            {count} {count === 1 ? 'item' : 'items'} in cart
          </span>
          <b>{formatPaise(total)}</b>
        </div>
        <button type="button" className="btn primary big wide" disabled={!cart.length || busy} onClick={() => void place()}>
          Place order
        </button>
        <p className="muted small">Prices exclude GST. You pay at the table after your meal.</p>
      </div>
      {choosing ? <Options item={choosing} onClose={() => setChoosing(null)} onAdd={(v, a, q, n) => { add(choosing, v, a, q, n); setChoosing(null); }} /> : null}
    </div>
  );
}

function Options({ item, onClose, onAdd }: { item: Item; onClose: () => void; onAdd: (v: Price | null, a: Price[], qty: number, note: string) => void }) {
  const [variant, setVariant] = useState<Price | null>(item.variants.length === 1 ? item.variants[0] : null);
  const [addons, setAddons] = useState<Price[]>([]);
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  return (
    <div className="modal-backdrop">
      <form
        className="modal stack"
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
        onSubmit={(e) => {
          e.preventDefault();
          if (item.variants.length && !variant) return setErr(`Choose a variant for ${item.name}.`);
          onAdd(variant, addons, qty, note.trim());
        }}
      >
        <div className="row">
          <h2 className="section-title">{item.name}</h2>
          <button type="button" className="btn" onClick={onClose} aria-label="Close">
            <span className="ms" aria-hidden="true">close</span>
          </button>
        </div>
        {item.variants.length ? (
          <fieldset className="prices">
            <legend>Choose one</legend>
            {item.variants.map((v) => (
              <label key={v.id} className="choice">
                <input type="radio" name="variant" checked={variant?.id === v.id} onChange={() => setVariant(v)} />
                {v.name} <span className="muted">{formatPaise(v.pricePaise)}</span>
              </label>
            ))}
            {err ? <span className="field-error" role="alert">{err}</span> : null}
          </fieldset>
        ) : null}
        {item.addons.length ? (
          <fieldset className="prices">
            <legend>Add-ons</legend>
            {item.addons.map((a) => (
              <label key={a.id} className="choice">
                <input
                  type="checkbox"
                  checked={addons.some((x) => x.id === a.id)}
                  onChange={(e) => setAddons(e.target.checked ? [...addons, a] : addons.filter((x) => x.id !== a.id))}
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
        <div className="field">
          <label htmlFor="qr-note">Note for the kitchen (optional)</label>
          <input id="qr-note" value={note} maxLength={120} onChange={(e) => setNote(e.target.value)} />
        </div>
        <button className="btn primary big" type="submit">
          Add {qty} · {formatPaise(unit({ item, variant, addons }) * qty)}
        </button>
      </form>
    </div>
  );
}
