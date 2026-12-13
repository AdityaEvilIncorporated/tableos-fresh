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

// ---------- DB health and Windows apps (C5, C6) ----------

interface HubRow {
  terminalId: string;
  name: string;
  restaurant: string;
  outletId: string;
  outletCode: string;
  lastSeenAt: string | null;
  appVersion: string | null;
  queueSize: number | null;
  lagSeconds: number;
  sqliteBytes: number | null;
  lastBackupAt: string | null;
  conflicts: number;
  level: Level;
  reasons: string[];
}
interface Conflict {
  id: string;
  kind: 'overwrote_newer' | 'replaced_pc';
  entity: string;
  entityId: string;
  createdAt: string;
  outletCode: string;
  restaurant: string;
  terminal: string | null;
}
interface Health {
  level: Level;
  alerts: { level: 'amber' | 'red'; message: string }[];
  connections: { inUse: number; max: number; byState: Record<string, number> };
  longest: { pid: number; state: string; seconds: number; query: string }[];
  slow: { query: string; calls: number; meanMs: number; totalMs: number }[] | null;
  slowNote: string;
  databaseBytes: number;
  tables: { name: string; bytes: number; live: number; dead: number; vacuumedAt: string | null }[];
  migrations: { latest: string | null; applied: number };
  backups: { level: Level; lastGoodExport: string | null; lastVerify: string | null };
  hubs: { total: number; green: number; amber: number; red: number; maxLagSeconds: number };
  lastSync: { restaurant: string; outletCode: string; outlet: string; lastSeenAt: string | null }[];
  integrity: { status: string; finishedAt: string | null; failed: { name: string; checks: string[] }[] } | null;
}

const CONFLICT_KIND: Record<Conflict['kind'], string> = {
  overwrote_newer: 'PC change replaced a newer online change',
  replaced_pc: 'Unsent on a replaced PC',
};

const mins = (s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);

export function HealthPage() {
  const me = useAdmin();
  const sup = isSuper(me);
  const [h, setH] = useState<Health | null>(null);
  const [hubs, setHubs] = useState<HubRow[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [resolving, setResolving] = useState('');
  const [why, setWhy] = useState('');
  const load = useCallback(async () => {
    try {
      const [a, b, c] = await Promise.all([
        get<Health>('/api/admin/db-health'),
        get<{ hubs: HubRow[] }>('/api/admin/hubs'),
        get<{ conflicts: Conflict[] }>('/api/admin/sync-conflicts'),
      ]);
      setH(a);
      setHubs(b.hubs);
      setConflicts(c.conflicts);
      setError('');
    } catch (e) {
      setError(errorText(e, 'Could not load database health.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(path: string, body: unknown) {
    setError('');
    try {
      setNote((await post<{ message: string }>(path, body)).message);
      setResolving('');
      setWhy('');
      await load();
    } catch (e) {
      setError(errorText(e, 'That did not work.'));
    }
  }

  return (
    <div className="stack">
      <AdminNav />
      <div className="row">
        <h1 className="page-title">Database health</h1>
        {h ? <LevelChip level={h.level} /> : null}
      </div>
      {error ? <Banner kind="error">{error}</Banner> : null}
      {note ? <Banner kind="ok">{note}</Banner> : null}
      {h === null ? (
        error ? null : <Loading label="Loading database health…" />
      ) : (
        <>
          {h.alerts.length ? (
            <section className="stack" aria-label="Health alerts">
              {h.alerts.map((a) => (
                <Banner key={a.message} kind={a.level === 'red' ? 'error' : 'warn'}>
                  {a.message}
                </Banner>
              ))}
            </section>
          ) : (
            <Banner kind="ok">The database, backups and Windows apps look healthy.</Banner>
          )}
          <div className="data-cards">
            <section className="card pad data-card" aria-label="Connections">
              <h2 className="section-title">Connections</h2>
              <p>
                <strong>{h.connections.inUse}</strong> of {h.connections.max} in use
              </p>
              <p className="muted">{Object.entries(h.connections.byState).map(([k, v]) => `${k} ${v}`).join(' · ')}</p>
            </section>
            <section className="card pad data-card" aria-label="Database">
              <h2 className="section-title">Database</h2>
              <p>
                Size <strong>{bytes(h.databaseBytes)}</strong>
              </p>
              <p className="muted">
                {h.migrations.applied} migrations, latest {h.migrations.latest ?? '—'}
              </p>
            </section>
            <section className="card pad data-card" aria-label="Windows apps summary">
              <h2 className="section-title">Windows apps</h2>
              <p>
                <strong>{h.hubs.total}</strong> connected: {h.hubs.green} green, {h.hubs.amber} amber, {h.hubs.red} red
              </p>
              <p className="muted">Longest sync wait {mins(h.hubs.maxLagSeconds)}</p>
            </section>
            <section className="card pad data-card" aria-label="Data checks">
              <h2 className="section-title">Data checks</h2>
              {h.integrity ? (
                <>
                  <p>
                    <LevelChip level={h.integrity.status === 'ok' ? 'green' : 'red'} label={h.integrity.status === 'ok' ? 'No problems' : 'Problems found'} />
                  </p>
                  <p className="muted">{h.integrity.finishedAt ? istTime(h.integrity.finishedAt) : 'running'}</p>
                  {h.integrity.failed.length ? (
                    <ul className="data-checks">
                      {h.integrity.failed.map((f) => (
                        <li key={f.name}>
                          <strong>{f.name}</strong>: {f.checks.join(', ')}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : (
                <p className="muted">Not run yet. The nightly job runs them.</p>
              )}
            </section>
          </div>

          <section className="card menu-cat" tabIndex={0} aria-label="Windows apps">
            <h2 className="section-title pad">Windows apps</h2>
            {hubs.length ? (
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Outlet</th>
                    <th>Health</th>
                    <th>Last sync</th>
                    <th className="hide-sm">Waiting</th>
                    <th className="hide-sm">Version</th>
                    <th className="hide-sm">PC backup</th>
                    {sup ? <th>Resync</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {hubs.map((x) => (
                    <tr key={x.terminalId}>
                      <td>
                        <strong>{x.outletCode}</strong> {x.restaurant}
                      </td>
                      <td>
                        <LevelChip level={x.level} label={x.level === 'green' ? 'OK' : x.reasons[0]} />
                      </td>
                      <td>{x.lastSeenAt ? ago(x.lastSeenAt) : 'never'}</td>
                      <td className="hide-sm">
                        {x.queueSize ?? '—'}
                        {x.lagSeconds ? ` (${mins(x.lagSeconds)})` : ''}
                      </td>
                      <td className="hide-sm">{x.appVersion || '—'}</td>
                      <td className="hide-sm">{x.lastBackupAt ? ago(x.lastBackupAt) : '—'}</td>
                      {sup ? (
                        <td>
                          <button className="btn small" onClick={() => act(`/api/admin/outlets/${x.outletId}/resync`, { hours: 24 })} aria-label={`Resend 24 h ${x.outletCode}`}>
                            <Icon name="sync" />
                            Resend 24 h
                          </button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <EmptyState icon="computer">No outlet uses the Windows app yet.</EmptyState>
            )}
          </section>

          <section className="card pad stack" aria-label="Sync conflicts">
            <h2 className="section-title">Sync conflicts</h2>
            {conflicts.length ? (
              <ul className="data-checks">
                {conflicts.map((c) => (
                  <li key={c.id}>
                    <Icon name="sync_problem" />
                    <span>
                      {istTime(c.createdAt)} · <strong>{c.outletCode}</strong> {c.restaurant} · {CONFLICT_KIND[c.kind]} · {c.entity} {c.entityId.slice(0, 8)}
                    </span>
                    {sup ? (
                      resolving === c.id ? (
                        <span className="actions">
                          <Field label="What was done">
                            <input value={why} onChange={(e) => setWhy(e.target.value)} maxLength={300} />
                          </Field>
                          <button className="btn small primary" onClick={() => act(`/api/admin/sync-conflicts/${c.id}/resolve`, { note: why })}>
                            Mark resolved
                          </button>
                        </span>
                      ) : (
                        <button className="btn small" onClick={() => setResolving(c.id)}>
                          Resolve
                        </button>
                      )
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No open conflicts.</p>
            )}
          </section>

          <section className="card menu-cat" tabIndex={0} aria-label="Largest tables">
            <h2 className="section-title pad">Largest tables</h2>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Table</th>
                  <th>Size</th>
                  <th className="hide-sm">Rows</th>
                  <th className="hide-sm">Dead rows</th>
                  <th className="hide-sm">Vacuumed</th>
                </tr>
              </thead>
              <tbody>
                {h.tables.map((t) => (
                  <tr key={t.name}>
                    <td>{t.name}</td>
                    <td>{bytes(t.bytes)}</td>
                    <td className="hide-sm">{t.live.toLocaleString('en-IN')}</td>
                    <td className="hide-sm">{t.dead.toLocaleString('en-IN')}</td>
                    <td className="hide-sm">{t.vacuumedAt ? ago(t.vacuumedAt) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          {sup ? <BreakGlass onDone={setNote} /> : null}

          <section className="card pad stack" aria-label="Slow queries">
            <h2 className="section-title">Slow and running queries</h2>
            {h.slow ? (
              <ul className="data-checks">
                {h.slow.map((q, i) => (
                  <li key={i}>
                    <strong>{q.meanMs} ms</strong> average, {q.calls} calls{sup && q.query ? <code className="data-loc"> {q.query}</code> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{h.slowNote}</p>
            )}
            {h.longest.length ? (
              <p className="muted">
                Running now: {h.longest.map((q) => `${q.state} ${q.seconds} s`).join(', ')}
              </p>
            ) : null}
          </section>
        </>
      )}
    </div>
  );
}

/** Restaurant page (super admins): run the data checks for this restaurant now. */
export function RestaurantChecks({ id }: { id: string }) {
  const [out, setOut] = useState<{ ok: boolean; message: string; checks: (Check & { samples?: unknown[] })[] } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    setError('');
    try {
      setOut(await post(`/api/admin/restaurants/${id}/integrity`, {}));
    } catch (e) {
      setError(errorText(e, 'The data check did not run.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card pad stack" aria-label="Data checks">
      <h2 className="section-title">Data checks</h2>
      <p className="muted">Looks for invoice number gaps, bills that do not add up, payments that do not match and rows linked to another restaurant. Changes nothing.</p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={run}>
          <Icon name="fact_check" />
          Check data
        </button>
      </div>
      {out ? (
        <>
          <Banner kind={out.ok ? 'ok' : 'warn'}>{out.message}</Banner>
          <ul className="data-checks">
            {out.checks.map((c) => (
              <li key={c.name}>
                <Icon name={c.ok ? 'check_circle' : 'cancel'} /> <strong>{c.name}</strong>: {c.detail}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/** Super admins write why before they connect to the database directly; it goes to the admin audit. */
function BreakGlass({ onDone }: { onDone: (m: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  async function save() {
    setError('');
    try {
      onDone((await post<{ message: string }>('/api/admin/break-glass', { reason })).message);
      setReason('');
    } catch (e) {
      setError(errorText(e, 'Could not record it.'));
    }
  }
  return (
    <section className="card pad stack" aria-label="Direct database access">
      <h2 className="section-title">Direct database access</h2>
      <p className="muted">Before opening Cloud SQL Studio or gcloud sql connect, write why. It is kept in the admin audit.</p>
      {error ? <Banner kind="error">{error}</Banner> : null}
      <Field label="Reason">
        <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
      <div className="actions">
        <button className="btn" onClick={save} disabled={reason.trim().length < 10}>
          <Icon name="key" />
          Record and continue
        </button>
      </div>
    </section>
  );
}
