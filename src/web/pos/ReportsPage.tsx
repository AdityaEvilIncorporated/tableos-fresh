import { useCallback, useEffect, useState } from 'react';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, get, errorText } from '../api.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';

interface Row {
  date: string;
  bills: number;
  subtotal: number;
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  roundOff: number;
  total: number;
  refunds: number;
  net: number;
}
interface Report {
  from: string;
  to: string;
  days: Row[];
  totals: Omit<Row, 'date'>;
  topItems: { name: string; quantity: number; amount: number }[];
  paymentMix: { cash: number; card: number; upi: number };
  taxTotals: { rate: number; taxable: number; cgst: number; sgst: number }[];
}

interface Summary {
  date: string;
  weekday: string;
  highlights: string[];
  lastWeek: { date: string; net: number; changePercent: number | null };
}

const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const signed = (p: number) => (p < 0 ? `−${formatPaise(-p)}` : formatPaise(p));
const pretty = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Owner and manager reports for a range of business dates. */
export function ReportsPage() {
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [summary, setSummary] = useState<Summary | null>(null);

  const load = useCallback(async (f: string, t: string) => {
    setError('');
    setSummary(null);
    try {
      setReport(await get<Report>(`/api/reports/daily?from=${f}&to=${t}`));
      // One day: the owner's summary with last week's comparison and loose ends.
      if (f === t) setSummary(await get<Summary>(`/api/reports/summary?date=${f}`).catch(() => null));
    } catch (e) {
      setError(errorText(e, 'Could not load the report.'));
    }
  }, []);
  useEffect(() => void load(today(), today()), [load]);

  const mixTotal = report ? Math.max(1, report.paymentMix.cash + report.paymentMix.card + report.paymentMix.upi) : 1;
  return (
    <section className="stack">
      <div className="row toolbar">
        <h1 className="page-title">Reports · {report ? (report.from === report.to ? pretty(report.from) : `${pretty(report.from)} to ${pretty(report.to)}`) : ''}</h1>
        <button type="button" className="btn no-print" onClick={() => window.print()}>
          <Icon name="print" /> Print
        </button>
      </div>
      {!report && !error ? <Loading label="Loading the report…" /> : null}
      <form className="row-left no-print" aria-label="Date range" onSubmit={(e) => { e.preventDefault(); void load(from, to); }}>
        <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <button className="btn primary" type="submit">Show</button>
      </form>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {report ? (
        <>
          {summary ? (
            <div className="card pad" aria-label="Day summary">
              <h2 className="section-title">Day summary · {summary.weekday}</h2>
              <ul className="highlights">
                {summary.highlights.map((h) => <li key={h}>{h}</li>)}
              </ul>
            </div>
          ) : null}
          <div className="grid-2">
            <div className="card pad">
              <h2 className="section-title">Daily sales</h2>
              <div className="big-money">{formatPaise(report.totals.net)}</div>
              <p className="muted">
                {report.totals.bills} bills
                {report.totals.bills ? ` · average ${formatPaise(Math.round(report.totals.total / report.totals.bills))}` : ''}
              </p>
            </div>
            <div className="card pad">
              <h2 className="section-title">Payment mix</h2>
              <dl className="sums">
                {(['cash', 'upi', 'card'] as const).map((m) => (
                  <div key={m} className="contents">
                    <dt>{m === 'upi' ? 'UPI' : m[0].toUpperCase() + m.slice(1)}</dt>
                    <dd>
                      {signed(report.paymentMix[m])} · {Math.round((report.paymentMix[m] * 100) / mixTotal)}%
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
          <div className="card pad scroll-x" tabIndex={0} role="region" aria-label="Daily sales table">
            <table className="data" aria-label="Daily sales">
              <thead>
                <tr>
                  <th>Date</th><th className="num">Bills</th><th className="num">Subtotal</th><th className="num">Discount</th><th className="num">Taxable</th>
                  <th className="num">CGST</th><th className="num">SGST</th><th className="num">Round off</th><th className="num">Total</th><th className="num">Refunds</th><th className="num">Net</th>
                </tr>
              </thead>
              <tbody>
                {report.days.map((d) => (
                  <tr key={d.date}>
                    <td>{pretty(d.date)}</td><td className="num">{d.bills}</td><td className="num">{formatPaise(d.subtotal)}</td><td className="num">{formatPaise(d.discount)}</td>
                    <td className="num">{formatPaise(d.taxable)}</td><td className="num">{formatPaise(d.cgst)}</td><td className="num">{formatPaise(d.sgst)}</td>
                    <td className="num">{signed(d.roundOff)}</td><td className="num">{formatPaise(d.total)}</td><td className="num">{formatPaise(d.refunds)}</td><td className="num">{signed(d.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="grid-2">
            <div className="card pad">
              <h2 className="section-title">Top items</h2>
              {report.topItems.length ? (
                <table className="data" aria-label="Top items">
                  <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Sales</th></tr></thead>
                  <tbody>
                    {report.topItems.map((t) => (
                      <tr key={t.name}><td>{t.name}</td><td className="num">{t.quantity}</td><td className="num">{formatPaise(t.amount)}</td></tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">No bills in this range.</p>
              )}
            </div>
            <div className="card pad">
              <h2 className="section-title">Tax totals</h2>
              {report.taxTotals.length ? (
                <table className="data" aria-label="Tax totals">
                  <thead><tr><th>GST rate</th><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th></tr></thead>
                  <tbody>
                    {report.taxTotals.map((t) => (
                      <tr key={t.rate}><td>{t.rate}%</td><td className="num">{formatPaise(t.taxable)}</td><td className="num">{formatPaise(t.cgst)}</td><td className="num">{formatPaise(t.sgst)}</td></tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted">No tax in this range.</p>
              )}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
