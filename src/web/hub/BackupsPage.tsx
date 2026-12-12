import { useEffect, useState } from 'react';
import { ApiError, get, post, errorText } from '../api.ts';
import { Banner, Loading, EmptyState } from '../components/ui.tsx';

interface Backup {
  name: string;
  label: string;
  warning: string;
}

/** Windows app only: local backups (on start, every 30 minutes and on close; the newest 14 are kept). */
export function BackupsPage() {
  const [list, setList] = useState<Backup[] | null>(null);
  const [confirm, setConfirm] = useState<Backup | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  useEffect(() => {
    void get<{ backups: Backup[] }>('/api/hub/backups')
      .then((r) => setList(r.backups))
      .catch((e) => setNotice({ kind: 'error', text: errorText(e, 'Could not list backups.') }));
  }, []);
  async function restore(b: Backup) {
    try {
      const r = await post<{ message: string }>('/api/hub/restore-backup', { name: b.name });
      setConfirm(null);
      setNotice({ kind: 'ok', text: r.message });
    } catch (e) {
      setNotice({ kind: 'error', text: errorText(e, 'Could not restore the backup.') });
    }
  }
  return (
    <section className="stack">
      <h1 className="page-title">Restore from backup</h1>
      <p className="muted">Backups are made when the app starts, every 30 minutes and when it closes. The 14 most recent are kept.</p>
      {notice ? <Banner kind={notice.kind}>{notice.text}</Banner> : null}
      {list === null && !notice ? <Loading label="Loading backups…" /> : null}
      {list && !list.length ? <EmptyState icon="backup">No backups yet. The first one is made a few seconds after the app starts.</EmptyState> : null}
      {list?.length ? (
      <div className="card pad">
        <table className="data" aria-label="Backups">
          <thead>
            <tr><th>Date and time</th><th><span className="sr-only">Action</span></th></tr>
          </thead>
          <tbody>
            {list.map((b) => (
              <tr key={b.name}>
                <td>{b.label}</td>
                <td className="num">
                  <button type="button" className="btn" onClick={() => setConfirm(b)}>Restore</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      ) : null}
      {confirm ? (
        <div className="modal-backdrop">
          <div className="modal stack" role="alertdialog" aria-modal="true" aria-label="Restore from backup">
            <p>{confirm.warning}</p>
            <div className="row-left">
              <button type="button" className="btn danger" onClick={() => void restore(confirm)}>Restore</button>
              <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
