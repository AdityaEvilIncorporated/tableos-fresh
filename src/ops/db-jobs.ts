import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { backupStatus, finishRun, startRun, tableCounts, verifyRestored, type Check } from './backups.ts';
import { cloudSql, type CloudSql } from './cloudsql.ts';
import { listHubs } from './db-health.ts';
import { checkAll } from './integrity.ts';
import { applyRetention } from './retention.ts';
import { bumpSyncEpoch, readTenant, restoreTenant } from './tenant-data.ts';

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
  /**
   * Restore drill: make a copy of production as it was `minutesAgo` ago into a scratch database on this server
   * (Cloud SQL: point-in-time clone, exported and imported; local: a fresh dump). Returns its connection string.
   */
  drillCopy(dbName: string, stamp: string, minutesAgo: number): Promise<{ url: string; cleanup: () => Promise<void>; pointInTime: string | null }>;
}

export function withDatabase(url: string, db: string) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/**
 * Restore a custom-format dump. pg_restore turns it into SQL first, so a newer client can restore into an older
 * server: settings the server does not know (such as transaction_timeout from client 17) are dropped. Stops at the
 * first error.
 */
export async function restoreDump(location: string, target: string) {
  const sql = `${location}.restore.sql`;
  await run('pg_restore', [`--file=${sql}`, location], { maxBuffer: 64 * 1024 * 1024 });
  const text = readFileSync(sql, 'utf8').replace(/^SET transaction_timeout = .*;$/gm, '');
  writeFileSync(sql, text);
  try {
    await run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', `--dbname=${target}`, `--file=${sql}`], { maxBuffer: 64 * 1024 * 1024 });
  } finally {
    rmSync(sql, { force: true });
  }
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
      await restoreDump(location, target);
      return target;
    },
    async dropScratch(dbName) {
      await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    },
    async drillCopy(dbName, stamp) {
      // No point-in-time logs locally: the drill copies the database as it is now.
      const out = await this.export(`drill-${stamp}`, false);
      const url = await this.restoreToScratch(out.location, dbName);
      return { url, pointInTime: null, cleanup: () => this.dropScratch(dbName) };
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
    async drillCopy(dbName, stamp, minutesAgo) {
      const clone = `tableos-drill-${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 40);
      const pointInTime = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      await api.clone(clone, pointInTime);
      try {
        const uri = `gs://${bucket}/drill/${database}-${stamp}.sql.gz`;
        await api.exportSql(uri, database, clone);
        const url = await this.restoreToScratch(uri, dbName);
        return { url, pointInTime, cleanup: async () => { await this.dropScratch(dbName); await api.deleteInstance(clone); } };
      } catch (e) {
        await api.deleteInstance(clone).catch(() => {});
        throw e;
      }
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

/** Restore drill: copy production as of an hour ago, check it, record how long it took (RTO), remove the copy. */
export async function runDrill(env: Env, b: Backend, now = new Date(), minutesAgo = 60) {
  return withOwner(env, async (db) => {
    const id = await startRun(db, 'drill', b.name, { minutesAgo }, now);
    const t0 = Date.now();
    const scratch = `drill_${stampOf(now).slice(0, 8)}_${Math.random().toString(36).slice(2, 6)}`;
    let cleanup: (() => Promise<void>) | null = null;
    try {
      const copy = await b.drillCopy(scratch, stampOf(now), minutesAgo);
      cleanup = copy.cleanup;
      const c = new pg.Client({ connectionString: copy.url });
      await c.connect();
      let checks: Check[];
      try {
        checks = await verifyRestored(c, { production: env.NODE_ENV === 'production' });
        // Read-only smoke: two restaurants' reports can be built from the copy.
        const r = await c.query(`SELECT r.id, r.name, count(b.id)::int AS bills, coalesce(sum(b.total_paise), 0)::bigint AS total
                                   FROM restaurants r LEFT JOIN bills b ON b.restaurant_id = r.id GROUP BY r.id, r.name ORDER BY count(b.id) DESC LIMIT 2`);
        checks.push({ name: 'Reports', ok: true, detail: r.rows.map((x) => `${x.name}: ${x.bills} bills`).join('; ') || 'No restaurants yet.' });
      } finally {
        await c.end();
      }
      const rtoSeconds = Math.round((Date.now() - t0) / 1000);
      const ok = checks.every((x) => x.ok);
      await finishRun(db, id, { ok, checks, details: { rtoSeconds, pointInTime: copy.pointInTime }, error: ok ? null : checks.filter((x) => !x.ok).map((x) => x.name).join(', ') });
      return { ok, checks, rtoSeconds };
    } catch (e) {
      await finishRun(db, id, { ok: false, error: (e as Error).message });
      return { ok: false, checks: [] as Check[], rtoSeconds: null };
    } finally {
      await cleanup?.().catch(() => {});
    }
  });
}

/**
 * Put one restaurant back from a copy of the database (a point-in-time clone or a restored backup).
 * merge (default) adds back missing rows; replace makes it exactly as in the copy. Records a 'restore' run and
 * raises the outlets' sync epoch so hubs resend what they billed since `since` (default: the copy's newest bill).
 */
export async function restoreRestaurant(env: Env, restaurantId: string, sourceUrl: string, mode: 'merge' | 'replace' = 'merge', since?: Date) {
  return withOwner(env, async (db) => {
    const id = await startRun(db, 'restore', sourceUrl.replace(/\/\/[^@]*@/, '//'), { restaurantId, mode });
    try {
      const src = new pg.Client({ connectionString: sourceUrl });
      await src.connect();
      let data;
      let copyAt: Date | null = null;
      try {
        data = await readTenant(src, restaurantId);
        const r = await src.query(`SELECT max(created_at) AS at FROM bills WHERE restaurant_id = $1`, [restaurantId]);
        copyAt = r.rows[0].at ? new Date(r.rows[0].at) : null;
      } finally {
        await src.end();
      }
      await db.query('BEGIN');
      const counts = await restoreTenant(db, data, mode);
      const outlets = await bumpSyncEpoch(db, since ?? copyAt ?? new Date(0), restaurantId);
      await db.query('COMMIT');
      await finishRun(db, id, { ok: true, details: { counts, outlets } });
      return { counts, outlets };
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      await finishRun(db, id, { ok: false, error: (e as Error).message });
      throw e;
    }
  });
}

/** Queue an email to the alert address (or every admin) when the backups need attention. */
export async function sendAlerts(env: Env, now = new Date()) {
  return withOwner(env, async (db) => {
    const s = await backupStatus(db, now);
    const red = (await listHubs(db, now)).filter((h) => h.level === 'red');
    if ((s.level === 'green' && !red.length) || !env.SMTP_URL) return { status: s, redHubs: red.length, emailed: [] as string[] };
    const to = env.ALERT_EMAIL
      ? env.ALERT_EMAIL.split(',').map((x) => x.trim()).filter(Boolean)
      : (await db.query<{ email: string }>(`SELECT email FROM "user" WHERE role = 'admin'`)).rows.map((r) => r.email);
    const hubLines = red.map((h) => `- ${h.restaurant} ${h.outletCode}: ${h.reasons.join(' ')}`);
    const body = [
      s.level !== 'green' ? `TableOS backups need attention (${s.level}):\n\n${s.alerts.map((a) => `- ${a.message}`).join('\n')}\n` : '',
      red.length ? `Windows apps that are red (contact the restaurant):\n\n${hubLines.join('\n')}\n` : '',
      'Open the control center > Backups or DB health for details, and docs/DB_RUNBOOK.md for what to do.\n',
    ].filter(Boolean).join('\n');
    const subject = s.level !== 'green' ? `TableOS backups: ${s.level}` : `TableOS: ${red.length} Windows app${red.length === 1 ? '' : 's'} red`;
    for (const email of to) {
      await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [email, subject, body]);
    }
    return { status: s, redHubs: red.length, emailed: to };
  });
}

/** Data checks for every restaurant (C5), recorded as one 'integrity' run with location 'all'. */
export async function runIntegrity(env: Env, now = new Date()) {
  return withOwner(env, async (db) => {
    const id = await startRun(db, 'integrity', 'all', {}, now);
    try {
      const out = await checkAll(db);
      const ok = out.failed.length === 0;
      await finishRun(db, id, {
        ok,
        checks: [{ name: 'Data checks', ok, detail: ok ? `${out.restaurants} restaurants checked, no problems.` : `${out.failed.length} of ${out.restaurants} restaurants have problems.` }],
        details: { restaurants: out.restaurants, failed: out.failed },
      });
      return { ok, ...out };
    } catch (e) {
      await finishRun(db, id, { ok: false, error: (e as Error).message });
      throw e;
    }
  });
}

/** Retention rules (C5, docs/database-plan.md section 12), recorded as a 'retention' run. */
export async function runRetention(env: Env, now = new Date(), dryRun = false) {
  return withOwner(env, async (db) => {
    const id = await startRun(db, 'retention', dryRun ? 'dry run' : '', {}, now);
    const out = await applyRetention(db, now, { dryRun });
    const ok = Object.keys(out.skipped).length === 0;
    await finishRun(db, id, { ok, details: out, error: ok ? null : `Skipped (busy): ${Object.keys(out.skipped).join(', ')}` });
    return { ok, ...out };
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
  try {
    const i = await runIntegrity(env);
    log(`Data checks: ${i.restaurants} restaurants, ${i.failed.length} with problems${i.failed.length ? ` (${i.failed.map((f) => f.name).join(', ')})` : ''}.`);
  } catch (e) {
    ok = false;
    log(`Data checks failed to run: ${(e as Error).message}`);
  }
  try {
    const r = await runRetention(env);
    log(`Retention: ${Object.entries(r.counts).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join(', ') || 'nothing to remove'}.`);
  } catch (e) {
    log(`Retention failed: ${(e as Error).message}`);
  }
  const a = await sendAlerts(env);
  log(`Backups ${a.status.level}${a.emailed.length ? `; alert emailed to ${a.emailed.join(', ')}` : ''}.`);
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] ?? 'nightly';
  const arg = (i: number): string | undefined => process.argv[3 + i];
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
    integrity: async () => {
      const i = await runIntegrity(env);
      for (const f of i.failed) console.log(`FAIL ${f.name}: ${f.checks.join(', ')}`);
      console.log(`${i.restaurants} restaurants checked; ${i.failed.length} with problems.`);
      return i.ok ? 0 : 1;
    },
    retention: async () => {
      const r = await runRetention(env, new Date(), process.argv.includes('--dry-run'));
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    },
    hubs: async () => withOwner(env, async (db) => {
      for (const h of await listHubs(db, new Date())) console.log(`${h.level.toUpperCase().padEnd(5)} ${h.outletCode} ${h.restaurant}: ${h.reasons.join(' ') || 'ok'}`);
      return 0;
    }),
    status: async () => withOwner(env, async (db) => (console.log(JSON.stringify(await backupStatus(db, new Date()), null, 2)), 0)),
    drill: async () => {
      const d = await runDrill(env, b);
      for (const c of d.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
      console.log(d.ok ? `Restore drill passed in ${d.rtoSeconds} s.` : 'Restore drill FAILED. See the control center > Backups.');
      return d.ok ? 0 : 1;
    },
    // After switching production to a restored copy: hubs resend everything since the restore point.
    'bump-epoch': async () => {
      const since = new Date(arg(0) ?? '');
      if (Number.isNaN(since.getTime())) throw new Error('Usage: db-jobs bump-epoch <restore point, ISO time> [restaurant id]');
      const n = await withOwner(env, (db) => bumpSyncEpoch(db, since, arg(1)));
      console.log(`Told ${n} outlet(s) to resend their changes since ${since.toISOString()}.`);
      return 0;
    },
    // restore-restaurant <restaurant id> <source: connection string, or a Cloud SQL instance name on this project> [merge|replace]
    'restore-restaurant': async () => {
      const [rid, source, mode = 'merge'] = [arg(0), arg(1), arg(2)];
      if (!rid || !source || !['merge', 'replace'].includes(mode)) throw new Error('Usage: db-jobs restore-restaurant <restaurant id> <source url or instance> [merge|replace]');
      const url = source.startsWith('postgres') ? source : env.DATABASE_URL!.replace(/(host=\/cloudsql\/[^:]+:[^:]+:)[^&]+/, `$1${source}`);
      const out = await restoreRestaurant(env, rid, url, mode as 'merge' | 'replace');
      console.log(`Restored ${Object.values(out.counts).reduce((a, n) => a + n, 0)} rows (${mode}); ${out.outlets} outlet(s) told to resend.`);
      return 0;
    },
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
