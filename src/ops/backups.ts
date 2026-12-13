import type pg from 'pg';
import { readMigrations } from '../db/migrate.ts';
import { SEED_ADMIN } from '../db/seed-data.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export type RunKind = 'automated' | 'export' | 'verify' | 'drill' | 'restore' | 'retention' | 'dr_test' | 'integrity';
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export async function startRun(db: Db, kind: RunKind, location = '', details: Record<string, unknown> = {}, at = new Date()): Promise<string> {
  const r = await db.query(`INSERT INTO backup_runs(kind, location, details, started_at) VALUES ($1, $2, $3, $4) RETURNING id`, [
    kind, location, JSON.stringify(details), at.toISOString(),
  ]);
  return r.rows[0].id;
}

export async function finishRun(
  db: Db,
  id: string,
  out: { ok: boolean; sizeBytes?: number | null; checks?: Check[]; error?: string | null; details?: Record<string, unknown>; location?: string },
  at = new Date(),
) {
  await db.query(
    `UPDATE backup_runs SET status = $2, finished_at = $3, size_bytes = coalesce($4, size_bytes), checks = coalesce($5, checks),
            error = $6, details = details || $7::jsonb, location = coalesce($8, location)
      WHERE id = $1`,
    [id, out.ok ? 'ok' : 'failed', at.toISOString(), out.sizeBytes ?? null, out.checks ? JSON.stringify(out.checks) : null,
     out.error ?? null, JSON.stringify(out.details ?? {}), out.location ?? null],
  );
}

/** Exact row count of every table in the public schema (small enough at our size; run off-peak). */
export async function tableCounts(db: Db): Promise<Record<string, number>> {
  const t = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
  );
  const out: Record<string, number> = {};
  for (const { relname } of t.rows) {
    out[relname] = Number((await db.query(`SELECT count(*)::bigint AS n FROM "${relname.replace(/"/g, '""')}"`)).rows[0].n);
  }
  return out;
}

/** Counts may move a little while the export runs; allow 1 % or 10 rows, whichever is larger. */
export function countsClose(expected: number, actual: number) {
  return Math.abs(expected - actual) <= Math.max(10, Math.ceil(expected * 0.01));
}

export interface VerifyExpect {
  counts?: Record<string, number>;
  /** Latest migration the app ships; defaults to the newest file. */
  latestMigration?: string;
  production?: boolean;
}

/** Sanity checks on a restored copy of the database (scratch database, PITR clone or drill). */
export async function verifyRestored(db: Db, expect: VerifyExpect = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const latest = expect.latestMigration ?? readMigrations().at(-1)?.name ?? '';
  const m = await db.query<{ name: string }>(`SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1`).catch(() => ({ rows: [] as { name: string }[] }));
  const have = m.rows[0]?.name ?? 'none';
  // The copy may be older than the app (restored before a deploy) but never newer.
  checks.push({ name: 'Migrations', ok: have !== 'none' && have <= latest, detail: `Copy is at ${have}; app ships ${latest}.` });

  const open = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'restaurant_id' AND NOT a.attisdropped)
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
  );
  checks.push({
    name: 'Row-level security',
    ok: open.rowCount === 0,
    detail: open.rowCount ? `Not forced on: ${open.rows.map((r) => r.relname).join(', ')}` : 'Forced on every restaurant table.',
  });

  if (expect.counts) {
    const now = await tableCounts(db);
    const off = Object.entries(expect.counts).filter(([t, n]) => !countsClose(n, now[t] ?? -1));
    checks.push({
      name: 'Row counts',
      ok: off.length === 0,
      detail: off.length
        ? off.slice(0, 8).map(([t, n]) => `${t}: expected ${n}, found ${now[t] ?? 'missing table'}`).join('; ')
        : `${Object.keys(expect.counts).length} tables match the counts taken at export.`,
    });
  }

  const counters = await db.query(
    `SELECT b.outlet_id, b.fy, max(b.seq) AS max_seq, c.last_seq
       FROM bills b LEFT JOIN invoice_counters c ON c.outlet_id = b.outlet_id AND c.fy = b.fy
      WHERE b.fy <> '0000' -- setup-wizard training bills (TEST-) have no counter
      GROUP BY b.outlet_id, b.fy, c.last_seq
     HAVING c.last_seq IS NULL OR c.last_seq < max(b.seq)`,
  );
  checks.push({
    name: 'Invoice counters',
    ok: counters.rowCount === 0,
    detail: counters.rowCount ? `${counters.rowCount} outlet/year counters are behind their highest invoice.` : 'Every counter is at or past its highest invoice.',
  });

  if (expect.production) {
    const seedAdmin = await db.query(`SELECT 1 FROM "user" WHERE lower(email) = $1`, [SEED_ADMIN.email]);
    checks.push({ name: 'No demo admin', ok: seedAdmin.rowCount === 0, detail: seedAdmin.rowCount ? `${SEED_ADMIN.email} exists in production.` : 'Demo admin absent.' });
  }
  return checks;
}

export type Level = 'green' | 'amber' | 'red';
interface RunRow {
  id: string;
  kind: RunKind;
  status: 'running' | 'ok' | 'failed';
  started_at: Date;
  finished_at: Date | null;
  size_bytes: number | null;
  location: string;
  checks: Check[];
  error: string | null;
  details: Record<string, unknown>;
}

function runView(r: RunRow | undefined) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
    location: r.location,
    checks: r.checks,
    error: r.error,
    details: r.details,
  };
}
export type RunView = NonNullable<ReturnType<typeof runView>>;

export interface Alert {
  level: Exclude<Level, 'green'>;
  key: string;
  message: string;
}

const H = 3600_000;

/** What the admin Backups screen shows, and the alerts the nightly job emails. */
export async function backupStatus(db: Db, now: Date) {
  const latest = async (kind: RunKind, okOnly = false) =>
    (
      await db.query<RunRow>(
        `SELECT * FROM backup_runs WHERE kind = $1 ${okOnly ? `AND status = 'ok'` : ''} ORDER BY started_at DESC LIMIT 1`,
        [kind],
      )
    ).rows[0];
  const [automated, exp, expOk, verify, drill, restore] = await Promise.all([
    latest('automated'), latest('export'), latest('export', true), latest('verify'), latest('drill'), latest('restore'),
  ]);
  const week = await db.query<{ avg: number | null }>(
    `SELECT avg(size_bytes)::float8 AS avg FROM backup_runs
      WHERE kind = 'export' AND status = 'ok' AND started_at >= $1::timestamptz - interval '7 days' AND started_at < $2`,
    [now.toISOString(), expOk?.started_at ?? now],
  );
  const alerts: Alert[] = [];
  const age = (r?: RunRow) => (r ? now.getTime() - new Date(r.finished_at ?? r.started_at).getTime() : Infinity);
  if (age(expOk) > 26 * H) alerts.push({ level: 'red', key: 'export_missing', message: expOk ? 'No successful off-site export in the last 26 hours.' : 'No off-site export has run yet.' });
  if (exp && exp.status === 'failed') alerts.push({ level: 'red', key: 'export_failed', message: `The last export failed: ${exp.error ?? 'no reason recorded'}.` });
  if (verify?.status === 'failed') alerts.push({ level: 'red', key: 'verify_failed', message: 'The last backup check failed. Open it to see which check.' });
  else if (!verify || age(verify) > 50 * H) alerts.push({ level: 'amber', key: 'verify_missing', message: 'No backup check in the last 2 days.' });
  const avg = week.rows[0]?.avg;
  const lastSize = expOk?.size_bytes ? Number(expOk.size_bytes) : 0;
  if (lastSize && avg && lastSize < avg * 0.8) {
    alerts.push({ level: 'amber', key: 'export_shrank', message: `The last export is ${Math.round((1 - lastSize / avg) * 100)} % smaller than the 7-day average.` });
  }
  if (automated && automated.details?.pitrEnabled === false) alerts.push({ level: 'red', key: 'pitr_off', message: 'Point-in-time recovery is off on the database.' });
  if (!automated || age(automated) > 26 * H) alerts.push({ level: 'amber', key: 'automated_unknown', message: 'No automated backup seen in the last 26 hours.' });
  const integrity = (
    await db.query<RunRow>(`SELECT * FROM backup_runs WHERE kind = 'integrity' AND location = 'all' ORDER BY started_at DESC LIMIT 1`)
  ).rows[0];
  if (integrity?.status === 'failed') {
    const n = (integrity.details?.failed as unknown[] | undefined)?.length ?? 0;
    alerts.push({ level: 'amber', key: 'integrity_failed', message: n ? `The nightly data check found problems at ${n} restaurant${n === 1 ? '' : 's'}.` : 'The nightly data check did not finish.' });
  }
  const retention = (await db.query<RunRow>(`SELECT * FROM backup_runs WHERE kind = 'retention' ORDER BY started_at DESC LIMIT 1`)).rows[0];
  if (retention?.status === 'failed') alerts.push({ level: 'amber', key: 'retention_failed', message: `The last retention run skipped tables: ${retention.error ?? ''}` });
  if (!drill || age(drill) > 35 * 24 * H) alerts.push({ level: 'amber', key: 'drill_due', message: 'No restore drill in the last 35 days. Run npm run db:restore-drill.' });
  const level: Level = alerts.some((a) => a.level === 'red') ? 'red' : alerts.length ? 'amber' : 'green';
  return {
    level,
    alerts,
    lastAutomated: runView(automated),
    lastExport: runView(exp),
    lastGoodExport: runView(expOk),
    lastVerify: runView(verify),
    lastDrill: runView(drill),
    lastRestore: runView(restore),
  };
}
export type BackupStatus = Awaited<ReturnType<typeof backupStatus>>;

export async function listRuns(db: Db, kind?: string, limit = 50) {
  const ok = kind && /^[a-z_]+$/.test(kind);
  const r = await db.query<RunRow>(
    `SELECT * FROM backup_runs ${ok ? 'WHERE kind = $2' : ''} ORDER BY started_at DESC LIMIT $1`,
    ok ? [Math.min(Math.max(limit, 1), 200), kind] : [Math.min(Math.max(limit, 1), 200)],
  );
  return r.rows.map((x) => runView(x)!);
}
