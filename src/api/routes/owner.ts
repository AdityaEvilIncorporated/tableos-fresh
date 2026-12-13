import { Hono, type MiddlewareHandler } from 'hono';
import { AppError, badRequest, conflict, forbidden, invalid } from '../../core/errors.ts';
import { Limiter } from '../../core/limiter.ts';
import { ROLE_PERMISSIONS } from '../../core/permissions.ts';
import { hubContext } from '../../db/context.ts';
import { asAdmin, withTenant } from '../../db/tenant.ts';
import { recordAudit } from '../../services/audit.ts';
import {
  OUTLET_SUSPENDED, SWITCH_HUB, SWITCH_NOT_ALLOWED, SWITCH_ROLES, chainReport, compareOutlets, copyMenu, moveTerminal, ownerOverview,
  pickOutlets, restaurantOutlets, shareMenu, staffForSwitch, switchableOutlets,
} from '../../services/outlets.ts';
import { parseRange } from '../../services/reports.ts';
import { checkPin } from '../../services/staff.ts';
import type { AppEnv } from '../app.ts';
import { STAFF_COOKIE, STAFF_SESSION_HOURS, cloudOnly, newToken, posOf, requirePos, setPosCookie, tokenHash } from '../middleware/pos.ts';
import { requireFeature } from '../middleware/features.ts';

export const OWNER_ONLY = 'Only the owner can see all outlets together.';

/** The restaurant's owner at a till (staff role owner); everything here spans the restaurant's outlets. */
export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  const pos = c.get('pos');
  if (pos?.staff?.role !== 'owner') throw forbidden(OWNER_ONLY, 'permission_denied');
  await next();
};

/** Menu copies and sharing rewrite many rows: 10 a minute per restaurant is plenty for a person. */
export const menuBulkLimit = new Limiter(10, 60_000);
export const MENU_BULK_LIMIT = 'Too many menu copies in a minute. Wait a minute, then try again.';

const json = async (c: { req: { json: () => Promise<unknown> } }) => {
  const b = await c.req.json();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** Outlet switcher, owner dashboard and reports across outlets, copy and share menus. */
export function ownerRoutes() {
  const r = new Hono<AppEnv>();
  const anyone = requirePos();

  /** Outlets this till can move to (owners and managers; empty for others). */
  r.get('/pos/outlets', anyone, async (c) => {
    const p = posOf(c);
    const outlets = hubContext() ? [] : await asAdmin((db) => switchableOutlets(db, p));
    return c.json({ outlets, canSwitch: outlets.length > 1 });
  });

  /** Move this browser till to another outlet. Needs the PIN of an owner or manager there. */
  r.post('/pos/switch-outlet', anyone, requireFeature('multiple_outlets'), async (c) => {
    const p = posOf(c);
    if (hubContext()) throw conflict(SWITCH_HUB, 'hub_till');
    if (!(SWITCH_ROLES as readonly string[]).includes(p.staff.role)) throw forbidden(SWITCH_NOT_ALLOWED, 'permission_denied');
    const b = await json(c);
    const now = c.get('clock').now();
    const done = await asAdmin(async (db) => {
      const kind = (await db.query(`SELECT kind FROM terminals WHERE id = $1`, [p.terminalId])).rows[0]?.kind;
      if (kind !== 'browser') throw conflict(SWITCH_HUB, 'hub_till');
      const outlets = await switchableOutlets(db, p);
      const target = outlets.find((o) => o.id === b.outletId);
      if (!target) throw invalid({ outletId: 'Choose one of your outlets.' }, 'Choose one of your outlets.');
      if (target.current) throw conflict(`This till is already at ${target.name}.`, 'same_outlet');
      const rest = await db.query(`SELECT status FROM restaurants WHERE id = $1`, [target.restaurantId]);
      if (rest.rows[0]?.status !== 'active') throw conflict(OUTLET_SUSPENDED, 'restaurant_suspended');
      let staff;
      try {
        staff = await staffForSwitch(db, p, target, String(b.pin ?? ''), async (outletId) => {
          const res = await checkPin(db, p.terminalId, outletId, b.pin, now);
          return res.ok ? { ok: true as const, staff: res.staff } : { ok: false as const, error: res.error };
        });
      } catch (e) {
        return { error: e as Error };
      }
      await moveTerminal(db, p.terminalId, target);
      const token = newToken();
      await db.query(
        `INSERT INTO staff_sessions(restaurant_id, outlet_id, terminal_id, staff_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [target.restaurantId, target.id, p.terminalId, staff!.id, tokenHash(token), new Date(Date.now() + STAFF_SESSION_HOURS * 3600_000)],
      );
      const line = `Till moved from ${p.outletCode} · ${p.outletName} to ${target.code} · ${target.name}.`;
      await recordAudit(db, { restaurantId: p.restaurantId, outletId: p.outletId, staffId: p.staff.id, action: 'till.moved_out', entity: 'terminal', entityId: p.terminalId, summary: line, at: now });
      await recordAudit(db, { restaurantId: target.restaurantId, outletId: target.id, staffId: staff!.id, action: 'till.moved_in', entity: 'terminal', entityId: p.terminalId, summary: line, at: now });
      return { target, staff: staff!, token };
    });
    // A wrong PIN still counts towards the lockout, so its count is saved before the refusal goes out.
    if ('error' in done) throw done.error;
    setPosCookie(c, STAFF_COOKIE, done.token, STAFF_SESSION_HOURS * 3600);
    return c.json({
      outlet: { id: done.target.id, code: done.target.code, name: done.target.name, restaurantId: done.target.restaurantId },
      staff: done.staff,
      permissions: ROLE_PERMISSIONS[done.staff.role as keyof typeof ROLE_PERMISSIONS],
      message: `This till is now at ${done.target.name}. Signed in as ${done.staff.name}.`,
    });
  });

  // ---------- owner across outlets ----------
  const owner = [requirePos('reports.view'), requireOwner] as const;

  r.get('/owner/overview', ...owner, async (c) => {
    const p = posOf(c);
    const out = await withTenant({ restaurantId: p.restaurantId }, (db) => ownerOverview(db, p.restaurantId, c.get('clock').now()));
    return c.json({ restaurant: { id: p.restaurantId, name: p.restaurantName }, ...out });
  });

  async function scope(c: Parameters<typeof posOf>[0]) {
    const p = posOf(c);
    const range = parseRange({ from: c.req.query('from'), to: c.req.query('to') }, c.get('clock').now());
    return { p, range };
  }

  r.get('/owner/reports', ...owner, requireFeature('full_reports'), async (c) => {
    const { p, range } = await scope(c);
    const out = await withTenant({ restaurantId: p.restaurantId }, async (db) => {
      const rest = (await db.query(`SELECT id, name, gstin FROM restaurants WHERE id = $1`, [p.restaurantId])).rows[0];
      const outlets = pickOutlets(await restaurantOutlets(db, p.restaurantId), c.req.query('outlets'));
      return chainReport(db, rest, outlets, range.from, range.to);
    });
    return c.json(out);
  });

  r.get('/owner/reports/compare', ...owner, requireFeature('full_reports'), requireFeature('multiple_outlets'), async (c) => {
    const { p, range } = await scope(c);
    const out = await withTenant({ restaurantId: p.restaurantId }, async (db) => {
      const outlets = pickOutlets(await restaurantOutlets(db, p.restaurantId), c.req.query('outlets'));
      return compareOutlets(db, outlets, range.from, range.to);
    });
    return c.json(out);
  });

  const limited: MiddlewareHandler<AppEnv> = async (c, next) => {
    const key = posOf(c).restaurantId;
    if (menuBulkLimit.blocked(key)) throw new AppError(429, 'too_many_requests', MENU_BULK_LIMIT);
    menuBulkLimit.hit(key);
    await next();
  };

  r.post('/owner/menu/copy', requirePos('menu.manage'), requireOwner, requireFeature('multiple_outlets'), cloudOnly, limited, async (c) => {
    const p = posOf(c);
    const b = await json(c);
    const now = c.get('clock').now();
    const out = await withTenant({ restaurantId: p.restaurantId }, async (db) => {
      const res = await copyMenu(db, p.restaurantId, b);
      await recordAudit(db, {
        restaurantId: p.restaurantId, outletId: res.to.id, staffId: p.staff.id, action: 'menu.copied', entity: 'menu', summary: res.message,
        details: { from: res.from.code, to: res.to.code, items: res.items, skipped: res.skipped.slice(0, 50) }, at: now,
      });
      return res;
    });
    return c.json(out);
  });

  r.post('/owner/menu/share', requirePos('menu.manage'), requireOwner, requireFeature('multiple_outlets'), cloudOnly, limited, async (c) => {
    const p = posOf(c);
    const b = await json(c);
    const now = c.get('clock').now();
    const out = await withTenant({ restaurantId: p.restaurantId }, async (db) => {
      const res = await shareMenu(db, p.restaurantId, b);
      await recordAudit(db, {
        restaurantId: p.restaurantId, outletId: res.outlet.id, staffId: p.staff.id, action: 'menu.shared', entity: 'menu', summary: res.message,
        details: { items: res.items, categories: res.categories }, at: now,
      });
      return res;
    });
    return c.json(out);
  });

  return r;
}
