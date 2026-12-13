import { CLOSED } from '../../services/tenant-lifecycle.ts';
import { createHash, randomBytes } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { can, refusal, type Permission, type StaffRole } from '../../core/permissions.ts';
import { AppError, conflict, forbidden, unauthorized } from '../../core/errors.ts';
import { hubContext } from '../../db/context.ts';
import { VIEW_ONLY } from '../../services/sync.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { READ_ONLY_MESSAGE, planState } from '../../services/plans.ts';
import type { AppEnv } from '../app.ts';

export const TERMINAL_COOKIE = 'tableos_terminal';
export const STAFF_COOKIE = 'tableos_staff';
export const STAFF_SESSION_HOURS = 12;

export interface PosContext {
  terminalId: string;
  restaurantId: string;
  restaurantName: string;
  restaurantStatus: 'active' | 'suspended' | 'draft' | 'archived' | 'deleted';
  /** Plan state: null = no plan (unlimited); read_only blocks new orders and bills. */
  planState: 'trial' | 'active' | 'grace' | 'read_only' | null;
  outletId: string;
  outletCode: string;
  outletName: string;
  /** Set when the outlet runs the Windows app; the browser POS is then view-only for operations. */
  hubTerminalId: string | null;
  /** How many outlets the restaurant has. */
  outletCount: number;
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
  const hub = hubContext();
  const db = getOwnerPool();
  const head = `SELECT t.id, t.restaurant_id, t.outlet_id, o.code, o.name AS outlet_name, o.hub_terminal_id, r.name AS restaurant_name, r.status, r.plan_state,
            (SELECT count(*) FROM outlets x WHERE x.restaurant_id = t.restaurant_id) AS outlet_count
       FROM terminals t JOIN outlets o ON o.id = t.outlet_id JOIN restaurants r ON r.id = t.restaurant_id`;
  let term;
  if (hub && c.req.header('x-tableos-local-key') === hub.localKey) {
    // The billing PC's own window: it is the hub terminal and needs no pairing.
    term = await db.query(`${head} WHERE t.kind = 'hub' AND t.revoked_at IS NULL ORDER BY t.created_at DESC LIMIT 1`);
  } else {
    const t = getCookie(c, TERMINAL_COOKIE);
    if (!t) return null;
    term = await db.query(`${head} WHERE t.token_hash = $1 AND t.revoked_at IS NULL`, [tokenHash(t)]);
  }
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
    // The cloud works the state out now (dates move); the hub uses what the cloud sent at the last sync.
    planState: hub ? (row.plan_state === 'read_only' ? 'read_only' : null) : await planState(db, row.restaurant_id, c.get('clock').now()),
    outletId: row.outlet_id,
    outletCode: row.code,
    outletName: row.outlet_name,
    hubTerminalId: row.hub_terminal_id ?? null,
    outletCount: Number(row.outlet_count ?? 1),
    staff,
  };
}

/** Requires a registered terminal (and, unless `terminalOnly`, a signed-in staff member with the permission). */
export function requirePos(perm?: Permission, opts: { terminalOnly?: boolean } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const pos = await resolvePos(c);
    if (!pos) {
      if (hubContext()) throw unauthorized(PAIRING_NEEDED, 'not_paired');
      throw unauthorized('This browser is not set up as a till. Sign in as the owner first.', 'no_terminal');
    }
    if (pos.restaurantStatus === 'archived' || pos.restaurantStatus === 'deleted') throw forbidden(CLOSED, 'restaurant_closed');
    const hub = hubContext();
    if (!pos.staff && hub && c.req.method === 'GET' && (!perm || perm === 'orders.take') && c.req.header('x-tableos-local-key') === hub.localKey) {
      // The billing PC's own window shows the floor and menu while nobody is signed in; any change still needs a PIN.
      const owner = await getOwnerPool().query(`SELECT id FROM staff WHERE outlet_id = $1 AND role = 'owner' AND deleted_at IS NULL LIMIT 1`, [pos.outletId]);
      if (owner.rows[0]) pos.staff = { id: owner.rows[0].id, name: 'Billing PC', role: 'waiter' };
    }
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

export const PAIRING_NEEDED = 'Enter the pairing code shown on the billing PC.';
export const ONLINE_ONLY = 'Menu changes are made in the browser POS while online.';

/** Orders, bills, shifts, stock and QR decisions: the outlet's Windows app is the only writer once it is connected. */
export const operational: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('pos')?.hubTerminalId && !hubContext()) throw conflict(VIEW_ONLY, 'view_only');
  await next();
};

/** New orders and bills stop when the plan is read only (view, reprint, payments and shift close still work). */
export const planWritable: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('pos')?.planState === 'read_only') throw new AppError(403, 'plan_read_only', READ_ONLY_MESSAGE);
  await next();
};

/** Menu, tables and staff are edited online in the browser POS, never in the Windows app. */
export const cloudOnly: MiddlewareHandler<AppEnv> = async (_c, next) => {
  if (hubContext()) throw conflict(ONLINE_ONLY, 'online_only');
  await next();
};
