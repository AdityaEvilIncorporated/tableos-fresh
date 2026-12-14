import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { errorText, get, post } from '../api.ts';
import { Banner, Loading } from '../components/ui.tsx';
import type { UpdateStatusView } from '../../shared/updates.ts';

/** Release notes as plain text with "#" headings and "-" bullets. */
function Notes({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={`l${blocks.length}`}>{list.map((x, i) => <li key={i}>{x}</li>)}</ul>);
    list = [];
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (/^[-*] /.test(t)) list.push(t.slice(2));
    else {
      flush();
      if (/^#{1,6} /.test(t)) blocks.push(<h3 key={`h${blocks.length}`}>{t.replace(/^#+ /, '')}</h3>);
      else if (t) blocks.push(<p key={`p${blocks.length}`}>{t}</p>);
    }
  }
  flush();
  return <div className="stack release-notes">{blocks.length ? blocks : <p className="muted">No notes for this version.</p>}</div>;
}

function useUpdateStatus() {
  const [s, setS] = useState<UpdateStatusView | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setS(await get<UpdateStatusView>('/api/hub/update'));
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not read the update status.'));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);
  return { s, error, load };
}

/** Windows app only: the version, what the updater is doing, why it waits, and past release notes. */
export function UpdatesPage() {
  const { s, error, load } = useUpdateStatus();
  const [note, setNote] = useState('');
  async function check() {
    try {
      setNote((await post<{ message: string }>('/api/hub/update/check', {})).message);
      await load();
    } catch (e) {
      setNote(errorText(e, 'Could not check for updates.'));
    }
  }
  return (
    <section className="stack">
      <h1 className="page-title">Updates</h1>
      <p className="muted">
        TableOS updates itself. It never updates during an open shift, while prints are waiting, or while tables have open orders, and it goes back
        to the previous version by itself if a new one does not start.
      </p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {!s ? <Loading /> : (
        <>
          {s.rolledBack ? (
            <Banner kind="warn">
              Version {s.rolledBack.from} did not start on this PC, so TableOS went back to {s.rolledBack.to}. Nothing was lost. {s.rolledBack.reason}
            </Banner>
          ) : null}
          <div className="card pad stack" aria-label="Update status">
            <div className="row">
              <span><strong>This PC runs TableOS {s.current}</strong></span>
              {s.stage !== 'disabled' ? <button type="button" className="btn small" onClick={() => void check()} disabled={s.stage === 'checking' || s.stage === 'downloading' || s.stage === 'installing'}>Check now</button> : null}
            </div>
            <p role="status" style={{ margin: 0 }}>
              {s.message}
              {s.progress !== null ? ` ${s.progress}%` : ''}
            </p>
            {s.blockers.length ? (
              <ul aria-label="Waiting for">{s.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            ) : null}
            {s.lastCheckAt ? <p className="muted hint" style={{ margin: 0 }}>Last checked {new Date(s.lastCheckAt).toLocaleString('en-IN')}</p> : null}
          </div>
          {s.notes.length ? (
            <section className="card pad stack" aria-label="Release notes">
              <h2>What changed</h2>
              {s.notes.map((n) => (
                <details key={n.version} open={n.version === s.current}>
                  <summary>Version {n.version}</summary>
                  <Notes text={n.text} />
                </details>
              ))}
            </section>
          ) : null}
        </>
      )}
    </section>
  );
}

/** Shown once after an update: what is new in this version. */
export function WhatsNewPage() {
  const { s, error } = useUpdateStatus();
  const navigate = useNavigate();
  async function done() {
    await post('/api/hub/update/notes-seen', {}).catch(() => {});
    navigate('/tables');
  }
  const version = s?.showNotesFor ?? s?.current ?? '';
  const notes = s?.notes.find((n) => n.version === version);
  return (
    <section className="stack" style={{ maxWidth: 720, margin: '0 auto' }}>
      <h1 className="page-title">What&apos;s new in TableOS {version}</h1>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {!s ? <Loading /> : (
        <div className="card pad stack" aria-label="Release notes">
          <p className="muted" style={{ margin: 0 }}>TableOS updated itself on this PC. Your bills, menu and settings are as you left them.</p>
          <Notes text={notes?.text ?? ''} />
          <div className="actions">
            <button type="button" className="btn primary" onClick={() => void done()}>Continue to tables</button>
            <Link className="btn" to="/settings/updates">All updates</Link>
          </div>
        </div>
      )}
    </section>
  );
}
