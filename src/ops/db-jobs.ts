import { execFile } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { backupStatus, finishRun, startRun, tableCounts, verifyRestored, type Check } from './backups.ts';
import { cloudSql, type CloudSql } from './cloudsql.ts';

const run = promisify(execFile);
type Env = Record<string, string | undefined>;

/** Where exports go and how a copy is restored for checks. */
export interface Backend {
  name: 'cloudsql' | 'local';
  /** Newest automated (instance) backup and whether point-in-time recovery is on. */
  automated(): Promise<{ ok: boolean; at: string | null; details: Record<string, unknown> }>;
  export(stamp: string, monthly: boolean): Promise<{ location: string; sizeBytes: number }>;
  /** Restores an export into a new scratch database and returns its connection string. */
  restoreToScratch(location: string, dbName: string): Promise<string>;
  dropScratch(dbName: string): Promise<void>;
}

export function withDatabase(url: string, db: string) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/** pg_dump / pg_restore into BACKUP_DIR: development, CI and staging without Cloud SQL. */
export function localBackend(env: Env): Backend {
  const url = env.DATABASE_URL!;
  const dir = env.BACKUP_DIR ?? path.resolve('backups');
  const admin = async (sql: string) => {
    const c = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  };
  return {
    name: 'local',
    async automated() {
      return { ok: true, at: null, details: { note: 'Local backend: no automated instance backups.' } };
    },
    async export(stamp, monthly) {
      const sub = path.join(dir, monthly ? 'monthly' : 'daily');
      mkdirSync(sub, { recursive: true });
      const file = path.join(sub, `app-${stamp}.dump`);
      await run('pg_dump', ['--format=custom', `--file=${file}`, `--dbname=${url}`]);
      return { location: file, sizeBytes: statSync(file).size };
    },
    async restoreToScratch(location, dbName) {
      if (!/^[a-z0-9_]+$/.test(dbName)) throw new Error('Bad scratch database name.');
      await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin(`CREATE DATABASE "${dbName}"`);
      const target = withDatabase(url, dbName);
      await run('pg_restore', ['--exit-on-error', `--dbname=${target}`, location]);
      return target;
    },
    async dropScratch(dbName) {
      await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    },
  };
}

/** Cloud SQL export to the off-site bucket; checks import the export into a scratch database on the same instance. */
export function cloudBackend(env: Env, api: CloudSql = cloudSql({ project: env.GCP_PROJECT!, instance: env.CLOUDSQL_INSTANCE ?? 'tableos-db' })): Backend {
  const bucket = env.BACKUP_BUCKET;
  if (!bucket) throw new Error('Set BACKUP_BUCKET (the off-site export bucket, without gs://).');
  const database = env.DATABASE_NAME ?? 'app';
  return {
    name: 'cloudsql',
    async automated() {
      const [b, i] = await Promise.all([api.latestBackup(), api.instance()]);
      const cfg = i.settings.backupConfiguration ?? {};
      return {
        ok: Boolean(b) && cfg.enabled !== false,
        at: b?.endTime ?? null,
        details: {
          backupId: b?.id ?? null,
          pitrEnabled: Boolean(cfg.pointInTimeRecoveryEnabled),
          logDays: cfg.transactionLogRetentionDays ?? null,
          retainedBackups: cfg.backupRetentionSettings?.retainedBackups ?? null,
        },
      };
    },
    async export(stamp, monthly) {
      const location = `gs://${bucket}/${monthly ? 'monthly' : 'daily'}/${database}-${stamp}.sql.gz`;
      await api.exportSql(location, database);
      return { location, sizeBytes: await api.objectSize(location) };
    },
    async restoreToScratch(location, dbName) {
      await api.deleteDatabase(dbName).catch(() => {});
      await api.createDatabase(dbName);
      await api.importSql(location, dbName);
      return withDatabase(env.DATABASE_URL!, dbName);
    },
    async dropScratch(dbName) {
      await api.deleteDatabase(dbName);
    },
  };
}

export function backendFor(env: Env): Backend {
  return (env.BACKUP_BACKEND ?? (env.BACKUP_BUCKET ? 'cloudsql' : 'local')) === 'cloudsql' ? cloudBackend(env) : localBackend(env);
}

const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, '').slice(0, 13); // 20261213T2230

async function withOwner<T>(env: Env, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

export async function recordAutomated(env: Env, b: Backend, now = new Date()) {
  return withOwner(env, async (db) => {
    const id = await startRun(db, 'automated', b.name, {}, now);
    try {
      const a = await b.automated();
      await finishRun(db, id, { ok: a.ok, details: { ...a.details, backupAt: a.at }, error: a.ok ? null : 'No successful automated backup found.' });
      return a;
    } catch (e) {
      await finishRun(db, id, { ok: false, error: (e as Error).message });
      throw e;
    }
  });
}

export async function runExport(env: Env, b: Backend, now = new Date()) {
  return withOwner(env, async (db) => {
    const counts = await tableCounts(db);
    const monthly = now.getUTCDate() === 1;
    const id = await startRun(db, 'export', '', { counts, monthly }, now);
    try {
      const out = await b.export(stampOf(now), monthly);
      await finishRun(db, id, { ok: true, sizeBytes: out.sizeBytes, location: out.location });
      return { id, ...out };
    } catch (e) {
      await finishRun(db, id, { ok: false, error: (e as Error).message });
      throw e;
    }
  });
}

/** Restore the newest good export into verify_YYYYMMDD, run the checks, drop it, record the result. */
export async function runVerify(env: Env, b: Backend, now = new Date()) {
  return withOwner(env, async (db) => {
    const last = await db.query(`SELECT id, location, details FROM backup_runs WHERE kind = 'export' AND status = 'ok' ORDER BY started_at DESC LIMIT 1`);
    const id = await startRun(db, 'verify', last.rows[0]?.location ?? '', { exportId: last.rows[0]?.id ?? null }, now);
    if (!last.rowCount) {
      await finishRun(db, id, { ok: false, error: 'There is no successful export to check.' });
      return { ok: false, checks: [] as Check[] };
    }
    const scratch = `verify_${stampOf(now).slice(0, 8)}_${Math.random().toString(36).slice(2, 6)}`;
    let checks: Check[] = [];
    try {
      const url = await b.restoreToScratch(last.rows[0].location, scratch);
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try {
        checks = await verifyRestored(c, { counts: last.rows[0].details?.counts, production: env.NODE_ENV === 'production' });
      } finally {
        await c.end();
      }
      const ok = checks.every((x) => x.ok);
      await finishRun(db, id, { ok, checks, error: ok ? null : checks.filter((x) => !x.ok).map((x) => x.name).join(', ') });
      return { ok, checks };
    } catch (e) {
      await finishRun(db, id, { ok: false, checks, error: (e as Error).message });
      return { ok: false, checks };
    } finally {
      await b.dropScratch(scratch).catch(() => {});
    }
  });
}

/** Queue an email to the alert address (or every admin) when the backups need attention. */
export async function sendAlerts(env: Env, now = new Date()) {
  return withOwner(env, async (db) => {
    const s = await backupStatus(db, now);
    if (s.level === 'green' || !env.SMTP_URL) return { status: s, emailed: [] as string[] };
    const to = env.ALERT_EMAIL
      ? env.ALERT_EMAIL.split(',').map((x) => x.trim()).filter(Boolean)
      : (await db.query<{ email: string }>(`SELECT email FROM "user" WHERE role = 'admin'`)).rows.map((r) => r.email);
    const body = `TableOS backups need attention (${s.level}):\n\n${s.alerts.map((a) => `- ${a.message}`).join('\n')}\n\nOpen the control center > Backups for details, and docs/DB_RUNBOOK.md for what to do.\n`;
    for (const email of to) {
      await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [email, `TableOS backups: ${s.level}`, body]);
    }
    return { status: s, emailed: to };
  });
}

/** Nightly: record the automated backup, export off-site, check the export, alert. Exit code 1 if anything failed. */
export async function nightly(env: Env = process.env, b = backendFor(env), log: (s: string) => void = console.log) {
  let ok = true;
  try {
    const a = await recordAutomated(env, b);
    log(`Automated backup: ${a.ok ? 'ok' : 'MISSING'} ${a.at ?? ''}`);
    ok &&= a.ok;
  } catch (e) {
    ok = false;
    log(`Automated backup check failed: ${(e as Error).message}`);
  }
  try {
    const x = await runExport(env, b);
    log(`Export: ${x.location} (${x.sizeBytes} bytes)`);
  } catch (e) {
    ok = false;
    log(`Export failed: ${(e as Error).message}`);
  }
  const v = await runVerify(env, b);
  for (const c of v.checks) log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
  ok &&= v.ok;
  const a = await sendAlerts(env);
  log(`Backups ${a.status.level}${a.emailed.length ? `; alert emailed to ${a.emailed.join(', ')}` : ''}.`);
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? 'nightly';
  const env = process.env;
  const b = backendFor(env);
  const jobs: Record<string, () => Promise<number>> = {
    nightly: () => nightly(env, b),
    export: async () => (console.log(await runExport(env, b)), 0),
    verify: async () => {
      const v = await runVerify(env, b);
      for (const c of v.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
      return v.ok ? 0 : 1;
    },
    status: async () => withOwner(env, async (db) => (console.log(JSON.stringify(await backupStatus(db, new Date()), null, 2)), 0)),
  };
  if (!jobs[cmd]) {
    console.error(`Usage: db-jobs <${Object.keys(jobs).join('|')}>`);
    process.exit(2);
  }
  jobs[cmd]()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
