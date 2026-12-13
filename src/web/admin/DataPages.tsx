import { useCallback, useEffect, useState } from 'react';
import { get, post, errorText } from '../api.ts';
import { Banner, EmptyState, Field, Icon, Loading } from '../components/ui.tsx';
import { AdminNav, ago, istTime, isSuper, useAdmin } from './Restaurants.tsx';

// ---------- shared ----------

export type Level = 'green' | 'amber' | 'red';
const LEVEL: Record<Level, [string, string, string]> = {
  green: ['All good', 'check_circle', 'free'],
  amber: ['Needs a look', 'warning', 'billed'],
  red: ['Action needed', 'error', 'busy'],
};

export function LevelChip({ level, label }: { level: Level; label?: string }) {
  const [text, icon, tint] = LEVEL[level];
  return (
    <span className={`chip ${tint}`}>
      <Icon name={icon} />
      {label ?? text}
    </span>
  );
}

export function bytes(n: number | null | undefined) {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

// ---------- backups ----------

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
interface Run {
  id: string;
  kind: string;
  status: 'running' | 'ok' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  sizeBytes: number | null;
  location: string;
  checks: Check[];
  error: string | null;
  details: Record<string, unknown>;
}
interface Backups {
  level: Level;
  alerts: { level: 'amber' | 'red'; key: string; message: string }[];
  lastAutomated: Run | null;
  lastExport: Run | null;
  lastGoodExport: Run | null;
  lastVerify: Run | null;
  lastDrill: Run | null;
  lastRestore: Run | null;
  runs: Run[];
}

const KIND: Record<string, string> = {
  automated: 'Automated backup',
  export: 'Off-site export',
  verify: 'Backup check',
  drill: 'Restore drill',
  restore: 'Restore',
  retention: 'Clean-up',
  dr_test: 'Disaster test',
  integrity: 'Data check',
};

function runLevel(r: Run | null): Level {
  if (!r) return 'amber';
  return r.status === 'failed' ? 'red' : r.status === 'running' ? 'amber' : 'green';
}

function RunCard({ title, run, empty, children }: { title: string; run: Run | null; empty: string; children?: React.ReactNode }) {
  return (
    <section className="card pad data-card" aria-label={title}>
      <div className="row">
        <h2 className="section-title">{title}</h2>
        <LevelChip level={runLevel(run)} label={run ? (run.status === 'ok' ? 'OK' : run.status === 'failed' ? 'Failed' : 'Running') : 'None yet'} />
      </div>
      {run ? (
        <>
          <p className="muted">
            {istTime(run.finishedAt ?? run.startedAt)} ({ago(run.finishedAt ?? run.startedAt)})
          </p>
          {children}
          {run.error ? <p className="text-danger">{run.error}</p> : null}
        </>
      ) : (
        <p className="muted">{empty}</p>
      )}
    </section>
  );
}

export function BackupsPage() {
  const me = useAdmin();
  const [data, setData] = useState<Backups | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await get<Backups>('/api/admin/backups'));
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not load the backups.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack">
      <AdminNav />
      <div className="row">
        <h1 className="page-title">Backups</h1>
        {data ? <LevelChip level={data.level} /> : null}
      </div>
      <p className="muted">
        Cloud SQL keeps 30 daily backups and 7 days of point-in-time recovery. Every night a copy is exported to a bucket in a second region,
        restored into a scratch database and checked. See docs/DB_RUNBOOK.md.
      </p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {data === null ? (
        error ? null : <Loading label="Loading backups…" />
      ) : (
        <>
          {data.alerts.length ? (
            <section className="stack" aria-label="Backup alerts">
              {data.alerts.map((a) => (
                <Banner key={a.key} kind={a.level === 'red' ? 'error' : 'warn'}>
                  {a.message}
                </Banner>
              ))}
            </section>
          ) : (
            <Banner kind="ok">Backups are current and the last check passed.</Banner>
          )}
          <div className="data-cards">
            <RunCard title="Automated backup" run={data.lastAutomated} empty="Not seen yet. The nightly job records it.">
              <p>
                Point-in-time recovery:{' '}
                <strong>{data.lastAutomated?.details?.pitrEnabled === false ? 'off' : data.lastAutomated?.details?.pitrEnabled ? 'on' : 'not reported'}</strong>
              </p>
            </RunCard>
            <RunCard title="Off-site export" run={data.lastExport} empty="No export yet.">
              <p>
                Size <strong>{bytes(data.lastExport?.sizeBytes)}</strong>
              </p>
              <p className="muted data-loc">{data.lastExport?.location}</p>
            </RunCard>
            <RunCard title="Backup check" run={data.lastVerify} empty="No check yet.">
              <ul className="data-checks">
                {(data.lastVerify?.checks ?? []).map((c) => (
                  <li key={c.name}>
                    <Icon name={c.ok ? 'check_circle' : 'cancel'} /> <strong>{c.name}</strong>: {c.detail}
                  </li>
                ))}
              </ul>
            </RunCard>
            <RunCard title="Restore drill" run={data.lastDrill} empty="No drill yet. Run npm run db:restore-drill monthly.">
              {typeof data.lastDrill?.details?.rtoSeconds === 'number' ? (
                <p>
                  Time to a working copy <strong>{Math.round((data.lastDrill.details.rtoSeconds as number) / 60)} min</strong>
                </p>
              ) : null}
            </RunCard>
          </div>
          {data.runs.length ? (
            <section className="card menu-cat" tabIndex={0} aria-label="Recent backup runs">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>What</th>
                    <th>Result</th>
                    <th className="hide-sm">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {data.runs.map((r) => (
                    <tr key={r.id}>
                      <td>{istTime(r.startedAt)}</td>
                      <td>{KIND[r.kind] ?? r.kind}</td>
                      <td>
                        <LevelChip level={runLevel(r)} label={r.status === 'ok' ? 'OK' : r.status === 'failed' ? 'Failed' : 'Running'} />
                      </td>
                      <td className="hide-sm">{bytes(r.sizeBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : (
            <EmptyState icon="backup">No backup runs recorded yet. The nightly job adds them.</EmptyState>
          )}
          {isSuper(me) ? <ImportRestaurant /> : null}
        </>
      )}
    </div>
  );
}

// ---------- restaurant data: export, archive, delete (restaurant detail page, super admins) ----------

interface ExportRow {
  id: string;
  requestedBy: string;
  kind: string;
  createdAt: string;
  expiresAt: string;
  sizeBytes: number;
  sha256: string;
  downloads: number;
  available: boolean;
}
interface DataState {
  name: string;
  status: string;
  archivedAt: string | null;
  deletedAt: string | null;
  deleteAfter: string | null;
  exports: ExportRow[];
  deleteWindowDays: number;
  gstNote: string;
}

export function RestaurantData({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [d, setD] = useState<DataState | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'' | 'archive' | 'delete' | 'purge'>('');
  const [typed, setTyped] = useState('');
  const load = useCallback(async () => {
    try {
      setD(await get<DataState>(`/api/admin/restaurants/${id}/data`));
    } catch (e) {
      setError(errorText(e, 'Could not load the data section.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(path: string, body: unknown = {}) {
    setBusy(true);
    setError('');
    try {
      const out = await post<{ message: string }>(`/api/admin/restaurants/${id}/${path}`, body);
      setNote(out.message);
      setConfirm('');
      setTyped('');
      await load();
      onChanged();
    } catch (e) {
      setError(errorText(e, 'That did not work.'));
    } finally {
      setBusy(false);
    }
  }

  if (!d) return error ? <Banner kind="error">{error}</Banner> : <Loading label="Loading data…" />;
  const closed = d.status === 'archived' || d.status === 'deleted';
  const canPurge = d.status === 'deleted' && d.deleteAfter !== null && new Date(d.deleteAfter) <= new Date();
  return (
    <section className="card pad stack" aria-label="Restaurant data">
      <h2 className="section-title">Data</h2>
      <p className="muted">Exports hold every table as CSV and JSON plus a GST summary, without PINs or device keys. Each download is logged.</p>
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={() => run('exports')}>
          <Icon name="download" />
          Make export
        </button>
      </div>
      {d.exports.length ? (
        <ul className="data-checks" aria-label="Exports">
          {d.exports.map((x) => (
            <li key={x.id}>
              <Icon name="folder_zip" />
              <span>
                {istTime(x.createdAt)} · {bytes(x.sizeBytes)} · {x.kind === 'owner' ? 'by owner' : x.requestedBy} ·{' '}
                {x.available && new Date(x.expiresAt) > new Date() ? (
                  <a href={`/api/admin/restaurants/${id}/exports/${x.id}/download`}>Download</a>
                ) : (
                  <span className="muted">expired</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No exports yet.</p>
      )}

      <h3 className="section-title">Close or remove</h3>
      {d.status === 'archived' ? <Banner kind="warn">Archived {d.archivedAt ? istTime(d.archivedAt) : ''}. Nobody can sign in, tills and QR codes are off; data is kept.</Banner> : null}
      {d.status === 'deleted' ? (
        <Banner kind="warn">
          Deleted {d.deletedAt ? istTime(d.deletedAt) : ''}. It can be restored until {d.deleteAfter ? istTime(d.deleteAfter) : ''}; after that it can be removed for good.
        </Banner>
      ) : null}
      {confirm === 'archive' ? (
        <div className="stack">
          <Banner kind="warn">Archive {d.name}? Owners and staff cannot sign in, tills stop and QR codes stop working. Data is kept and can be exported.</Banner>
          <div className="actions">
            <button className="btn danger" disabled={busy} onClick={() => run('archive')}>Yes, archive</button>
            <button className="btn" onClick={() => setConfirm('')}>Cancel</button>
          </div>
        </div>
      ) : confirm === 'delete' ? (
        <div className="stack">
          <Banner kind="warn">
            Delete {d.name}? It closes like an archive and is removed for good after {d.deleteWindowDays} days unless restored. Make an export for the owner first.
          </Banner>
          <div className="actions">
            <button className="btn danger" disabled={busy} onClick={() => run('delete')}>Yes, delete</button>
            <button className="btn" onClick={() => setConfirm('')}>Cancel</button>
          </div>
        </div>
      ) : confirm === 'purge' ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run('purge', { confirmName: typed });
          }}
        >
          <Banner kind="error">This removes every order, bill and setting of {d.name} for good. It cannot be undone. {d.gstNote}</Banner>
          <Field label={`Type ${d.name} to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          <div className="actions">
            <button className="btn danger" type="submit" disabled={busy || typed.trim() !== d.name}>Remove for good</button>
            <button className="btn" type="button" onClick={() => setConfirm('')}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {closed ? (
            <button className="btn primary" disabled={busy} onClick={() => run('restore')}>
              <Icon name="restore" />
              Restore to active
            </button>
          ) : (
            <button className="btn" onClick={() => setConfirm('archive')}>
              <Icon name="archive" />
              Archive
            </button>
          )}
          {d.status !== 'deleted' ? (
            <button className="btn danger" onClick={() => setConfirm('delete')}>
              <Icon name="delete" />
              Delete
            </button>
          ) : null}
          {canPurge ? (
            <button className="btn danger" onClick={() => setConfirm('purge')}>
              <Icon name="delete_forever" />
              Remove for good
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

// ---------- import a restaurant from an export (Backups page, super admins) ----------

export function ImportRestaurant() {
  const [mode, setMode] = useState<'clone' | 'move'>('clone');
  const [file, setFile] = useState<File | null>(null);
  const [ownerEmail, setOwnerEmail] = useState('');
  const [name, setName] = useState('');
  const [gstin, setGstin] = useState('');
  const [codes, setCodes] = useState('');
  const [error, setError] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [done, setDone] = useState<{ name: string; restaurantId: string; inviteLink: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return setFields({ file: 'Choose the export zip to upload.' });
    setBusy(true);
    setError('');
    setFields({});
    const q = new URLSearchParams({ mode, ownerEmail, ...(mode === 'clone' ? { name, gstin, codes } : {}) });
    try {
      const res = await fetch(`/api/admin/imports?${q}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/zip' }, body: file });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(body?.error?.message ?? 'The import did not work. Try again in a moment.');
        setFields(body?.error?.fields ?? {});
      } else setDone(body);
    } catch {
      setError('Could not reach TableOS. Check the internet connection, then try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card pad stack" aria-label="Import a restaurant">
      <h2 className="section-title">Import a restaurant</h2>
      <p className="muted">
        From a TableOS export. Clone sets up a new restaurant with the same menu and tables (new codes). Move brings the whole restaurant, with its
        bills, from another TableOS server. Staff set new PINs; the owner gets a new invite.
      </p>
      {done ? (
        <Banner kind="ok">
          {done.message} <a href={`/restaurants/${done.restaurantId}`}>Open {done.name}</a>. Invite link: <span className="data-loc">{done.inviteLink}</span>
        </Banner>
      ) : null}
      {error ? <Banner kind="error">{error}</Banner> : null}
      <form className="stack" onSubmit={submit}>
        <div className="field">
          <label htmlFor="imp-mode">How</label>
          <select id="imp-mode" value={mode} onChange={(e) => setMode(e.target.value as 'clone' | 'move')}>
            <option value="clone">Clone (new restaurant, menu and tables)</option>
            <option value="move">Move (whole restaurant, same codes)</option>
          </select>
        </div>
        <div className={`field${fields.file ? ' has-error' : ''}`}>
          <label htmlFor="imp-file">Export file (.zip)</label>
          <input id="imp-file" type="file" accept=".zip,application/zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          {fields.file ? <p className="field-error">{fields.file}</p> : null}
        </div>
        <Field label="Owner email (gets a new invite)" type="email" value={ownerEmail} error={fields.ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} />
        {mode === 'clone' ? (
          <>
            <Field label="New restaurant name" value={name} error={fields.name} onChange={(e) => setName(e.target.value)} />
            <Field label="GSTIN" value={gstin} error={fields.gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} />
            <Field label="New outlet code(s), comma separated" value={codes} error={fields.outletCodes} onChange={(e) => setCodes(e.target.value.toUpperCase())} />
          </>
        ) : null}
        <div className="actions">
          <button className="btn primary" type="submit" disabled={busy}>
            <Icon name="upload" />
            Import
          </button>
        </div>
      </form>
    </section>
  );
}
