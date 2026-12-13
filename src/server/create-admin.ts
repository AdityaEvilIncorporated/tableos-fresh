import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sha256 } from '../db/seed-data.ts';

/**
 * Create an admin without a password and return a one-time setup link (valid 24 hours).
 * If the admin exists, a fresh link is issued. Pass `token` to choose the token (go-live does).
 */
export async function createAdmin(opts: { email: string; baseUrl: string; token?: string; databaseUrl?: string; now?: Date; role?: 'super_admin' | 'support' | 'agent' }) {
  const role = opts.role ?? 'super_admin';
  if (role !== 'super_admin' && role !== 'support' && role !== 'agent') throw new Error(`Role must be super_admin, support or agent, not "${String(role)}".`);
  const email = opts.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`"${opts.email}" is not an email address. Pass --email name@example.com.`);
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const now = opts.now ?? new Date();
  const client = new pg.Client({ connectionString: opts.databaseUrl ?? process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; role: string }>('SELECT id, role FROM "user" WHERE email = $1', [email]);
    let userId = existing.rows[0]?.id;
    if (userId && existing.rows[0].role !== 'admin') throw new Error(`${email} is a restaurant owner account. Use a different email for the admin.`);
    if (!userId) {
      userId = randomBytes(16).toString('hex');
      await client.query(`INSERT INTO "user"(id, name, email, "emailVerified", "twoFactorEnabled", role) VALUES ($1, $2, $3, true, false, 'admin')`, [
        userId, email.split('@')[0], email,
      ]);
    }
    await client.query(
      `INSERT INTO admin_accounts(user_id, role) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET role = $2, disabled_at = NULL, updated_at = now()`,
      [userId, role],
    );
    await client.query(`UPDATE admin_setup_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`, [userId, now]);
    await client.query(`INSERT INTO admin_setup_tokens(user_id, token_hash, expires_at) VALUES ($1, $2, $3)`, [
      userId, sha256(token), new Date(now.getTime() + 24 * 3600 * 1000),
    ]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
  const link = `${opts.baseUrl.replace(/\/+$/, '')}/admin/setup/${token}`;
  return { link, token, message: `Admin setup link: ${link} (valid 24 hours)` };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const email = arg('email') ?? process.env.ADMIN_EMAIL;
  if (!email) {
    console.error('Missing --email. Run: npm run admin:create -- --email you@example.com');
    process.exit(2);
  }
  const baseUrl = process.env.PUBLIC_BASE_URL ?? process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
  createAdmin({ email, baseUrl, token: arg('token') ?? process.env.ADMIN_SETUP_TOKEN, role: (arg('role') ?? 'super_admin') as 'super_admin' | 'support' | 'agent' })
    .then((r) => console.log(r.message))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
