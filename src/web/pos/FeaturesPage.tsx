import { useEffect, useState } from 'react';
import { errorText, get, post } from '../api.ts';
import { Banner, Icon, Loading, TextAreaField } from '../components/ui.tsx';
import { usePos, type PosFeature } from './session.tsx';

interface Request {
  id: string;
  featureKey: string;
  featureName: string;
  status: 'open' | 'quoted' | 'accepted' | 'declined' | 'done';
  quoteMonthlyPaise: number | null;
  declineNote: string | null;
  createdAt: string;
}

export const MODULE_NAMES: Record<string, string> = {
  orders_billing: 'Orders and billing',
  tables_staff: 'Tables and staff',
  kitchen_print_cash: 'Kitchen, printing and cash',
  guest_loyalty: 'Guests and loyalty',
  owner_stock_integrations: 'Owner, stock and integrations',
  compliance_payments_growth: 'Compliance, payments and growth',
};

const STATUS: Record<Request['status'], string> = {
  open: 'Asked; support will call you',
  quoted: 'Price sent; support will confirm with you',
  accepted: 'You said yes; switching on soon',
  declined: 'Not added',
  done: 'Switched on',
};

/** /features for the owner: what is on, and a way to ask TableOS for more (switches stay with TableOS staff). */
export function OwnerFeaturesPage() {
  const { me, features } = usePos();
  const [requests, setRequests] = useState<Request[]>([]);
  const [asking, setAsking] = useState<PosFeature | null>(null);
  const [note, setNote] = useState('');
  const [ok, setOk] = useState('');
  const [error, setError] = useState('');
  const owner = me?.staff?.role === 'owner';
  const hub = me?.app === 'hub';
  const load = async () => {
    try {
      setRequests((await get<{ requests: Request[] }>('/api/features/requests')).requests);
    } catch (e) {
      setError(errorText(e, 'Could not load your requests.'));
    }
  };
  useEffect(() => {
    if (owner) void load();
  }, [owner]);
  if (!me) return <Loading />;
  if (!owner) return <Banner kind="error">Only the owner can see the restaurant's features.</Banner>;
  if (!features) return <Loading label="Loading features…" />;
  async function send() {
    if (!asking) return;
    try {
      const r = await post<{ message: string }>('/api/features/requests', { featureKey: asking.key, note });
      setOk(r.message);
      setError('');
      setAsking(null);
      setNote('');
      await load();
    } catch (e) {
      setError(errorText(e, 'Could not send the request.'));
    }
  }
  const openReq = (key: string) => requests.find((r) => r.featureKey === key && ['open', 'quoted', 'accepted'].includes(r.status));
  const shown = features.filter((f) => f.built !== false);
  const modules = Object.keys(MODULE_NAMES).filter((m) => shown.some((f) => f.module === m));
  return (
    <div className="stack">
      <h1 className="page-title">Features</h1>
      <p className="muted" style={{ margin: 0 }}>
        What is switched on for this outlet. To add something, ask here and TableOS support will call you with the price before anything changes.
      </p>
      {ok ? <Banner kind="ok">{ok}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      {asking ? (
        <section className="card pad stack" aria-label={`Ask for ${asking.name}`}>
          <b>Ask for {asking.name}</b>
          <TextAreaField label="Anything support should know (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          <div className="actions">
            <button className="btn primary" type="button" onClick={send}>Send request</button>
            <button className="btn" type="button" onClick={() => setAsking(null)}>Cancel</button>
          </div>
        </section>
      ) : null}
      {requests.length ? (
        <section className="card pad stack" aria-label="Your requests">
          <h2 className="section-title">Your requests</h2>
          <ul className="feed">
            {requests.map((r) => (
              <li key={r.id}>
                <b>{r.featureName}</b> <span className="muted">· {STATUS[r.status]}</span>
                {r.declineNote ? <span className="muted"> · {r.declineNote}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {modules.map((m) => (
        <section key={m} className="card pad stack" aria-label={MODULE_NAMES[m]}>
          <h2 className="section-title">{MODULE_NAMES[m]}</h2>
          <ul className="feature-list">
            {shown.filter((f) => f.module === m).map((f) => (
              <li key={f.key} className="row">
                <span>
                  <span className={`chip ${f.on ? 'free' : 'neutral'}`}>
                    <Icon name={f.on ? 'check_circle' : 'block'} />
                    {f.on ? 'On' : 'Off'}
                  </span>{' '}
                  {f.name}
                  {!f.on && f.message ? <span className="muted hint"> {f.message}</span> : null}
                </span>
                {!f.on && !hub ? (
                  openReq(f.key) ? (
                    <span className="muted">Asked</span>
                  ) : (
                    <button className="btn small" type="button" onClick={() => setAsking(f)}>
                      Ask<span className="sr-only"> for {f.name}</span>
                    </button>
                  )
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
