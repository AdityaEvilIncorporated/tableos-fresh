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

const LOCK = 4_271_001;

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

/** Apply every pending migration once, in name order, each in its own transaction. */
export async function migrate(url = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL, dir = PG_MIGRATIONS) {
  if (!url) throw new Error('Set DATABASE_URL to the database owner connection string, then run again.');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await connect(url);
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(path.join(dir, f), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        applied.push(f);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    await client.end();
  }
  return { applied, total: files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate()
    .then((r) => console.log(r.applied.length ? `Applied ${r.applied.join(', ')}` : 'Database is up to date.'))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
