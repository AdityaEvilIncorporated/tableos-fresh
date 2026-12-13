import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { NavLink } from 'react-router';
import { formatPaise } from '../../shared/money.ts';
import { ApiError, get, post, errorText } from '../api.ts';
import { Banner, EmptyState, Field, Icon, Loading } from '../components/ui.tsx';
import { usePos } from './session.tsx';

interface OutletCard {
  id: string;
  code: string;
  name: string;
  windowsApp: boolean;
  sales: number;
  bills: number;
  openTables: number;
  tables: number;
  lastHeartbeat: string | null;
  printer: { mode: 'virtual' | 'network'; address: string | null; lastJob: 'printed' | 'failed' | 'queued' | null; failedToday: number };
}
interface Overview {
  restaurant: { id: string; name: string };
  date: string;
  outlets: OutletCard[];
  totals: { outlets: number; sales: number; bills: number; openTables: number };
}
interface OutletRef {
  id: string;
  code: string;
  name: string;
}

const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const signed = (p: number) => (p < 0 ? `−${formatPaise(-p)}` : formatPaise(p));
const pretty = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const ist = (iso: string) => new Date(iso).toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/** A till counts as live when it was heard from in the last 2 minutes (heartbeat every 30 s). */
const LIVE_MS = 2 * 60_000;

function OwnerTabs() {
  return (
    <nav className="tabs no-print" aria-label="Outlets">
      <NavLink end to="/owner">
        <Icon name="storefront" /> Today
      </NavLink>
      <NavLink to="/owner/reports">
        <Icon name="bar_chart" /> Reports
      </NavLink>
      <NavLink to="/owner/compare">
        <Icon name="compare_arrows" /> Compare
      </NavLink>
      <NavLink to="/owner/menu">
        <Icon name="restaurant_menu" /> Menus
      </NavLink>
      <NavLink to="/owner/data">
        <Icon name="folder_zip" /> Data
      </NavLink>
    </nav>
  );
}

function OwnerOnly({ children }: { children: React.ReactNode }) {
  const { me } = usePos();
  if (me?.staff?.role !== 'owner') {
    return <EmptyState icon="lock">Only the owner can see all outlets together. Ask the owner to sign in with their PIN.</EmptyState>;
  }
  return <>{children}</>;
}

/** Owner dashboard: one card per outlet with today's figures, plus totals across outlets. */
export function OwnerDashboard() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await get<Overview>('/api/owner/overview'));
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not load the outlets. Check the connection, then try again.'));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(load, 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  return (
    <OwnerOnly>
      <section className="stack">
        <div className="row toolbar">
          <h1 className="page-title">Outlets{data ? ` · ${data.restaurant.name}` : ''}</h1>
        </div>
        <OwnerTabs />
        {error ? <Banner kind="error">{error}</Banner> : null}
        {!data && !error ? <Loading label="Loading outlets…" /> : null}
        {data ? (
          <>
            <div className="grid-2 owner-totals" role="region" aria-label="All outlets today">
              <div className="card pad">
                <h2 className="section-title">Sales today · all outlets</h2>
                <div className="big-money">{signed(data.totals.sales)}</div>
                <p className="muted">
                  {data.totals.bills} bills · {data.totals.openTables} open tables · {data.totals.outlets} outlets
                </p>
              </div>
            </div>
            <ul className="outlet-cards" aria-label="Outlets today">
              {data.outlets.map((o) => {
                const live = o.lastHeartbeat && Date.now() - Date.parse(o.lastHeartbeat) < LIVE_MS;
                const printerBad = o.printer.lastJob === 'failed';
                return (
                  <li key={o.id} className="card pad stack outlet-card" aria-label={`${o.name} (${o.code})`}>
                    <div className="row toolbar">
                      <h2 className="section-title">
                        {o.name} <span className="muted">· {o.code}</span>
                      </h2>
                      <span className={`chip ${live ? 'free' : 'busy'}`}>
                        <Icon name={live ? 'wifi' : 'wifi_off'} /> {live ? 'Till online' : 'No till online'}
                      </span>
                    </div>
                    <dl className="sums">
                      <div className="contents">
                        <dt>Sales today</dt>
                        <dd>{signed(o.sales)}</dd>
                      </div>
                      <div className="contents">
                        <dt>Bills</dt>
                        <dd>{o.bills}</dd>
                      </div>
                      <div className="contents">
                        <dt>Open tables</dt>
                        <dd>
                          {o.openTables} of {o.tables}
                        </dd>
                      </div>
                      <div className="contents">
                        <dt>Last heartbeat</dt>
                        <dd>{o.lastHeartbeat ? ist(o.lastHeartbeat) : 'Never'}</dd>
                      </div>
                      <div className="contents">
                        <dt>Printer</dt>
                        <dd>
                          <span className={`chip ${printerBad ? 'busy' : 'free'}`}>
                            <Icon name={printerBad ? 'print_disabled' : 'print'} />
                            {o.printer.mode === 'network' ? `Network ${o.printer.address ?? ''}` : 'Virtual'}
                            {printerBad ? ' · last print failed' : ''}
                          </span>
                        </dd>
                      </div>
                    </dl>
                    {o.windowsApp ? (
                      <p className="muted small" style={{ margin: 0 }}>
                        <Icon name="desktop_windows" /> Runs the Windows app
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </section>
    </OwnerOnly>
  );
}

function useOutlets() {
  const [outlets, setOutlets] = useState<OutletRef[]>([]);
  useEffect(() => {
    get<Overview>('/api/owner/overview')
      .then((o) => setOutlets(o.outlets.map(({ id, code, name }) => ({ id, code, name }))))
      .catch(() => setOutlets([]));
  }, []);
  return outlets;
}

function RangeForm({ onShow, outlets, chosen, setChosen }: { onShow: (from: string, to: string) => void; outlets?: OutletRef[]; chosen?: string; setChosen?: (v: string) => void }) {
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const selId = useId();
  return (
    <form className="row-left no-print" aria-label="Date range" onSubmit={(e) => { e.preventDefault(); onShow(from, to); }}>
      <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
      <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      {outlets && setChosen ? (
        <div className="field">
          <label htmlFor={selId}>Outlets</label>
          <select id={selId} value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="all">All outlets</option>
            {outlets.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({o.code})
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <button className="btn primary" type="submit">
        Show
      </button>
    </form>
  );
}

interface ChainReport {
  restaurant: { name: string; gstin: string };
  outlets: OutletRef[];
  from: string;
  to: string;
  totals: { bills: number; total: number; net: number; discount: number; taxable: number; cgst: number; sgst: number; refunds: number };
  topItems: { name: string; quantity: number; amount: number }[];
  paymentMix: { cash: number; card: number; upi: number };
  taxTotals: { rate: number; taxable: number; cgst: number; sgst: number }[];
  taxByOutlet: { outlet: OutletRef; rates: { rate: number; taxable: number; cgst: number; sgst: number }[] }[];
}

/** Sales, tax, top items and payment mix across outlets. */
export function OwnerReports() {
  const outlets = useOutlets();
  const [chosen, setChosen] = useState('all');
  const [r, setR] = useState<ChainReport | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async (f: string, t: string, o: string) => {
    setError('');
    try {
      setR(await get<ChainReport>(`/api/owner/reports?from=${f}&to=${t}&outlets=${encodeURIComponent(o)}`));
    } catch (e) {
      setError(errorText(e, 'Could not load the report.'));
    }
  }, []);
  useEffect(() => void load(today(), today(), 'all'), [load]);
  const mixTotal = r ? Math.max(1, r.paymentMix.cash + r.paymentMix.card + r.paymentMix.upi) : 1;
  return (
    <OwnerOnly>
      <section className="stack">
        <div className="row toolbar">
          <h1 className="page-title">
            Reports across outlets{r ? ` · ${r.from === r.to ? pretty(r.from) : `${pretty(r.from)} to ${pretty(r.to)}`}` : ''}
          </h1>
          <button type="button" className="btn no-print" onClick={() => window.print()}>
            <Icon name="print" /> Print
          </button>
        </div>
        <OwnerTabs />
        <RangeForm outlets={outlets} chosen={chosen} setChosen={setChosen} onShow={(f, t) => void load(f, t, chosen)} />
        {error ? <Banner kind="error">{error}</Banner> : null}
        {!r && !error ? <Loading label="Loading the report…" /> : null}
        {r ? (
          <>
            <p className="muted" style={{ margin: 0 }}>
              {r.restaurant.name} · GSTIN {r.restaurant.gstin} · {r.outlets.map((o) => o.code).join(', ')}
            </p>
            <div className="grid-2">
              <div className="card pad">
                <h2 className="section-title">Sales</h2>
                <div className="big-money">{signed(r.totals.net)}</div>
                <p className="muted">
                  {r.totals.bills} bills{r.totals.bills ? ` · average ${formatPaise(Math.round(r.totals.total / r.totals.bills))}` : ''} · tax{' '}
                  {formatPaise(r.totals.cgst + r.totals.sgst)}
                </p>
              </div>
              <div className="card pad">
                <h2 className="section-title">Payment mix</h2>
                <dl className="sums">
                  {(['cash', 'upi', 'card'] as const).map((m) => (
                    <div key={m} className="contents">
                      <dt>{m === 'upi' ? 'UPI' : m[0].toUpperCase() + m.slice(1)}</dt>
                      <dd>
                        {signed(r.paymentMix[m])} · {Math.round((r.paymentMix[m] * 100) / mixTotal)}%
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>
            <div className="grid-2">
              <div className="card pad">
                <h2 className="section-title">Top items</h2>
                {r.topItems.length ? (
                  <table className="data" aria-label="Top items across outlets">
                    <thead>
                      <tr><th>Item</th><th className="num">Qty</th><th className="num">Sales</th></tr>
                    </thead>
                    <tbody>
                      {r.topItems.map((t) => (
                        <tr key={t.name}><td>{t.name}</td><td className="num">{t.quantity}</td><td className="num">{formatPaise(t.amount)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="muted">No bills in this range.</p>
                )}
              </div>
              <div className="card pad">
                <h2 className="section-title">Tax totals · GSTIN {r.restaurant.gstin}</h2>
                {r.taxTotals.length ? (
                  <table className="data" aria-label="Tax totals across outlets">
                    <thead>
                      <tr><th>GST rate</th><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th></tr>
                    </thead>
                    <tbody>
                      {r.taxTotals.map((t) => (
                        <tr key={t.rate}><td>{t.rate}%</td><td className="num">{formatPaise(t.taxable)}</td><td className="num">{formatPaise(t.cgst)}</td><td className="num">{formatPaise(t.sgst)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="muted">No tax in this range.</p>
                )}
              </div>
            </div>
            <div className="card pad scroll-x" tabIndex={0} role="region" aria-label="Tax by outlet table">
              <h2 className="section-title">Tax by outlet</h2>
              <table className="data" aria-label="Tax by outlet">
                <thead>
                  <tr><th>Outlet</th><th>GST rate</th><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th></tr>
                </thead>
                <tbody>
                  {r.taxByOutlet.flatMap((o) =>
                    o.rates.length
                      ? o.rates.map((t) => (
                          <tr key={`${o.outlet.id}-${t.rate}`}>
                            <td>{o.outlet.name} ({o.outlet.code})</td><td>{t.rate}%</td><td className="num">{formatPaise(t.taxable)}</td>
                            <td className="num">{formatPaise(t.cgst)}</td><td className="num">{formatPaise(t.sgst)}</td>
                          </tr>
                        ))
                      : [
                          <tr key={o.outlet.id}>
                            <td>{o.outlet.name} ({o.outlet.code})</td><td colSpan={4} className="muted">No bills</td>
                          </tr>,
                        ],
                  )}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </section>
    </OwnerOnly>
  );
}

interface CompareRow {
  outlet: OutletRef;
  bills: number;
  total: number;
  discount: number;
  tax: number;
  refunds: number;
  net: number;
  averageBill: number;
  paymentMix: { cash: number; card: number; upi: number };
  topItem: { name: string; quantity: number } | null;
}
interface Compare {
  from: string;
  to: string;
  outlets: CompareRow[];
  totals: { bills: number; total: number; discount: number; tax: number; refunds: number; net: number; averageBill: number };
}

/** Outlets side by side for a date range. */
export function OwnerCompare() {
  const [c, setC] = useState<Compare | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async (f: string, t: string) => {
    setError('');
    try {
      setC(await get<Compare>(`/api/owner/reports/compare?from=${f}&to=${t}`));
    } catch (e) {
      setError(errorText(e, 'Could not load the comparison.'));
    }
  }, []);
  useEffect(() => void load(today(), today()), [load]);
  const best = c?.outlets.length ? Math.max(...c.outlets.map((o) => o.net)) : 0;
  return (
    <OwnerOnly>
      <section className="stack">
        <div className="row toolbar">
          <h1 className="page-title">Compare outlets{c ? ` · ${c.from === c.to ? pretty(c.from) : `${pretty(c.from)} to ${pretty(c.to)}`}` : ''}</h1>
        </div>
        <OwnerTabs />
        <RangeForm onShow={(f, t) => void load(f, t)} />
        {error ? <Banner kind="error">{error}</Banner> : null}
        {!c && !error ? <Loading label="Loading the comparison…" /> : null}
        {c ? (
          <div className="card pad scroll-x" tabIndex={0} role="region" aria-label="Outlet comparison table">
            <table className="data" aria-label="Outlet comparison">
              <thead>
                <tr>
                  <th>Outlet</th><th className="num">Bills</th><th className="num">Net sales</th><th className="num">Average bill</th><th className="num">Discounts</th>
                  <th className="num">Tax</th><th className="num">Refunds</th><th className="num">Cash</th><th className="num">UPI</th><th className="num">Card</th><th>Top item</th>
                </tr>
              </thead>
              <tbody>
                {c.outlets.map((o) => (
                  <tr key={o.outlet.id}>
                    <td>
                      {o.outlet.name} ({o.outlet.code})
                      {o.net === best && best > 0 && c.outlets.length > 1 ? (
                        <span className="chip free" style={{ marginLeft: 'var(--s2)' }}>
                          <Icon name="trending_up" /> Top
                        </span>
                      ) : null}
                    </td>
                    <td className="num">{o.bills}</td><td className="num">{signed(o.net)}</td><td className="num">{formatPaise(o.averageBill)}</td>
                    <td className="num">{formatPaise(o.discount)}</td><td className="num">{formatPaise(o.tax)}</td><td className="num">{formatPaise(o.refunds)}</td>
                    <td className="num">{signed(o.paymentMix.cash)}</td><td className="num">{signed(o.paymentMix.upi)}</td><td className="num">{signed(o.paymentMix.card)}</td>
                    <td>{o.topItem ? `${o.topItem.name} (${o.topItem.quantity})` : '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th>All outlets</th><th className="num">{c.totals.bills}</th><th className="num">{signed(c.totals.net)}</th><th className="num">{formatPaise(c.totals.averageBill)}</th>
                  <th className="num">{formatPaise(c.totals.discount)}</th><th className="num">{formatPaise(c.totals.tax)}</th><th className="num">{formatPaise(c.totals.refunds)}</th>
                  <th colSpan={4} />
                </tr>
              </tfoot>
            </table>
          </div>
        ) : null}
      </section>
    </OwnerOnly>
  );
}

/** Copy one outlet's own menu to another, or share it with all outlets as the chain menu. */
export function OwnerMenus() {
  const outlets = useOutlets();
  const fromId = useId();
  const toId = useId();
  const shareId = useId();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [share, setShare] = useState('');
  const [note, setNote] = useState('');
  const [skipped, setSkipped] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmShare, setConfirmShare] = useState(false);

  useEffect(() => {
    if (outlets.length) {
      setFrom((f) => f || outlets[0].id);
      setTo((t) => t || outlets[1]?.id || outlets[0].id);
      setShare((s) => s || outlets[0].id);
    }
  }, [outlets]);

  async function copy(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNote('');
    try {
      const r = await post<{ message: string; skipped: string[] }>('/api/owner/menu/copy', { fromOutletId: from, toOutletId: to });
      setNote(r.message);
      setSkipped(r.skipped);
    } catch (err) {
      setError(err instanceof ApiError && Object.keys(err.fields).length ? Object.values(err.fields).join(' ') : errorText(err, 'Could not copy the menu.'));
    } finally {
      setBusy(false);
    }
  }
  async function doShare(e: FormEvent) {
    e.preventDefault();
    if (!confirmShare) {
      setConfirmShare(true);
      return;
    }
    setConfirmShare(false);
    setBusy(true);
    setError('');
    setNote('');
    setSkipped([]);
    try {
      setNote((await post<{ message: string }>('/api/owner/menu/share', { outletId: share })).message);
    } catch (err) {
      setError(errorText(err, 'Could not share the menu.'));
    } finally {
      setBusy(false);
    }
  }
  const nameOf = (id: string) => outlets.find((o) => o.id === id)?.name ?? 'this outlet';

  return (
    <OwnerOnly>
      <section className="stack">
        <div className="row toolbar">
          <h1 className="page-title">Menus across outlets</h1>
        </div>
        <OwnerTabs />
        {note ? <Banner kind="ok">{note}</Banner> : null}
        {skipped.length ? (
          <div className="card pad">
            <b>Skipped (already there)</b>
            <ul className="errs">
              {skipped.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {error ? <Banner kind="error">{error}</Banner> : null}
        {outlets.length < 2 ? (
          <EmptyState icon="storefront">This restaurant has one outlet. Ask TableOS support to add another outlet, then copy or share menus here.</EmptyState>
        ) : (
          <div className="grid-2">
            <form className="card pad stack" onSubmit={copy} aria-label="Copy menu">
              <h2 className="section-title">Copy menu</h2>
              <p className="muted small" style={{ margin: 0 }}>
                Copies one outlet's own categories, items, variants, add-ons and outlet prices to another outlet. Items the other outlet already has are skipped.
              </p>
              <div className="field">
                <label htmlFor={fromId}>From outlet</label>
                <select id={fromId} value={from} onChange={(e) => setFrom(e.target.value)}>
                  {outlets.map((o) => (
                    <option key={o.id} value={o.id}>{o.name} ({o.code})</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor={toId}>To outlet</label>
                <select id={toId} value={to} onChange={(e) => setTo(e.target.value)}>
                  {outlets.map((o) => (
                    <option key={o.id} value={o.id}>{o.name} ({o.code})</option>
                  ))}
                </select>
              </div>
              <div>
                <button className="btn primary" type="submit" disabled={busy}>
                  <Icon name="content_copy" /> Copy menu
                </button>
              </div>
            </form>
            <form className="card pad stack" onSubmit={doShare} aria-label="Share menu with all outlets">
              <h2 className="section-title">Share a menu with all outlets</h2>
              <p className="muted small" style={{ margin: 0 }}>
                Makes one outlet's own menu the chain menu that every outlet sells. Each outlet can then set its own price or stop selling an item on its Menu screen.
              </p>
              <div className="field">
                <label htmlFor={shareId}>Outlet whose menu to share</label>
                <select id={shareId} value={share} onChange={(e) => { setShare(e.target.value); setConfirmShare(false); }}>
                  {outlets.map((o) => (
                    <option key={o.id} value={o.id}>{o.name} ({o.code})</option>
                  ))}
                </select>
              </div>
              {confirmShare ? <Banner kind="warn">Every outlet will sell {nameOf(share)}'s menu. Press again to confirm.</Banner> : null}
              <div>
                <button className={`btn ${confirmShare ? 'danger' : ''}`} type="submit" disabled={busy}>
                  <Icon name="hub" /> {confirmShare ? 'Confirm share' : 'Share with all outlets'}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
    </OwnerOnly>
  );
}

interface OwnerExport {
  id: string;
  requestedBy: string;
  createdAt: string;
  expiresAt: string;
  sizeBytes: number;
  available: boolean;
}

const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/** Owner: export every table of the restaurant (CSV and JSON, GST summary). Each export and download is in the activity log. */
export function OwnerData() {
  const [list, setList] = useState<OwnerExport[] | null>(null);
  const [gstNote, setGstNote] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await get<{ exports: OwnerExport[]; gstNote: string }>('/api/data/exports');
      setList(r.exports);
      setGstNote(r.gstNote);
      setError('');
    } catch (e) {
      setList([]);
      setError(errorText(e, 'Exports are made online. Open TableOS in a browser with internet, then try again.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  async function make() {
    setBusy(true);
    setError('');
    try {
      setNote((await post<{ message: string }>('/api/data/exports', {})).message);
      await load();
    } catch (e) {
      setError(errorText(e, 'The export did not finish. Try again in a minute.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <OwnerOnly>
      <section className="stack">
        <div className="row toolbar">
          <h1 className="page-title">Your data</h1>
        </div>
        <OwnerTabs />
        <p className="muted">
          An export is a zip with every table as CSV and JSON, a GST summary by month and rate, and checksums. PINs and device keys are left
          out. Exports are kept 7 days. Each export and download is written to the activity log.
        </p>
        {gstNote ? <p className="muted">{gstNote}</p> : null}
        {note ? <Banner kind="ok">{note}</Banner> : null}
        {error ? <Banner kind="error">{error}</Banner> : null}
        <div className="actions">
          <button className="btn primary" disabled={busy} onClick={make}>
            <Icon name="download" /> Make export
          </button>
        </div>
        {list === null ? <Loading label="Loading exports…" /> : null}
        {list && list.length ? (
          <ul className="card pad stack" aria-label="Exports">
            {list.map((x) => (
              <li key={x.id} className="row">
                <span>
                  {when(x.createdAt)} · {(x.sizeBytes / 1024).toFixed(0)} KB · {x.requestedBy}
                </span>
                {x.available && new Date(x.expiresAt) > new Date() ? (
                  <a className="btn small" href={`/api/data/exports/${x.id}/download`}>
                    <Icon name="download" /> Download
                  </a>
                ) : (
                  <span className="muted">expired</span>
                )}
              </li>
            ))}
          </ul>
        ) : list ? (
          <EmptyState icon="folder_zip">No exports yet.</EmptyState>
        ) : null}
      </section>
    </OwnerOnly>
  );
}
