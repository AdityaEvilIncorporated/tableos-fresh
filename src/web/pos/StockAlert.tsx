import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { get } from '../api.ts';
import { Icon } from '../components/ui.tsx';

interface Alerts {
  count: number;
  items: { id: string; name: string }[];
}

/** A quiet warning on the floor screen while any menu item is out of stock, so nobody offers it. */
export function StockAlert({ refreshMs = 30_000 }: { refreshMs?: number }) {
  const [a, setA] = useState<Alerts | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => get<Alerts>('/api/stock/alerts').then((b) => !stop && setA(b)).catch(() => {});
    void load();
    const t = window.setInterval(load, refreshMs);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [refreshMs]);
  if (!a?.count) return null;
  return (
    <div className="ban wn" role="note" aria-label="Out of stock">
      <Icon name="inventory_2" />
      <span>
        Out of stock: <b>{a.items.map((i) => i.name).join(', ')}</b>. <Link to="/menu">Mark items back in stock</Link>
      </span>
    </div>
  );
}
