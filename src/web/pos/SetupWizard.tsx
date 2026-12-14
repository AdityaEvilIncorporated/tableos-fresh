import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { ApiError, api, errorText, get, post } from '../api.ts';
import { GateList, type GateRow } from '../admin/Onboarding.tsx';
import { ReceiptPreview } from '../components/receipt-preview.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';
import type { PrintJob } from './PrintsPage.tsx';
import { placeOf } from '../../shared/place.ts';
import { usePos } from './session.tsx';

type Step = 'details' | 'tax' | 'menu' | 'tables' | 'staff' | 'printer' | 'test' | 'live';
export interface Wizard {
  applies: boolean;
  stage: string;
  live: boolean;
  steps: Record<Step, boolean>;
  current: Step;
  details: { name: string; address: string; gstin: string | null; gstRegistered: boolean; taxRegime?: 'regular' | 'composition' | 'unregistered'; fssai: string | null };
  counts: { items: number; tables: number; staff: number };
  flagged: { id: string; name: string; category: string; problem: string }[];
  printer: { tested: boolean; virtualChosen: boolean; mode: string };
  testBill: { id: string; invoice: string; total: number; table: string } | null;
  gate: GateRow[];
  ready: boolean;
}

const STEPS: { key: Step; title: string; help: string }[] = [
  { key: 'details', title: 'Restaurant details', help: 'This is the name and address printed on every bill.' },
  { key: 'tax', title: 'Tax', help: 'How GST is worked out on your bills.' },
  { key: 'menu', title: 'Menu', help: 'Check prices and GST rates. Items that need a look are listed first.' },
  { key: 'tables', title: 'Tables', help: 'Each table has its own QR code for guests to order.' },
  { key: 'staff', title: 'Staff', help: 'Each person bills with their own 4-digit PIN, so every bill shows who made it.' },
  { key: 'printer', title: 'Printer', help: 'Print a test page, or show bills on the screen until the printer is ready.' },
  { key: 'test', title: 'Test bill', help: 'A practice bill that is not a tax invoice. It is removed when you go live.' },
  { key: 'live', title: 'Go live', help: 'Your next bill is a real tax invoice, numbered from 1.' },
];

/** Without tables (Basic level) orders are taken by number, so the tables step is left out. */
const stepsFor = (tablesOn: boolean) => STEPS.filter((s) => s.key !== 'tables' || tablesOn);

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Owner: set up the restaurant step by step (docs/onboarding-plan.md 8). Progress is saved on the server after each step. */
export function SetupWizardPage() {
  const tablesOn = usePos().feature('tables_move_and_merge').on;
  const [w, setW] = useState<Wizard | null>(null);
  const [step, setStep] = useState<Step>('details');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [testJob, setTestJob] = useState<PrintJob | null>(null);

  useEffect(() => {
    get<{ wizard: Wizard }>('/api/setup/wizard')
      .then((x) => {
        setW(x.wizard);
        setStep(x.wizard.current);
      })
      .catch((e) => setNotice({ kind: 'error', text: errorText(e, 'Could not load setup.') }));
  }, []);

  async function run(fn: () => Promise<{ wizard: Wizard; message?: string }>, next?: Step) {
    setBusy(true);
    setNotice(null);
    setErrors({});
    try {
      const r = await fn();
      setW(r.wizard);
      if (r.message) setNotice({ kind: 'ok', text: r.message });
      if (next) setStep(next);
      return r;
    } catch (e) {
      if (e instanceof ApiError && e.fields) setErrors(e.fields);
      setNotice({ kind: 'error', text: errorText(e, 'Could not save. Try again.') });
      return null;
    } finally {
      setBusy(false);
    }
  }

  if (!w) return notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : <Loading />;
  if (!w.applies) {
    return (
      <section className="stack">
        <h1 className="page-title">Setup</h1>
        <p>This restaurant is already set up. Change details on the menu, tables, staff and printer pages.</p>
      </section>
    );
  }
  const steps = stepsFor(tablesOn);
  const index = steps.findIndex((s) => s.key === step);
  const meta = steps[index];
  const nextOf = (s: Step) => steps[steps.findIndex((x) => x.key === s) + 1]?.key ?? 'live';
  const confirm = (s: Step) => run(() => post(`/api/setup/steps/${s}/done`), nextOf(s));

  return (
    <section className="stack setup">
      <h1 className="page-title">Set up {w.details.name}</h1>
      {w.live ? <Banner kind="ok">You are live. Bills are real tax invoices now.</Banner> : null}
      <nav aria-label="Setup steps">
        <ol className="setup-steps">
          {steps.map((s, i) => (
            <li key={s.key}>
              <button
                type="button"
                className={`step-btn${s.key === step ? ' current' : ''}${w.steps[s.key] ? ' done' : ''}`}
                aria-current={s.key === step ? 'step' : undefined}
                onClick={() => setStep(s.key)}
              >
                <Icon name={w.steps[s.key] ? 'check_circle' : 'radio_button_unchecked'} />
                <span>
                  {i + 1}. {s.title}
                  <span className="sr-only">{w.steps[s.key] ? ', done' : ''}</span>
                </span>
              </button>
            </li>
          ))}
        </ol>
      </nav>

      <div className="card pad stack" role="region" aria-label={`Step ${index + 1} of ${steps.length}: ${meta.title}`}>
        <p className="muted small">Step {index + 1} of {steps.length}</p>
        <h2 className="section-title">{meta.title}</h2>
        <p className="muted">{meta.help}</p>
        {notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : null}

        {step === 'details' ? <DetailsStep w={w} errors={errors} busy={busy} onSave={(b) => run(() => api('PUT', '/api/setup/details', b), 'tax')} /> : null}

        {step === 'tax' ? (
          <>
            <ul className="plain-list">
              <li>Menu prices are before GST. Each bill adds GST at the item's rate (0, 5, 12 or 18%), split into CGST and SGST.</li>
              <li>
                {!w.details.gstRegistered
                  ? 'You are not registered for GST: bills say BILL OF SUPPLY, show no GSTIN and charge no GST.'
                  : w.details.taxRegime === 'composition'
                    ? `Composition scheme: bills show your GSTIN ${w.details.gstin ?? ''}, say BILL OF SUPPLY and charge no GST.`
                    : `Bills show your GSTIN ${w.details.gstin ?? ''} and say TAX INVOICE.`}
              </li>
              <li>Service charge and packaging charge are not added to bills yet.</li>
            </ul>
            <div className="row-left">
              <button className="btn primary" disabled={busy || w.live} onClick={() => void confirm('tax')}>This is right</button>
            </div>
          </>
        ) : null}

        {step === 'menu' ? (
          <>
            <p>{w.counts.items} menu item{w.counts.items === 1 ? '' : 's'}.</p>
            {w.flagged.length ? (
              <section aria-label="Items to check" className="stack">
                <h3 className="section-title">Check these first</h3>
                <ul className="plain-list">
                  {w.flagged.map((f) => (
                    <li key={f.id}>
                      <strong>{f.name}</strong> <span className="muted">({f.category})</span>: {f.problem}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <div className="row-left">
              <Link className="btn" to="/menu"><Icon name="restaurant_menu" /> Open the menu</Link>
              <button className="btn primary" disabled={busy || w.live} onClick={() => void confirm('menu')}>Menu checked</button>
            </div>
          </>
        ) : null}

        {step === 'tables' ? (
          <>
            <p>{w.counts.tables} table{w.counts.tables === 1 ? '' : 's'}.</p>
            <div className="row-left">
              <Link className="btn" to="/tables"><Icon name="table_restaurant" /> Open tables</Link>
              {w.counts.tables ? <a className="btn" href="/api/tables/qr-sheet.pdf" download><Icon name="qr_code_2" /> Download QR sheet (PDF)</a> : null}
              <button className="btn primary" disabled={busy || w.live} onClick={() => void confirm('tables')}>Tables checked</button>
            </div>
          </>
        ) : null}

        {step === 'staff' ? (
          <>
            <p>{w.counts.staff ? `${w.counts.staff} staff member${w.counts.staff === 1 ? '' : 's'} besides you.` : 'Only you so far. You can add staff later too.'}</p>
            <div className="row-left">
              <Link className="btn" to="/staff"><Icon name="group" /> Open staff</Link>
              <button className="btn primary" disabled={busy || w.live} onClick={() => void confirm('staff')}>Staff checked</button>
            </div>
          </>
        ) : null}

        {step === 'printer' ? (
          <>
            <p>
              {w.printer.tested
                ? 'Test print done.'
                : w.printer.virtualChosen
                  ? 'Bills show on the screen until a printer is connected.'
                  : 'No test print yet.'}
            </p>
            <div className="row-left">
              <Link className="btn" to="/settings/printer"><Icon name="print" /> Printer settings and test print</Link>
              <Link className="btn" to="/setup/ready"><Icon name="fact_check" /> Check printer, phone and network</Link>
              <button className="btn primary" disabled={busy || w.live || w.printer.virtualChosen} onClick={() => void run(() => post('/api/setup/printer/virtual'), 'test')}>
                Use virtual printer for now
              </button>
            </div>
          </>
        ) : null}

        {step === 'test' ? (
          <>
            {w.testBill ? (
              <p>
                Test bill <strong>{w.testBill.invoice}</strong> for {placeOf(w.testBill.table).replace(/^T/, 't').replace(/^O/, 'o')}, {rupees(w.testBill.total)}.{' '}
                <Link to={`/bills/${w.testBill.id}`}>Open the test bill</Link>
              </p>
            ) : (
              <p>This makes a practice order with one or two menu items{tablesOn ? ' on a free table' : ''}, and bills it.</p>
            )}
            <div className="row-left">
              <button
                className="btn primary"
                disabled={busy || w.live}
                onClick={() =>
                  void run(async () => {
                    const r = await post<{ wizard: Wizard; message: string; bill: { id: string } }>('/api/setup/test-bill');
                    const jobs = await get<{ jobs: PrintJob[] }>('/api/print-jobs').catch(() => ({ jobs: [] as PrintJob[] }));
                    setTestJob(jobs.jobs.find((j) => (j as PrintJob & { refId?: string }).refId === r.bill.id) ?? null);
                    return r;
                  })
                }
              >
                <Icon name="receipt_long" /> {w.testBill ? 'Make another test bill' : 'Make a test bill'}
              </button>
            </div>
            {testJob ? <ReceiptPreview lines={testJob.preview.lines} title="Test bill" /> : null}
          </>
        ) : null}

        {step === 'live' ? (
          <>
            <GateList rows={w.gate} title="Before you go live" />
            {w.live ? null : (
              <div className="row-left">
                <button className="btn primary" disabled={busy || !w.ready} onClick={() => void run(() => post('/api/setup/go-live'))}>
                  <Icon name="rocket_launch" /> Go live
                </button>
                {!w.ready ? <span className="muted">Finish the rows marked Needed first.</span> : null}
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}

function DetailsStep({ w, errors, busy, onSave }: { w: Wizard; errors: Record<string, string>; busy: boolean; onSave: (b: Record<string, unknown>) => void }) {
  const [name, setName] = useState(w.details.name);
  const [address, setAddress] = useState(w.details.address);
  const [notRegistered, setNotRegistered] = useState(!w.details.gstRegistered);
  const [composition, setComposition] = useState(w.details.taxRegime === 'composition');
  const [gstin, setGstin] = useState(w.details.gstin ?? '');
  const [fssai, setFssai] = useState(w.details.fssai ?? '');
  return (
    <form
      className="stack"
      aria-label="Restaurant details"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const taxRegime = notRegistered ? 'unregistered' : composition ? 'composition' : 'regular';
        onSave({ name, address, gstRegistered: !notRegistered, taxRegime, gstin, fssai });
      }}
    >
      <Field label="Restaurant name" value={name} onChange={(e) => setName(e.target.value)} error={errors.name} maxLength={80} autoComplete="organization" />
      <Field label="Address on bills" value={address} onChange={(e) => setAddress(e.target.value)} error={errors.address} maxLength={200} autoComplete="street-address" />
      <label className="choice">
        <input type="checkbox" checked={notRegistered} onChange={(e) => setNotRegistered(e.target.checked)} /> Not registered for GST
      </label>
      {notRegistered ? null : (
        <>
          <Field label="GSTIN" value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} error={errors.gstin} maxLength={15} placeholder="29ABCDE1234F1Z5" />
          <label className="choice">
            <input type="checkbox" checked={composition} onChange={(e) => setComposition(e.target.checked)} /> Composition scheme (bills of supply, no GST charged to guests)
          </label>
        </>
      )}
      <Field label="FSSAI licence number" value={fssai} onChange={(e) => setFssai(e.target.value)} error={errors.fssai} inputMode="numeric" maxLength={14} />
      <div className="row-left">
        <button className="btn primary" type="submit" disabled={busy || w.live}>Save and continue</button>
      </div>
    </form>
  );
}

/** Owner: printer, phone, QR and browser checks before the first day (docs/onboarding-plan.md 11). */
export function ReadinessPage() {
  const { me } = usePos();
  const hub = me?.app === 'hub';
  const [info, setInfo] = useState<{ serverAddress: string; installerUrl: string | null } | null>(null);
  const [print, setPrint] = useState<{ kind: 'ok' | 'error'; text: string; tips?: string[] } | null>(null);
  useEffect(() => {
    if (!hub) void get<{ serverAddress: string; installerUrl: string | null }>('/api/setup/readiness').then(setInfo).catch(() => {});
  }, [hub]);

  async function testPrint() {
    setPrint(null);
    try {
      const r = await post<{ job: PrintJob }>('/api/settings/printer/test');
      if (r.job.status === 'printed') setPrint({ kind: 'ok', text: 'Test print sent. Check the printer.' });
      else setPrint({ kind: 'error', text: r.job.error ?? 'Test print failed.', tips: printerTips(r.job.error ?? '') });
    } catch (e) {
      setPrint({ kind: 'error', text: errorText(e, 'Could not print.') });
    }
  }

  const wide = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const modern = typeof fetch === 'function' && typeof Intl !== 'undefined' && typeof IntersectionObserver === 'function';
  return (
    <section className="stack">
      <h1 className="page-title">Check printer, phone and network</h1>
      <div className="grid-2">
        <section className="card pad stack" aria-label="Printer check">
          <h2 className="section-title">Printer</h2>
          <p className="muted">Prints a short test page on the printer set in Printer settings.</p>
          <div className="row-left">
            <button className="btn primary" type="button" onClick={() => void testPrint()}><Icon name="print" /> Test print</button>
            <Link className="btn" to="/settings/printer">Printer settings</Link>
          </div>
          {print ? <Banner kind={print.kind}>{print.text}</Banner> : null}
          {print?.tips?.length ? (
            <ul className="plain-list" aria-label="Printer tips">
              {print.tips.map((t) => <li key={t}>{t}</li>)}
            </ul>
          ) : null}
        </section>

        <section className="card pad stack" aria-label="Phone check">
          <h2 className="section-title">Phone to billing PC</h2>
          {hub ? (
            <Banner kind="ok">Connected to billing PC.</Banner>
          ) : (
            <ul className="plain-list">
              <li>With the Windows app: open this page on a staff phone using the billing PC's address (shown in the Windows app). It shows "Connected to billing PC".</li>
              <li>If it does not open: the phone and the PC must be on the same Wi-Fi, and the PC must be on.</li>
            </ul>
          )}
        </section>

        {hub ? null : (
          <section className="card pad stack" aria-label="QR check">
            <h2 className="section-title">QR scan</h2>
            <img className="qr-test" src="/api/setup/qr-test.svg" alt="Test QR code. Scan it with a phone camera." width={160} height={160} />
            <p className="muted">Scan it with a phone camera. It opens a page that says "QR works". If not, check the phone has internet.</p>
          </section>
        )}

        <section className="card pad stack" aria-label="Browser check">
          <h2 className="section-title">This browser</h2>
          <ul className="plain-list">
            <li>{modern ? 'Browser is supported.' : 'This browser is old. Use the latest Chrome or Edge.'}</li>
            <li>{wide >= 360 ? `Screen is ${wide} px wide: fine.` : `Screen is ${wide} px wide: use a larger phone or a tablet.`}</li>
          </ul>
          {info ? (
            <p>
              Windows app:{' '}
              {info.installerUrl ? <a href={info.installerUrl}>download the installer</a> : 'ask TableOS support for the installer'}. When it asks for the server address, type{' '}
              <strong>{info.serverAddress}</strong>.
            </p>
          ) : null}
        </section>
      </div>
      <p>
        <Link to="/setup">Back to setup</Link>
      </p>
    </section>
  );
}

/** Plain next steps for a failed test print. */
export function printerTips(error: string): string[] {
  const ip = error.match(/\d{1,3}(\.\d{1,3}){3}/)?.[0];
  const tips = [
    ip ? `Printer not found at ${ip}: check it is on and on the same Wi-Fi as the billing PC.` : 'Check the printer is on and has paper.',
    'Print the printer\'s self-test page (hold the feed button while switching it on) to see its address, then enter it in Printer settings.',
  ];
  if (/only from the TableOS Windows app|network printing/i.test(error)) tips.unshift('Network printers print only from the TableOS Windows app on the billing PC.');
  return tips;
}

/** Public: the page a scanned test QR opens. */
export function QrOkPage() {
  return (
    <section className="card pad stack" aria-label="QR test">
      <h1 className="page-title"><Icon name="check_circle" /> QR works</h1>
      <p>The phone read the code and reached TableOS. You can close this page.</p>
    </section>
  );
}

/** A short line at the top of the POS while the owner has setup left to do. */
export function SetupBanner() {
  const enabled = true;
  const tablesOn = usePos().feature('tables_move_and_merge').on;
  const { pathname } = useLocation();
  const [w, setW] = useState<Pick<Wizard, 'applies' | 'live' | 'current'> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    fetch('/api/setup/wizard', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((x) => !stop && setW(x?.wizard ?? null))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [enabled, pathname]);
  if (!w || !w.applies || w.live || pathname.startsWith('/setup')) return null;
  const steps = stepsFor(tablesOn);
  const n = steps.findIndex((s) => s.key === w.current) + 1;
  return (
    <div className="ban wn" role="note" aria-label="Setup">
      <Icon name="checklist" /> Setup is not finished (step {n} of {steps.length}). <Link to="/setup">Continue setup</Link>
    </div>
  );
}
