import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';

interface Entry {
  id: string;
  at: string;
  action: string;
  summary: string;
  staff: { name: string; role: string } | null;
}

const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const time = (iso: string) => {
  const ist = new Date(new Date(iso).getTime() + 330 * 60_000).toISOString();
  return `${ist.slice(8, 10)}-${ist.slice(5, 7)} ${ist.slice(11, 16)}`;
};
const ROLE: Record<string, string> = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', waiter: 'Waiter' };

export const ACTIVITY_KINDS: { value: string; label: string }[] = [
  { value: '', label: 'Everything' },
  { value: 'bill.', label: 'Bills, voids and refunds' },
  { value: 'payment.', label: 'Payments' },
  { value: 'item.', label: 'Cancelled and removed items' },
  { value: 'stock.', label: 'Stock' },
  { value: 'shift.', label: 'Shifts' },
  { value: 'menu.', label: 'Menu changes' },
  { value: 'staff.', label: 'Staff changes' },
  { value: 'access.', label: 'Refused actions' },
  { value: 'pin.', label: 'PIN lockouts' },
];

/** Who did what at this outlet (owner and manager). */
export function ActivityPage() {
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [kind, setKind] = useState('');
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async (f: string, t: string, k: string) => {
    setError('');
    try {
      const q = new URLSearchParams({ from: f, to: t });
      if (k) q.set('action', k);
      setEntries((await get<{ entries: Entry[] }>(`/api/activity?${q}`)).entries);
    } catch (e) {
      setError(errorText(e, 'Could not load the activity log.'));
    }
  }, []);
  useEffect(() => void load(today(), today(), ''), [load]);

  return (
    <section className="stack">
      <div className="row toolbar">
        <h1 className="page-title">Activity</h1>
      </div>
      <form className="row-left" aria-label="Filter activity" onSubmit={(e) => { e.preventDefault(); void load(from, to, kind); }}>
        <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <div className="field">
          <label htmlFor="activity-kind">Show</label>
          <select id="activity-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            {ACTIVITY_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
        </div>
        <button className="btn primary" type="submit">Show</button>
      </form>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {entries === null && !error ? <Loading /> : null}
      {entries && !entries.length ? (
        <section className="card empty"><p>Nothing recorded for these dates.</p></section>
      ) : null}
      {entries?.length ? (
        <div className="card pad scroll-x" tabIndex={0} role="region" aria-label="Activity entries">
          <table className="data" aria-label="Activity">
            <thead><tr><th>Time</th><th>Who</th><th>What happened</th></tr></thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className={e.action.startsWith('access.') || e.action.startsWith('pin.') ? 'warn-row' : undefined}>
                  <td className="nowrap">{time(e.at)}</td>
                  <td>{e.staff ? `${e.staff.name} (${ROLE[e.staff.role] ?? e.staff.role})` : <span className="muted"><Icon name="smartphone" /> Till</span>}</td>
                  <td className="wrap">{e.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {entries.length >= 200 ? <p className="muted">Showing the latest 200 entries. Choose fewer days to see the rest.</p> : null}
        </div>
      ) : null}
    </section>
  );
}
