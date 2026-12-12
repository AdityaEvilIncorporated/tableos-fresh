import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, post, errorText } from '../api.ts';
import { Banner, Icon, Loading, EmptyState } from '../components/ui.tsx';
import { ReceiptPreview } from '../components/receipt-preview.ts';

export interface PrintJob {
  id: string;
  type: 'kot' | 'cancel' | 'bill' | 'test';
  reprint: boolean;
  status: 'queued' | 'printed' | 'failed';
  error: string | null;
  createdAt: string;
  title: string;
  preview: { lines: string[] };
}

const message = errorText;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const STATUS: Record<PrintJob['status'], [string, string]> = { printed: ['free', 'Printed'], failed: ['busy', 'Failed'], queued: ['billed', 'Waiting'] };

/** Every KOT, bill and test print of the outlet, newest first, with preview, Retry and Reprint. */
export function PrintsPage() {
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [filter, setFilter] = useState<'all' | 'failed'>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = (await get<{ jobs: PrintJob[] }>('/api/print-jobs')).jobs;
      setJobs(list);
      setOpenId((id) => id ?? list[0]?.id ?? null);
      setLoaded(true);
    } catch (e) {
      setNotice({ kind: 'error', text: message(e, 'Could not load print jobs.') });
    }
  }, []);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(t);
  }, [load]);

  async function act(job: PrintJob, action: 'retry' | 'reprint') {
    setNotice(null);
    try {
      const r = await post<{ job: PrintJob; message: string }>(`/api/print-jobs/${job.id}/${action}`);
      setNotice(r.job.status === 'failed' ? { kind: 'error', text: r.job.error ?? 'Printing failed.' } : { kind: 'ok', text: action === 'retry' ? 'Printed' : 'Reprint sent' });
      if (action === 'reprint') setOpenId(r.job.id);
      await load();
    } catch (e) {
      setNotice({ kind: 'error', text: message(e, 'Could not print. Try again.') });
    }
  }

  const shown = filter === 'failed' ? jobs.filter((j) => j.status === 'failed') : jobs;
  const failed = jobs.filter((j) => j.status === 'failed').length;
  return (
    <section className="stack">
      <div className="row">
        <h1 className="page-title">Prints</h1>
        <div className="chips" role="group" aria-label="Show">
          <button type="button" className="btn" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All</button>
          <button type="button" className="btn" aria-pressed={filter === 'failed'} onClick={() => setFilter('failed')}>
            Failed ({failed})
          </button>
        </div>
      </div>
      {notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : null}
      {!loaded && notice?.kind !== 'error' ? <Loading label="Loading print jobs…" /> : null}
      {loaded && !shown.length ? <EmptyState icon="print">{filter === 'failed' ? 'No failed prints.' : 'Nothing printed yet. KOTs and bills appear here.'}</EmptyState> : null}
      <div className="prints">
        {shown.map((j) => (
          <article key={j.id} className="card pad stack" aria-label={`Print ${j.title}`}>
            <div className="row">
              <div>
                <b>{j.title}</b>
                {j.reprint ? <span className="muted"> · Reprint</span> : null}
                <div className="muted small">{time(j.createdAt)}</div>
              </div>
              <span className={`chip ${STATUS[j.status][0]}`}>{STATUS[j.status][1]}</span>
            </div>
            {j.error ? (
              <p className="field-error" role="alert">
                <Icon name="error" /> {j.error}
              </p>
            ) : null}
            <div className="row-left">
              {j.status === 'failed' ? (
                <button type="button" className="btn primary" onClick={() => void act(j, 'retry')}>Retry</button>
              ) : null}
              <button type="button" className="btn" onClick={() => void act(j, 'reprint')}>Reprint</button>
              <button type="button" className="btn" aria-expanded={openId === j.id} onClick={() => setOpenId(openId === j.id ? null : j.id)}>
                {openId === j.id ? 'Hide preview' : 'Preview'}
              </button>
            </div>
            {openId === j.id ? <ReceiptPreview lines={j.preview.lines} title={j.title} /> : null}
          </article>
        ))}
      </div>
    </section>
  );
}
