import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from 'pg';

const MIGRATION_LOCK_ID = 7719001;

export interface MigrateOptions {
  databaseUrl?: string;
  migrationsDir?: string;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) {
    return path.resolve(customDir);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'migrations/pg'),
    path.resolve(process.cwd(), 'src/db/migrations/pg'),
    path.resolve(process.cwd(), 'migrations/pg'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  return candidates[0];
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

async function connectOrCreateDatabase(databaseUrl: string): Promise<Client> {
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    return client;
  } catch (err: unknown) {
    await client.end().catch(() => {});
    const pgErr = err as { code?: string };
    if (pgErr?.code !== '3D000') {
      throw err;
    }

    const parsed = new URL(databaseUrl);
    const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (!dbName || !/^[a-zA-Z0-9_-]+$/.test(dbName)) {
      throw new Error(`Invalid database name in DATABASE_URL: "${dbName}"`);
    }

    const adminUrl = new URL(databaseUrl);
    adminUrl.pathname = '/postgres';

    const adminClient = new Client({ connectionString: adminUrl.toString() });
    await adminClient.connect();
    try {
      await adminClient.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
    } catch (createErr: unknown) {
      const ce = createErr as { code?: string };
      // 42P04 = duplicate_database (race with another migrator)
      if (ce?.code !== '42P04') {
        throw createErr;
      }
    } finally {
      await adminClient.end();
    }

    const retryClient = new Client({ connectionString: databaseUrl });
    await retryClient.connect();
    return retryClient;
  }
}

export async function migrate(options: MigrateOptions = {}): Promise<MigrateResult> {
  const databaseUrl =
    options.databaseUrl ?? process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to run migrations.');
  }

  const migrationsDir = resolveMigrationsDir(options.migrationsDir);
  if (!existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const client = await connectOrCreateDatabase(databaseUrl);
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existingRes = await client.query<{ name: string }>(
      'SELECT name FROM schema_migrations ORDER BY name ASC',
    );
    const appliedSet = new Set(existingRes.rows.map((r) => r.name));
    const alreadyApplied: string[] = [];
    const applied: string[] = [];

    for (const file of files) {
      if (appliedSet.has(file)) {
        alreadyApplied.push(file);
        continue;
      }

      const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        if (sql.trim().length > 0) {
          await client.query(sql);
        }
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }

    return { applied, alreadyApplied };
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    }
    await client.end().catch(() => {});
  }
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  migrate()
    .then((res) => {
      if (res.applied.length > 0) {
        console.log(`Applied ${res.applied.length} migration(s): ${res.applied.join(', ')}`);
      } else {
        console.log('Database is up to date.');
      }
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
