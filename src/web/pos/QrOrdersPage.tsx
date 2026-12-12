import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, get, post, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading, EmptyState } from '../components/ui.tsx';
import { usePos } from './session.tsx';

interface QrOrder {
  id: string;
  tableId: string;
  table: string;
  items: { name: string; variant: string | null; addons: string[]; qty: number; note: string; pricePaise: number }[];
  totalPaise: number;
  note: string;
  createdAt: string;
}

const message = errorText;
const ago = (iso: string) => {
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return m < 1 ? 'just now' : `${m} min ago`;
};

export function QrOrdersPage() {
  const { can } = usePos();
  const [orders, setOrders] = useState<QrOrder[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setOrders((await get<{ orders: QrOrder[] }>('/api/qr-orders')).orders);
      setLoaded(true);
    } catch (e) {
      setError(message(e, 'Could not load QR orders.'));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 10_000);
    return () => window.clearInterval(t);
  }, [load]);

  async function decide(o: QrOrder, path: 'accept' | 'reject', body: Record<string, unknown> = {}) {
    try {
      const r = await post(`/api/qr-orders/${o.id}/${path}`, body);
      setNote(r.message);
      setError('');
      window.dispatchEvent(new Event('tableos:qr-changed'));
      await load();
    } catch (e) {
      setError(message(e, 'That did not work. Reload QR orders and try again.'));
      setNote('');
    }
  }

  return (
    <div className="stack">
      <h1 className="page-title">QR orders</h1>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!loaded && !error ? <Loading label="Loading QR orders…" /> : null}
      {loaded && !orders.length ? (
        <EmptyState icon="qr_code_2">No QR orders waiting. New orders from table QR codes appear here.</EmptyState>
      ) : null}
      <div className="qr-list">
        {orders.map((o) => (
          <QrCard key={o.id} order={o} canDecide={can('qr.decide')} onDecide={decide} />
        ))}
      </div>
    </div>
  );
}

function QrCard({ order, canDecide, onDecide }: { order: QrOrder; canDecide: boolean; onDecide: (o: QrOrder, p: 'accept' | 'reject', b?: Record<string, unknown>) => Promise<void> }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <article className="card pad stack" aria-label={`QR order for table ${order.table}`}>
      <div className="row">
        <b className="panel-title">
          <Link to={`/tables/${order.tableId}`}>Table {order.table}</Link>
        </b>
        <span className="muted">{ago(order.createdAt)}</span>
      </div>
      <ul className="plain">
        {order.items.map((l, i) => (
          <li key={i} className="row">
            <span>
              {l.qty} x {l.name}
              {l.variant ? ` (${l.variant})` : ''}
              {l.addons.length ? ` + ${l.addons.join(', ')}` : ''}
              {l.note ? <span className="muted small block">Note: {l.note}</span> : null}
            </span>
            <span>{formatPaise(l.pricePaise)}</span>
          </li>
        ))}
      </ul>
      {order.note ? <p className="muted">Note: {order.note}</p> : null}
      <div className="row">
        <b>Total before tax</b>
        <b>{formatPaise(order.totalPaise)}</b>
      </div>
      {canDecide ? (
        rejecting ? (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void onDecide(order, 'reject', { reason });
            }}
          >
            <Field label="Reason (optional)" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} autoFocus />
            <div className="actions">
              <button className="btn danger" type="submit">Reject order</button>
              <button className="btn" type="button" onClick={() => setRejecting(false)}>Back</button>
            </div>
          </form>
        ) : (
          <div className="actions">
            <button className="btn primary" type="button" onClick={() => void onDecide(order, 'accept')}>
              <Icon name="check" />
              Accept
            </button>
            <button className="btn danger" type="button" onClick={() => setRejecting(true)}>
              <Icon name="close" />
              Reject
            </button>
          </div>
        )
      ) : null}
    </article>
  );
}
