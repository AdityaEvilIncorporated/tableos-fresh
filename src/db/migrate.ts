import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Works from src/db (tsx) and dist/db (built): migrations stay in src/db/migrations. */
export const PG_MIGRATIONS = [path.join(here, 'migrations/pg'), path.resolve(here, '../../src/db/migrations/pg')].find((d) => {
  try {
    readdirSync(d);
    return true;
  } catch {
    return false;
  }
})!;

export const MIGRATION_LOCK = 4_271_001;
/** First line of a file whose statement cannot run in a transaction (CREATE INDEX CONCURRENTLY). */
export const NO_TRANSACTION = '-- tableos:no-transaction';

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
  /** Text of the `-- rollback:` header lines, or '' when the file has none. */
  rollback: string;
  noTransaction: boolean;
}

export interface MigrateOptions {
  dir?: string;
  /** Apply pending files in one transaction and roll it back: nothing changes. */
  dryRun?: boolean;
  /** How long one statement may wait for a lock before the migration stops (default 5s). */
  lockTimeout?: string;
  /** Longest one migration statement may run (default 5min). */
  statementTimeout?: string;
  /** How long to wait for another migration run to finish (ms, default 60 000). */
  waitForLockMs?: number;
  log?: (line: string) => void;
}

export interface MigrateResult {
  applied: string[];
  total: number;
  pending: { name: string; rollback: string; noTransaction: boolean; ms?: number }[];
  dryRun: boolean;
}

/** SHA-256 of the file with line endings normalised, so a Windows checkout gives the same sum. */
export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

export function rollbackNote(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter((l) => /^--\s*rollback\s*:/i.test(l))
    .map((l) => l.replace(/^--\s*rollback\s*:\s*/i, '').trim())
    .join(' ');
}

export function readMigrations(dir = PG_MIGRATIONS): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      const sql = readFileSync(path.join(dir, name), 'utf8');
      return { name, sql, checksum: checksumOf(sql), rollback: rollbackNote(sql), noTransaction: sql.trimStart().startsWith(NO_TRANSACTION) };
    });
}

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    return client;
  } catch (e) {
    if ((e as { code?: string }).code !== '3D000') throw e; // only "database does not exist"
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.slice(1));
    if (!/^[\w-]+$/.test(name)) throw e;
    u.pathname = '/postgres';
    const admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${name}"`);
    } catch (ce) {
      if ((ce as { code?: string }).code !== '42P04') throw ce;
    } finally {
      await admin.end();
    }
    const retry = new pg.Client({ connectionString: url });
    await retry.connect();
    return retry;
  }
}

async function takeLock(client: pg.Client, waitMs: number) {
  const until = Date.now() + waitMs;
  for (;;) {
    const r = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [MIGRATION_LOCK]);
    if (r.rows[0].ok) return;
    if (Date.now() >= until) throw new Error('Another migration run holds the lock. Wait for it to finish, then run again.');
    await new Promise((res) => setTimeout(res, 500));
  }
}

const TIMEOUT = /^\d+(ms|s|min)?$/;

/**
 * Apply every pending migration once, in name order, each in its own transaction (unless marked no-transaction).
 * Stops before doing anything if an applied file was changed since it ran (checksum mismatch).
 */
export async function migrate(url = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL, dirOrOpts: string | MigrateOptions = {}): Promise<MigrateResult> {
  const opts: MigrateOptions = typeof dirOrOpts === 'string' ? { dir: dirOrOpts } : dirOrOpts;
  if (!url) throw new Error('Set DATABASE_URL to the database owner connection string, then run again.');
  const lockTimeout = opts.lockTimeout ?? process.env.MIGRATION_LOCK_TIMEOUT ?? '5s';
  const statementTimeout = opts.statementTimeout ?? process.env.MIGRATION_STATEMENT_TIMEOUT ?? '5min';
  if (!TIMEOUT.test(lockTimeout) || !TIMEOUT.test(statementTimeout)) throw new Error('Timeouts look like 5s, 500ms or 5min.');
  const log = opts.log ?? (() => {});
  const files = readMigrations(opts.dir);
  const client = await connect(url);
  const applied: string[] = [];
  const pending: MigrateResult['pending'] = [];
  try {
    await takeLock(client, opts.waitForLockMs ?? 60_000);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    await client.query(`ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text, ADD COLUMN IF NOT EXISTS duration_ms integer`);
    const rows = (await client.query<{ name: string; checksum: string | null }>('SELECT name, checksum FROM schema_migrations')).rows;
    const done = new Map(rows.map((r) => [r.name, r.checksum]));
    const byName = new Map(files.map((f) => [f.name, f]));
    // Applied before checksums existed: record today's file as the trusted copy.
    for (const [name, sum] of done) {
      const f = byName.get(name);
      if (f && sum === null) {
        if (!opts.dryRun) await client.query('UPDATE schema_migrations SET checksum = $2 WHERE name = $1 AND checksum IS NULL', [name, f.checksum]);
      } else if (f && sum !== f.checksum) {
        throw new Error(
          `Migration ${name} was changed after it was applied (checksum differs). Put the change in a new migration file and restore ${name}.`,
        );
      }
    }
    const todo = files.filter((f) => !done.has(f.name));
    const timeouts = `SET LOCAL lock_timeout = '${lockTimeout}'; SET LOCAL statement_timeout = '${statementTimeout}'`;
    if (opts.dryRun) {
      await client.query('BEGIN');
      try {
        await client.query(timeouts);
        for (const f of todo) {
          if (f.noTransaction) {
            pending.push({ name: f.name, rollback: f.rollback, noTransaction: true });
            log(`${f.name}: not tried (runs outside a transaction). Rollback: ${f.rollback || 'none written'}`);
            continue;
          }
          const t = Date.now();
          await client.query('SAVEPOINT m');
          try {
            await client.query(f.sql);
          } catch (e) {
            throw new Error(`Migration ${f.name} failed in the dry run: ${(e as Error).message}`);
          }
          const ms = Date.now() - t;
          pending.push({ name: f.name, rollback: f.rollback, noTransaction: false, ms });
          log(`${f.name}: ok in ${ms} ms. Rollback: ${f.rollback || 'none written'}`);
        }
      } finally {
        await client.query('ROLLBACK').catch(() => {});
      }
      return { applied, total: files.length, pending, dryRun: true };
    }
    for (const f of todo) {
      const t = Date.now();
      if (f.noTransaction) {
        try {
          await client.query(`SET lock_timeout = '${lockTimeout}'`);
          await client.query(`SET statement_timeout = '${statementTimeout}'`);
          await client.query(f.sql);
          await client.query('INSERT INTO schema_migrations(name, checksum, duration_ms) VALUES ($1, $2, $3)', [f.name, f.checksum, Date.now() - t]);
        } catch (e) {
          throw new Error(`Migration ${f.name} failed: ${(e as Error).message}`);
        } finally {
          await client.query('RESET lock_timeout; RESET statement_timeout').catch(() => {});
        }
      } else {
        await client.query('BEGIN');
        try {
          await client.query(timeouts);
          await client.query(f.sql);
          await client.query('INSERT INTO schema_migrations(name, checksum, duration_ms) VALUES ($1, $2, $3)', [f.name, f.checksum, Date.now() - t]);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${f.name} failed: ${(e as Error).message}`);
        }
      }
      applied.push(f.name);
      pending.push({ name: f.name, rollback: f.rollback, noTransaction: f.noTransaction, ms: Date.now() - t });
      log(`Applied ${f.name} in ${Date.now() - t} ms`);
    }
    // Roles used by the control center and support get access to tables added by any migration.
    const ensure = await client.query(`SELECT 1 FROM pg_proc WHERE proname = 'tableos_ensure_role_access'`);
    if (ensure.rowCount) await client.query('SELECT tableos_ensure_role_access()');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {});
    await client.end();
  }
  return { applied, total: files.length, pending, dryRun: false };
}

/** Applied, pending and changed files, for `db:migrate -- --status`. */
export async function migrationStatus(url = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL, dir = PG_MIGRATIONS) {
  if (!url) throw new Error('Set DATABASE_URL to the database owner connection string, then run again.');
  const files = readMigrations(dir);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const exists = await client.query(`SELECT to_regclass('schema_migrations') AS t`);
    const rows = exists.rows[0].t
      ? (await client.query(`SELECT * FROM schema_migrations`)).rows as { name: string; checksum?: string | null; applied_at: Date }[]
      : [];
    const done = new Map(rows.map((r) => [r.name, r]));
    return {
      applied: files.filter((f) => done.has(f.name)).map((f) => f.name),
      pending: files.filter((f) => !done.has(f.name)).map((f) => ({ name: f.name, rollback: f.rollback })),
      changed: files.filter((f) => done.get(f.name)?.checksum && done.get(f.name)!.checksum !== f.checksum).map((f) => f.name),
      unknown: rows.filter((r) => !files.some((f) => f.name === r.name)).map((r) => r.name),
      latest: files.filter((f) => done.has(f.name)).at(-1)?.name ?? null,
    };
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const run = args.includes('--status')
    ? migrationStatus().then((s) => {
        console.log(`Applied: ${s.applied.length}, latest ${s.latest ?? 'none'}`);
        for (const p of s.pending) console.log(`Pending: ${p.name} (rollback: ${p.rollback || 'none written'})`);
        for (const c of s.changed) console.log(`CHANGED after applying: ${c}`);
        for (const u of s.unknown) console.log(`Applied but no file here: ${u}`);
        if (s.changed.length) process.exitCode = 1;
      })
    : migrate(undefined, { dryRun: args.includes('--dry-run'), log: console.log }).then((r) => {
        if (r.dryRun) console.log(r.pending.length ? `Dry run: ${r.pending.length} pending, all rolled back. Nothing changed.` : 'Dry run: database is up to date.');
        else console.log(r.applied.length ? `Applied ${r.applied.join(', ')}` : 'Database is up to date.');
      });
  run.catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
