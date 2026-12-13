import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { AppError, conflict, forbidden, invalid, unauthorized } from '../../core/errors.ts';
import { ROLE_PERMISSIONS } from '../../core/permissions.ts';
import { hubContext } from '../../db/context.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { withTenant } from '../../db/tenant.ts';
import { getAuth } from '../../server/auth.ts';
import { SUSPENDED_SIGN_IN } from '../../services/restaurants.ts';
import { checkPin } from '../../services/staff.ts';
import { READ_ONLY_MESSAGE, assertWithinLimit, subscriptionOf } from '../../services/plans.ts';
import type { AppEnv } from '../app.ts';
import {
  PAIRING_NEEDED, STAFF_COOKIE, STAFF_SESSION_HOURS, TERMINAL_COOKIE, clearPosCookie, newToken, posOf, requirePos, resolvePos, setPosCookie, tokenHash, type PosContext,
} from '../middleware/pos.ts';
import { posFeatures } from '../middleware/features.ts';
import { createRequest, featureList, myRequests } from '../../services/features.ts';
import { featureStatus } from '../../shared/entitlements.ts';

export async function sessionUser(headers: Headers) {
  const s = await getAuth().api.getSession({ headers });
  return s?.user as { id: string; email: string; name: string; role: 'admin' | 'owner' } | undefined;
}

/**
 * The owner's restaurant, outlet and owner staff record: the given outlet, or the first outlet of
 * the first active restaurant the account belongs to.
 */
export async function ownerHome(userId: string, outletId?: string) {
  const r = await getOwnerPool().query(
    `SELECT r.id AS restaurant_id, r.name AS restaurant_name, r.status, o.id AS outlet_id, o.code, o.name AS outlet_name,
            s.id AS staff_id, s.name AS staff_name
       FROM restaurant_members m JOIN restaurants r ON r.id = m.restaurant_id JOIN outlets o ON o.restaurant_id = r.id
       LEFT JOIN staff s ON s.outlet_id = o.id AND s.user_id = m.user_id AND s.role = 'owner' AND s.deleted_at IS NULL
      WHERE m.user_id = $1 AND ($2::uuid IS NULL OR o.id = $2::uuid)
      ORDER BY (r.status = 'active') DESC, m.created_at, o.created_at LIMIT 1`,
    [userId, outletId ?? null],
  );
  return r.rows[0] as
    | { restaurant_id: string; restaurant_name: string; status: string; outlet_id: string; code: string; outlet_name: string; staff_id: string | null; staff_name: string | null }
    | undefined;
}

/** Every outlet the owner account can open a till at (active restaurants, with an owner record there). */
export async function ownerOutlets(userId: string) {
  const r = await getOwnerPool().query(
    `SELECT o.id, o.code, o.name, r.id AS restaurant_id, r.name AS restaurant_name
       FROM restaurant_members m JOIN restaurants r ON r.id = m.restaurant_id JOIN outlets o ON o.restaurant_id = r.id
      WHERE m.user_id = $1 AND r.status = 'active'
        AND EXISTS (SELECT 1 FROM staff s WHERE s.outlet_id = o.id AND s.user_id = m.user_id AND s.role = 'owner' AND s.deleted_at IS NULL)
      ORDER BY lower(r.name), o.created_at, o.code`,
    [userId],
  );
  return r.rows.map((o) => ({ id: o.id as string, code: o.code as string, name: o.name as string, restaurantId: o.restaurant_id as string, restaurantName: o.restaurant_name as string }));
}

function startStaffSession(c: Parameters<typeof setPosCookie>[0], db: { query: (q: string, v: unknown[]) => Promise<unknown> }, p: { restaurantId: string; outletId: string; terminalId: string; staffId: string; now: Date }) {
  const token = newToken();
  setPosCookie(c, STAFF_COOKIE, token, STAFF_SESSION_HOURS * 3600);
  return db.query(
    `INSERT INTO staff_sessions(restaurant_id, outlet_id, terminal_id, staff_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [p.restaurantId, p.outletId, p.terminalId, p.staffId, tokenHash(token), new Date(Date.now() + STAFF_SESSION_HOURS * 3600_000)],
  );
}

export function meBody(pos: PosContext) {
  return {
    kind: 'staff' as const,
    role: pos.staff?.role ?? null,
    staff: pos.staff,
    restaurant: { id: pos.restaurantId, name: pos.restaurantName, status: pos.restaurantStatus },
    outlet: { id: pos.outletId, code: pos.outletCode, name: pos.outletName, windowsApp: Boolean(pos.hubTerminalId) },
    outletCount: pos.outletCount,
    terminal: { id: pos.terminalId },
    app: hubContext() ? ('hub' as const) : ('cloud' as const),
    permissions: pos.staff ? ROLE_PERMISSIONS[pos.staff.role] : [],
  };
}

export function posRoutes() {
  const r = new Hono<AppEnv>();

  /** Register this browser as a till for the signed-in owner's outlet; the owner becomes the current user. */
  r.post('/pos/terminals', async (c) => {
    const user = await sessionUser(c.req.raw.headers);
    if (!user) throw unauthorized('Sign in as the restaurant owner to set up this till.', 'not_signed_in');
    if (user.role !== 'owner') throw forbidden('Only a restaurant owner can set up a till.', 'not_owner');
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; outletId?: unknown };
    let outletId: string | undefined;
    if (body.outletId !== undefined) {
      const mine = await ownerOutlets(user.id);
      if (!mine.some((o) => o.id === body.outletId)) throw invalid({ outletId: 'Choose one of your outlets.' }, 'Choose one of your outlets.');
      outletId = body.outletId as string;
    }
    const home = await ownerHome(user.id, outletId);
    if (!home?.staff_id) throw forbidden('Your account is not linked to a restaurant yet. Ask TableOS support.', 'no_restaurant');
    if (home.status !== 'active' && home.status !== 'draft') throw new AppError(409, 'restaurant_suspended', SUSPENDED_SIGN_IN);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 40) : 'Browser';
    const now = c.get('clock').now();
    await assertWithinLimit(getOwnerPool(), home.restaurant_id, 'tills', now);
    const token = newToken();
    const tenant = { restaurantId: home.restaurant_id, outletId: home.outlet_id };
    const terminalId = await withTenant(tenant, async (db) => {
      const t = await db.query(
        `INSERT INTO terminals(restaurant_id, outlet_id, kind, name, token_hash, last_seen_at) VALUES ($1, $2, 'browser', $3, $4, $5) RETURNING id`,
        [home.restaurant_id, home.outlet_id, name, tokenHash(token), now],
      );
      await startStaffSession(c, db, { ...tenant, terminalId: t.rows[0].id, staffId: home.staff_id!, now });
      return t.rows[0].id as string;
    });
    setPosCookie(c, TERMINAL_COOKIE, token, 365 * 24 * 3600);
    return c.json(
      {
        terminal: { id: terminalId, name },
        outlet: { id: home.outlet_id, code: home.code, name: home.outlet_name },
        staff: { id: home.staff_id, name: home.staff_name, role: 'owner' },
        message: 'This browser is set up as a till.',
      },
      201,
    );
  });

  /** The restaurant's plan for the POS banner (null = no plan, nothing to show). */
  r.get('/plan', requirePos(undefined, { terminalOnly: true }), async (c) => {
    const pos = c.get('pos')!;
    c.header('cache-control', 'no-store');
    if (hubContext()) {
      // The Windows app knows only the state the cloud sent at the last sync.
      const ro = pos.planState === 'read_only';
      return c.json({ plan: null, status: ro ? 'read_only' : null, banner: ro ? { kind: 'error', text: READ_ONLY_MESSAGE } : null });
    }
    const sub = await subscriptionOf(getOwnerPool(), pos.restaurantId, c.get('clock').now());
    c.header('cache-control', 'no-store');
    if (!sub) return c.json({ plan: null, status: null, banner: null });
    return c.json({ plan: { id: sub.plan.id, name: sub.plan.name }, status: sub.status, trialEndsAt: sub.trialEndsAt, currentPeriodEnd: sub.currentPeriodEnd, banner: sub.banner });
  });

  /**
   * Features of this till's outlet for the screens: key, on, reason and a plain message for what is off.
   * On the Windows app they come from the signed entitlement snapshot, with its state and banner.
   */
  r.get('/features', requirePos(undefined, { terminalOnly: true }), async (c) => {
    c.header('cache-control', 'no-store');
    const hub = hubContext();
    if (hub) {
      const e = hub.features(c.get('clock').now());
      return c.json({ features: featureList(e.resolved), source: 'hub', snapshot: featureStatus(e), banner: e.banner });
    }
    return c.json({ features: featureList(await posFeatures(c)), source: 'cloud', snapshot: null, banner: null });
  });

  /** The owner asks TableOS for a feature (switches stay with TableOS staff). Cloud only. */
  r.get('/features/requests', requirePos(), async (c) => {
    const p = posOf(c);
    if (p.staff.role !== 'owner') throw forbidden('Only the owner can see feature requests.', 'permission_denied');
    if (hubContext()) return c.json({ requests: [] });
    return c.json({ requests: await withTenant({ restaurantId: p.restaurantId }, (db) => myRequests(db, p.restaurantId)) });
  });
  r.post('/features/requests', requirePos(), async (c) => {
    const p = posOf(c);
    if (p.staff.role !== 'owner') throw forbidden('Only the owner can ask for a feature.', 'permission_denied');
    if (hubContext()) throw conflict('Ask for features in the browser POS while online.', 'online_only');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const request = await withTenant({ restaurantId: p.restaurantId, outletId: p.outletId }, (db) =>
      createRequest(db, { restaurantId: p.restaurantId, outletId: p.outletId }, p.staff.name, body, c.get('clock').now()),
    );
    return c.json({ request, message: `Request sent. TableOS support will call you about ${request.featureName}.` }, 201);
  });

  /** Outlets the signed-in owner can open a till at, for the choice after sign-in. */
  r.get('/pos/owner-outlets', async (c) => {
    const user = await sessionUser(c.req.raw.headers);
    if (!user) throw unauthorized('Sign in as the restaurant owner to continue.', 'not_signed_in');
    if (user.role !== 'owner') throw forbidden('Only a restaurant owner can set up a till.', 'not_owner');
    return c.json({ outlets: await ownerOutlets(user.id) });
  });

  r.post('/pos/switch-user', requirePos(undefined, { terminalOnly: true }), async (c) => {
    const pos = c.get('pos')!;
    const body = (await c.req.json().catch(() => ({}))) as { pin?: unknown };
    const now = c.get('clock').now();
    const tenant = { restaurantId: pos.restaurantId, outletId: pos.outletId };
    const result = await withTenant(tenant, async (db) => {
      const res = await checkPin(db, pos.terminalId, pos.outletId, body.pin, now);
      if (res.ok) {
        const old = getCookie(c, STAFF_COOKIE);
        if (old) await db.query('DELETE FROM staff_sessions WHERE token_hash = $1', [tokenHash(old)]);
        await startStaffSession(c, db, { ...tenant, terminalId: pos.terminalId, staffId: res.staff.id, now });
      }
      return res;
    });
    if (!result.ok) throw result.error;
    return c.json({ staff: result.staff, permissions: ROLE_PERMISSIONS[result.staff.role], message: `Signed in as ${result.staff.name}.` });
  });

  r.post('/pos/sign-out-user', requirePos(undefined, { terminalOnly: true }), async (c) => {
    const pos = c.get('pos')!;
    const s = getCookie(c, STAFF_COOKIE);
    if (s) await withTenant({ restaurantId: pos.restaurantId }, (db) => db.query('DELETE FROM staff_sessions WHERE token_hash = $1', [tokenHash(s)]));
    clearPosCookie(c, STAFF_COOKIE);
    return c.json({ message: 'Signed out. Enter a PIN to continue.' });
  });

  r.get('/me', async (c) => {
    const pos = await resolvePos(c);
    if (pos?.staff) return c.json(meBody(pos));
    if (hubContext()) throw unauthorized(pos ? 'Enter your PIN to continue.' : PAIRING_NEEDED, pos ? 'no_staff' : 'not_paired');
    const user = await sessionUser(c.req.raw.headers);
    if (!user) {
      if (pos) throw new AppError(401, 'no_staff', 'Enter your PIN to continue.');
      throw unauthorized('Sign in to continue.', 'not_signed_in');
    }
    const home = user.role === 'owner' ? await ownerHome(user.id) : undefined;
    return c.json({
      kind: 'user',
      role: user.role,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
      restaurant: home ? { id: home.restaurant_id, name: home.restaurant_name, status: home.status } : null,
      outlet: home ? { id: home.outlet_id, code: home.code, name: home.outlet_name } : null,
      terminal: pos ? { id: pos.terminalId } : null,
      permissions: [],
    });
  });

  return r;
}
