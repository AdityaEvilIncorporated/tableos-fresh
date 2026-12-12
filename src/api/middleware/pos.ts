import { createHash, randomBytes } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { can, refusal, type Permission, type StaffRole } from '../../core/permissions.ts';
import { AppError, forbidden, unauthorized } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import type { AppEnv } from '../app.ts';

export const TERMINAL_COOKIE = 'tableos_terminal';
export const STAFF_COOKIE = 'tableos_staff';
export const STAFF_SESSION_HOURS = 12;

export interface PosContext {
  terminalId: string;
  restaurantId: string;
  restaurantName: string;
  restaurantStatus: 'active' | 'suspended';
  outletId: string;
  outletCode: string;
  outletName: string;
  staff: { id: string; name: string; role: StaffRole } | null;
}

export const newToken = () => randomBytes(32).toString('base64url');
export const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');

const secure = () => (process.env.BETTER_AUTH_URL ?? '').startsWith('https://');

export function setPosCookie(c: Context, name: string, value: string, maxAgeSeconds: number) {
  setCookie(c, name, value, { httpOnly: true, sameSite: 'Lax', path: '/', secure: secure(), maxAge: maxAgeSeconds });
}
export const clearPosCookie = (c: Context, name: string) => deleteCookie(c, name, { path: '/' });

/** Find the terminal and current staff member from the cookies (global lookup on the owner connection). */
export async function resolvePos(c: Context<AppEnv>): Promise<PosContext | null> {
  const t = getCookie(c, TERMINAL_COOKIE);
  if (!t) return null;
  const db = getOwnerPool();
  const term = await db.query(
    `SELECT t.id, t.restaurant_id, t.outlet_id, o.code, o.name AS outlet_name, r.name AS restaurant_name, r.status
       FROM terminals t JOIN outlets o ON o.id = t.outlet_id JOIN restaurants r ON r.id = t.restaurant_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL`,
    [tokenHash(t)],
  );
  const row = term.rows[0];
  if (!row) return null;
  let staff: PosContext['staff'] = null;
  const s = getCookie(c, STAFF_COOKIE);
  if (s) {
    const r = await db.query(
      `SELECT st.id, st.name, st.role FROM staff_sessions ss JOIN staff st ON st.id = ss.staff_id
        WHERE ss.token_hash = $1 AND ss.terminal_id = $2 AND ss.expires_at > $3 AND st.active AND st.deleted_at IS NULL`,
      // Session expiry follows the real clock, not the business clock (which tests may move).
      [tokenHash(s), row.id, new Date()],
    );
    staff = r.rows[0] ?? null;
  }
  return {
    terminalId: row.id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    restaurantStatus: row.status,
    outletId: row.outlet_id,
    outletCode: row.code,
    outletName: row.outlet_name,
    staff,
  };
}

/** Requires a registered terminal (and, unless `terminalOnly`, a signed-in staff member with the permission). */
export function requirePos(perm?: Permission, opts: { terminalOnly?: boolean } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const pos = await resolvePos(c);
    if (!pos) throw unauthorized('This browser is not set up as a till. Sign in as the owner first.', 'no_terminal');
    if (!opts.terminalOnly && !pos.staff) throw unauthorized('Enter your PIN to continue.', 'no_staff');
    if (perm && pos.staff && !can(pos.staff.role, perm)) throw forbidden(refusal(pos.staff.role, perm), 'permission_denied');
    c.set('pos', pos);
    await next();
  };
}

export function posOf(c: Context<AppEnv>): PosContext & { staff: NonNullable<PosContext['staff']> } {
  const pos = c.get('pos');
  if (!pos?.staff) throw new AppError(401, 'no_staff', 'Enter your PIN to continue.');
  return pos as PosContext & { staff: NonNullable<PosContext['staff']> };
}
