import { Client } from 'pg';
import { migrate } from '../db/migrate.ts';

const DEFAULT_TEMPLATE_DB = 'tableos_test_template';

export async function setup(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL;
  if (!databaseUrl) {
    return;
  }

  // Ensure the primary test database exists (when permitted) and is migrated.
  await migrate({ databaseUrl });

  // Check whether the current DB role is allowed to create a template database.
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  let canCreateDb = false;
  try {
    const res = await client.query<{ can_create_db: boolean }>(
      'SELECT (rolsuper OR rolcreatedb) AS can_create_db FROM pg_roles WHERE rolname = current_user',
    );
    canCreateDb = Boolean(res.rows[0]?.can_create_db);
  } finally {
    await client.end().catch(() => {});
  }

  if (!canCreateDb) {
    return;
  }

  const templateDbName = process.env.TABLEOS_TEMPLATE_DB ?? DEFAULT_TEMPLATE_DB;
  const templateUrl = new URL(databaseUrl);
  templateUrl.pathname = `/${templateDbName}`;

  await migrate({ databaseUrl: templateUrl.toString() });
  process.env.TABLEOS_TEMPLATE_DB = templateDbName;
  process.env.TABLEOS_TEMPLATE_DATABASE_URL = templateUrl.toString();
}
