import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatPaise, parseRupees } from '../../shared/money.ts';
import { ApiError, get, post } from '../api.ts';
import { Banner, Field, Icon } from '../components/ui.tsx';

interface Shift {
  id: string;
  status: 'open' | 'closed';
  openedBy: string;
  openedAt: string;
  opening: number;
  cashPayments: number;
  cashRefunds: number;
  cardPayments: number;
  upiPayments: number;
  expected: number;
  counted: number | null;
  difference: number | null;
  closedAt: string | null;
}

const message = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const signed = (p: number) => (p < 0 ? `−${formatPaise(-p)}` : formatPaise(p));

/** Open the cash shift, follow its cash, and close it against the counted cash. */
export function ShiftPage() {
  const [shift, setShift] = useState<Shift | null>(null);
  const [recent, setRecent] = useState<Shift[]>([]);
  const [closed, setClosed] = useState<Shift | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await get<{ shift: Shift | null; recent: Shift[] }>('/api/shifts/current');
      setShift(r.shift);
      setRecent(r.recent);
      setLoaded(true);
    } catch (e) {
      setError(message(e, 'Could not load the shift.'));
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!loaded) return error ? <Banner kind="error">{error}</Banner> : <p className="muted">Loading…</p>;
  return (
    <section className="stack">
      <h1 className="page-title">Shift</h1>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {closed ? <ClosedSummary s={closed} /> : null}
      {shift ? (
        <CloseShift shift={shift} onClosed={(s) => { setClosed(s); void load(); }} onError={setError} />
      ) : (
        <OpenShift onOpened={() => { setClosed(null); void load(); }} onError={setError} />
      )}
      {recent.filter((s) => s.status === 'closed').length ? (
        <div className="card pad">
          <h2 className="section-title">Recent shifts</h2>
          <table className="data">
            <thead>
              <tr><th>Opened</th><th>By</th><th className="num">Expected</th><th className="num">Counted</th><th className="num">Difference</th></tr>
            </thead>
            <tbody>
              {recent.filter((s) => s.status === 'closed').map((s) => (
                <tr key={s.id}>
                  <td>{when(s.openedAt)}</td>
                  <td>{s.openedBy}</td>
                  <td className="num">{formatPaise(s.expected)}</td>
                  <td className="num">{formatPaise(s.counted ?? 0)}</td>
                  <td className="num">{signed(s.difference ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function OpenShift({ onOpened, onError }: { onOpened: () => void; onError: (m: string) => void }) {
  const [amount, setAmount] = useState('');
  const [err, setErr] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const paise = parseRupees(amount || '0');
    if (paise === null || paise < 0) return setErr('Enter the opening cash in rupees, 0 or more.');
    try {
      await post('/api/shifts/open', { openingCash: paise });
      onOpened();
    } catch (x) {
      onError(message(x, 'Could not open the shift.'));
    }
  }
  return (
    <form className="card pad stack narrow" onSubmit={(e) => void submit(e)} aria-label="Open shift" noValidate>
      <h2 className="section-title">Open shift</h2>
      <p className="muted">No shift is open. Count the cash in the drawer to start.</p>
      <Field label="Opening cash (₹)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={err} />
      <button className="btn primary big" type="submit">Open shift</button>
    </form>
  );
}

function CloseShift({ shift, onClosed, onError }: { shift: Shift; onClosed: (s: Shift) => void; onError: (m: string) => void }) {
  const [closing, setClosing] = useState(false);
  const [counted, setCounted] = useState('');
  const [err, setErr] = useState('');
  const paise = counted.trim() ? parseRupees(counted) : null;
  const diff = paise === null ? null : paise - shift.expected;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (paise === null || paise < 0) return setErr('Enter the counted cash in rupees, 0 or more.');
    setErr('');
    try {
      const r = await post<{ shift: Shift }>('/api/shifts/close', { countedCash: paise });
      onClosed(r.shift);
    } catch (x) {
      onError(message(x, 'Could not close the shift.'));
    }
  }
  return (
    <div className="grid-2">
      <div className="card pad stack">
        <h2 className="section-title">Open shift</h2>
        <p>
          {shift.openedBy} · started {when(shift.openedAt)}
        </p>
        <dl className="sums">
          <dt>Opening cash</dt><dd>{formatPaise(shift.opening)}</dd>
          <dt>Cash payments</dt><dd>{formatPaise(shift.cashPayments)}</dd>
          <dt>Cash refunds</dt><dd>−{formatPaise(shift.cashRefunds)}</dd>
          <dt>Card</dt><dd>{formatPaise(shift.cardPayments)}</dd>
          <dt>UPI</dt><dd>{formatPaise(shift.upiPayments)}</dd>
          <dt><b>Expected cash</b></dt><dd><b>{formatPaise(shift.expected)}</b></dd>
        </dl>
        {!closing ? (
          <button type="button" className="btn primary big" onClick={() => setClosing(true)}>Close shift</button>
        ) : null}
      </div>
      {closing ? (
        <form className="card pad stack" onSubmit={(e) => void submit(e)} aria-label="Close this shift" noValidate>
          <h2 className="section-title">Close this shift?</h2>
          <p>Expected cash {formatPaise(shift.expected)}</p>
          <Field label="Counted cash (₹)" inputMode="decimal" autoFocus value={counted} onChange={(e) => setCounted(e.target.value)} error={err} />
          {diff !== null && diff !== 0 && paise !== null && paise >= 0 ? (
            <Banner kind="warn">
              Difference: {signed(diff)} ({diff < 0 ? 'short' : 'over'}). Recount before you confirm.
            </Banner>
          ) : null}
          <div className="row-left">
            <button className="btn primary" type="submit">Confirm</button>
            <button className="btn" type="button" onClick={() => { setClosing(false); setCounted(''); }}>Cancel</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function ClosedSummary({ s }: { s: Shift }) {
  return (
    <div className="card pad stack" role="status">
      <b>
        <Icon name="check_circle" /> Shift closed
      </b>
      <span>Expected {formatPaise(s.expected)}</span>
      <span>Counted {formatPaise(s.counted ?? 0)}</span>
      <span>Difference {signed(s.difference ?? 0)}</span>
    </div>
  );
}
