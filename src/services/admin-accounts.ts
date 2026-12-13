import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { sha256 } from '../db/seed-data.ts';
import type { AdminActor } from './admin-audit.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export type AdminRole = 'super_admin' | 'support' | 'agent';
export const ADMIN_ROLES: AdminRole[] = ['super_admin', 'support', 'agent'];
export const ROLE_NAMES: Record<AdminRole, string> = { super_admin: 'Super admin', support: 'Support', agent: 'Onboarding agent' };
export const SETUP_HOURS = 24;

export const SUPER_ONLY = 'Only super admins can do this. Ask a super admin.';
export const ADMIN_DISABLED = 'This admin account is turned off. Ask a super admin to turn it on.';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Role and state of an admin user. Admins created before roles existed have no row and are super admins. */
export async function adminAccess(db: Db, userId: string): Promise<{ role: AdminRole; disabled: boolean }> {
  const r = await db.query(`SELECT role, disabled_at FROM admin_accounts WHERE user_id = $1`, [userId]);
  if (!r.rowCount) return { role: 'super_admin', disabled: false };
  return { role: r.rows[0].role, disabled: Boolean(r.rows[0].disabled_at) };
}

/** Whether this email belongs to a turned-off admin (checked at sign-in). */
export async function disabledAdminEmail(db: Db, email: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM "user" u JOIN admin_accounts a ON a.user_id = u.id WHERE lower(u.email) = lower($1) AND u.role = 'admin' AND a.disabled_at IS NOT NULL`,
    [email],
  );
  return Boolean(r.rowCount);
}

export interface AdminView {
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  roleName: string;
  disabled: boolean;
  twoStepReady: boolean;
  lastSignInAt: string | null;
  createdAt: string;
}

const SELECT = `
  SELECT u.id, u.email, u.name, u."createdAt" AS created_at, coalesce(u."twoFactorEnabled", false) AS two_step,
         coalesce(a.role, 'super_admin') AS role, a.disabled_at,
         (SELECT max(s."createdAt") FROM session s WHERE s."userId" = u.id) AS last_sign_in
    FROM "user" u LEFT JOIN admin_accounts a ON a.user_id = u.id
   WHERE u.role = 'admin'`;

function view(row: Record<string, any>): AdminView {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    roleName: ROLE_NAMES[row.role as AdminRole],
    disabled: Boolean(row.disabled_at),
    twoStepReady: Boolean(row.two_step),
    lastSignInAt: row.last_sign_in ? new Date(row.last_sign_in).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listAdmins(db: Db): Promise<AdminView[]> {
  return (await db.query(`${SELECT} ORDER BY lower(u.email)`)).rows.map(view);
}

export async function getAdmin(db: Db, id: string): Promise<AdminView> {
  const r = await db.query(`${SELECT} AND u.id = $1`, [id]);
  if (!r.rowCount) throw notFound('This admin does not exist. Go back to the admin list and open it again.');
  return view(r.rows[0]);
}

function checkRole(v: unknown): AdminRole {
  if (typeof v !== 'string' || !ADMIN_ROLES.includes(v as AdminRole)) throw invalid({ role: 'Choose Super admin, Support or Onboarding agent.' });
  return v as AdminRole;
}

/** A one-time setup link (24 hours) where the admin sets a password and the authenticator app. */
export async function issueSetupLink(db: Db, userId: string, baseUrl: string, now: Date, token = randomBytes(24).toString('base64url')) {
  await db.query(`UPDATE admin_setup_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`, [userId, now]);
  await db.query(`INSERT INTO admin_setup_tokens(user_id, token_hash, expires_at) VALUES ($1, $2, $3)`, [
    userId, sha256(token), new Date(now.getTime() + SETUP_HOURS * 3600_000),
  ]);
  return { link: `${baseUrl.replace(/\/+$/, '')}/admin/setup/${token}`, token, expiresAt: new Date(now.getTime() + SETUP_HOURS * 3600_000).toISOString() };
}

export async function createAdminAccount(db: Db, body: Record<string, unknown>, actor: AdminActor | null, baseUrl: string, now: Date) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : email.split('@')[0];
  const fields: Record<string, string> = {};
  if (!EMAIL.test(email) || email.length > 200) fields.email = 'Enter a valid email address.';
  if (name.length > 80) fields.name = 'Enter a name of up to 80 characters.';
  let role: AdminRole = 'super_admin';
  try {
    role = checkRole(body.role ?? 'super_admin');
  } catch {
    fields.role = 'Choose Super admin, Support or Onboarding agent.';
  }
  if (Object.keys(fields).length) throw invalid(fields);
  const existing = await db.query(`SELECT id, role FROM "user" WHERE lower(email) = $1`, [email]);
  if (existing.rowCount) {
    throw conflict(
      existing.rows[0].role === 'admin' ? 'This email is already an admin. Find it in the list.' : 'This email belongs to a restaurant owner. Use a different email for the admin.',
      'email_taken',
    );
  }
  const id = randomBytes(16).toString('hex');
  await db.query(`INSERT INTO "user"(id, name, email, "emailVerified", "twoFactorEnabled", role) VALUES ($1, $2, $3, true, false, 'admin')`, [id, name, email]);
  await db.query(`INSERT INTO admin_accounts(user_id, role, created_by) VALUES ($1, $2, $3)`, [id, role, actor?.id ?? null]);
  const setup = await issueSetupLink(db, id, baseUrl, now);
  return { admin: await getAdmin(db, id), setup };
}

async function activeSuperAdmins(db: Db): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM "user" u LEFT JOIN admin_accounts a ON a.user_id = u.id
      WHERE u.role = 'admin' AND coalesce(a.role, 'super_admin') = 'super_admin' AND a.disabled_at IS NULL`,
  );
  return r.rows[0].n;
}

/** Change role or turn an admin off/on. Turning off signs the admin out everywhere. */
export async function updateAdminAccount(db: Db, id: string, body: Record<string, unknown>, actor: AdminActor) {
  const before = await getAdmin(db, id);
  const role = body.role === undefined ? before.role : checkRole(body.role);
  if (body.disabled !== undefined && typeof body.disabled !== 'boolean') throw invalid({ disabled: 'Choose on or off.' });
  const disabled = body.disabled === undefined ? before.disabled : (body.disabled as boolean);
  if (id === actor.id && (role !== before.role || disabled)) {
    throw conflict('You cannot change your own role or turn off your own account. Ask another super admin.', 'self_change');
  }
  const losesSuper = before.role === 'super_admin' && !before.disabled && (role !== 'super_admin' || disabled);
  if (losesSuper && (await activeSuperAdmins(db)) <= 1) {
    throw conflict('This is the last active super admin. Make another admin a super admin first.', 'last_super_admin');
  }
  await db.query(
    `INSERT INTO admin_accounts(user_id, role, disabled_at) VALUES ($1, $2, CASE WHEN $3 THEN now() END)
     ON CONFLICT (user_id) DO UPDATE SET role = $2,
       disabled_at = CASE WHEN $3 THEN coalesce(admin_accounts.disabled_at, now()) ELSE NULL END, updated_at = now()`,
    [id, role, disabled],
  );
  if (disabled) await db.query(`DELETE FROM session WHERE "userId" = $1`, [id]);
  const after = await getAdmin(db, id);
  const changes: string[] = [];
  if (before.role !== after.role) changes.push(`role ${before.roleName} → ${after.roleName}`);
  if (before.disabled !== after.disabled) changes.push(after.disabled ? 'turned off' : 'turned on');
  return { before, admin: after, changes };
}
