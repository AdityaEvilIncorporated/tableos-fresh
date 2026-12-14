import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { get, post, errorText } from '../api.ts';
import { Banner, EmptyState, Icon, Loading } from '../components/ui.tsx';
import { usePos } from './session.tsx';

interface CounterOrder {
  tableId: string;
  orderId: string;
  orderNo: number;
  status: 'open' | 'billed' | 'closed';
  openedAt: string;
  items: number;
  pending: number;
  amountPaise: number;
  billId: string | null;
  invoice: string | null;
}

const STATE = {
  open: { label: 'Open', chip: 'busy', icon: 'timer', card: 'o' },
  billed: { label: 'Billed', chip: 'billed', icon: 'receipt', card: 'b' },
  closed: { label: 'Paid', chip: 'free', icon: 'check_circle', card: 'f' },
} as const;

/** Orders without a table: start one, open the live ones, and see today's paid ones (spec section 8). */
export function OrdersPage() {
  const { me } = usePos();
  const nav = useNavigate();
  const [live, setLive] = useState<CounterOrder[]>([]);
  const [paid, setPaid] = useState<CounterOrder[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await get<{ live: CounterOrder[]; paid: CounterOrder[] }>('/api/counter-orders');
      setLive(r.live);
      setPaid(r.paid);
      setLoaded(true);
    } catch (e) {
      setError(errorText(e, 'Could not load orders.'));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  const start = async () => {
    setBusy(true);
    try {
      const r = await post<{ table: { id: string } }>('/api/counter-orders');
      nav(`/tables/${r.table.id}`);
    } catch (e) {
      setError(errorText(e, 'Could not start an order.'));
      setBusy(false);
    }
  };

  const card = (o: CounterOrder) => {
    const s = STATE[o.status];
    const to = o.status === 'open' ? `/tables/${o.tableId}` : o.billId ? `/bills/${o.billId}` : `/tables/${o.tableId}`;
    return (
      <article key={o.orderId} className={`card t ${s.card}`} aria-label={`Order #${o.orderNo}`}>
        <div className="row">
          <Link className="t-link" to={to} aria-label={`Open order #${o.orderNo}`}>
            <b>#{o.orderNo}</b>
          </Link>
          <span className={`chip ${s.chip}`}>
            <Icon name={s.icon} />
            {s.label}
          </span>
        </div>
        <div className="muted">
          {o.items} {o.items === 1 ? 'item' : 'items'}
          {o.pending ? ` · ${o.pending} not sent` : ''}
        </div>
        <div className="m">{formatPaise(o.amountPaise)}</div>
        <div className="muted small">{o.invoice ?? new Date(o.openedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</div>
      </article>
    );
  };

  return (
    <div className="stack">
      <div className="row toolbar">
        <div>
          <h1 className="page-title">Orders</h1>
          {me?.outlet && me.staff ? (
            <p className="muted subtitle">
              {me.outlet.code} · {me.outlet.name} · {me.staff.name}
            </p>
          ) : null}
        </div>
        <div className="actions">
          <button className="btn primary big" disabled={busy} onClick={() => void start()}>
            <Icon name="add" />
            New order
          </button>
        </div>
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!loaded && !error ? <Loading label="Loading orders…" /> : null}
      {loaded && !live.length ? <EmptyState icon="receipt_long">No open orders. Tap New order to take one.</EmptyState> : null}
      {live.length ? (
        <section className="stack" aria-label="Open orders">
          <h2 className="section-title">Open</h2>
          <div className="table-grid">{live.map(card)}</div>
        </section>
      ) : null}
      {paid.length ? (
        <section className="stack" aria-label="Paid today">
          <h2 className="section-title">Paid today</h2>
          <div className="table-grid">{paid.map(card)}</div>
        </section>
      ) : null}
    </div>
  );
}
