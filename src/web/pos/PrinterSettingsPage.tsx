import { useEffect, useState } from 'react';
import { ApiError, api, get, post, errorText } from '../api.ts';
import { Banner, Field, Loading } from '../components/ui.tsx';
import { ReceiptPreview } from '../components/receipt-preview.ts';
import type { PrintJob } from './PrintsPage.tsx';

interface Settings {
  outlet: string;
  mode: 'virtual' | 'network';
  ip: string | null;
  port: number;
  testedAt: string | null;
}
const CLOUD_NOTE = "Network printing works only from the TableOS Windows app on the outlet's network.";

/** Owner screen: printer type, address and Test print. */
export function PrinterSettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [mode, setMode] = useState<'virtual' | 'network'>('virtual');
  const [ip, setIp] = useState('');
  const [port, setPort] = useState('9100');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [job, setJob] = useState<PrintJob | null>(null);

  useEffect(() => {
    void get<Settings>('/api/settings/printer').then((x) => {
      setS(x);
      setMode(x.mode);
      setIp(x.ip ?? '');
      setPort(String(x.port));
    }).catch((e) => setNotice({ kind: 'error', text: errorText(e, 'Could not load the printer settings.') }));
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErrors({});
    setNotice(null);
    try {
      const x = await api<Settings>('PUT', '/api/settings/printer', mode === 'network' ? { mode, ip, port: Number(port) } : { mode });
      setS(x);
      setNotice({ kind: 'ok', text: 'Printer settings saved' });
    } catch (err) {
      if (err instanceof ApiError && err.fields) setErrors(err.fields);
      setNotice({ kind: 'error', text: errorText(err, 'Could not save. Try again.') });
    }
  }
  async function test() {
    setNotice(null);
    try {
      const r = await post<{ job: PrintJob }>('/api/settings/printer/test');
      setJob(r.job);
      setNotice(r.job.status === 'printed' ? { kind: 'ok', text: 'Test print sent' } : { kind: 'error', text: r.job.error ?? 'Test print failed.' });
      if (r.job.status === 'printed') setS((x) => (x ? { ...x, testedAt: r.job.createdAt } : x));
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, 'Could not print. Try again.') });
    }
  }

  if (!s) return notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : <Loading />;
  return (
    <section className="stack">
      <h1 className="page-title">Settings · Printer</h1>
      <div className="grid-2">
        <form className="card pad stack" onSubmit={(e) => void save(e)} aria-label="Printer settings" noValidate>
          <fieldset className="prices">
            <legend>Printer type</legend>
            <label className="choice">
              <input type="radio" name="mode" checked={mode === 'virtual'} onChange={() => setMode('virtual')} /> Virtual
              <span className="muted small"> (saves each print for preview; no printer needed)</span>
            </label>
            <label className="choice">
              <input type="radio" name="mode" checked={mode === 'network'} onChange={() => setMode('network')} /> Network
              <span className="muted small"> (80 mm ESC/POS printer on the outlet Wi-Fi)</span>
            </label>
          </fieldset>
          {mode === 'network' ? (
            <>
              <Banner kind="warn">{CLOUD_NOTE}</Banner>
              <Field label="IP address" value={ip} onChange={(e) => setIp(e.target.value)} error={errors.ip} inputMode="decimal" placeholder="192.168.1.50" />
              <Field label="Port" value={port} onChange={(e) => setPort(e.target.value)} error={errors.port} inputMode="numeric" />
            </>
          ) : null}
          {notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : null}
          <div className="row-left">
            <button className="btn primary" type="submit">Save</button>
            <button className="btn" type="button" onClick={() => void test()}>Test print</button>
          </div>
          <p className="muted small">
            {s.testedAt ? `Last successful test print: ${new Date(s.testedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : 'No test print yet.'}
          </p>
        </form>
        <div className="card pad stack">
          <h2 className="section-title">Print preview</h2>
          {job ? <ReceiptPreview lines={job.preview.lines} title="Test print" /> : <p className="muted">Press Test print to see the ticket here.</p>}
        </div>
      </div>
    </section>
  );
}
