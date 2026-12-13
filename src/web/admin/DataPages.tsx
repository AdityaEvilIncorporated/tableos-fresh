import { useCallback, useEffect, useState } from 'react';
import { get, errorText } from '../api.ts';
import { Banner, EmptyState, Icon, Loading } from '../components/ui.tsx';
import { AdminNav, ago, istTime } from './Restaurants.tsx';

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
        </>
      )}
    </div>
  );
}
