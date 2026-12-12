import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createAdmin } from '../server/create-admin.ts';
import { migrate } from './migrate.ts';

/**
 * Run by the go-live migration job in Cloud Run:
 * 1. apply migrations as the owner (DATABASE_URL);
 * 2. let the app role log in with the password from APP_DATABASE_URL;
 * 3. if ADMIN_EMAIL and ADMIN_SETUP_TOKEN are set, create the first admin.
 */
export async function deploySetup(env = process.env) {
  await migrate(env.DATABASE_URL);
  if (env.APP_DATABASE_URL) {
    const app = new URL(env.APP_DATABASE_URL);
    if (decodeURIComponent(app.username) !== 'tableos_app') throw new Error('APP_DATABASE_URL must use the user tableos_app.');
    const c = new pg.Client({ connectionString: env.DATABASE_URL });
    await c.connect();
    try {
      const pw = decodeURIComponent(app.password).replace(/'/g, "''");
      await c.query(`ALTER ROLE tableos_app WITH LOGIN PASSWORD '${pw}'`);
    } finally {
      await c.end();
    }
  }
  if (env.ADMIN_EMAIL && env.ADMIN_SETUP_TOKEN) {
    const r = await createAdmin({ email: env.ADMIN_EMAIL, token: env.ADMIN_SETUP_TOKEN, baseUrl: env.PUBLIC_BASE_URL ?? '' });
    console.log(`Admin ${env.ADMIN_EMAIL} ready; setup token issued (link printed by go-live).`);
    return r;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  deploySetup()
    .then(() => console.log('Deploy setup complete.'))
    .catch((e) => {
      console.error(`Deploy setup failed: ${e.message}`);
      process.exit(1);
    });
}
