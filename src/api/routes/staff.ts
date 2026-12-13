import { Hono, type Context } from 'hono';
import { withTenant } from '../../db/tenant.ts';
import { invalid } from '../../core/errors.ts';
import { bulkStaff, parseStaffLines, pinSlip } from '../../services/bulk-setup.ts';
import { createStaff, listStaff, updateStaff } from '../../services/staff.ts';
import type { AppEnv } from '../app.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { assertWithinLimit } from '../../services/plans.ts';
import { cloudOnly, posOf, requirePos } from '../middleware/pos.ts';
import { assertFeature, guardedInHandler, requireFeature } from '../middleware/features.ts';

/** Staff management: owner only (staff.manage). */
export function staffRoutes() {
  const r = new Hono<AppEnv>();
  r.use('*', requirePos('staff.manage'));
  guardedInHandler('staff_roles');
  /** Waiter and kitchen accounts need Staff roles (kitchen also needs the kitchen screen); owner, manager and cashier always work. */
  const roles = async (c: Context<AppEnv>, list: unknown[]) => {
    if (list.some((x) => x === 'waiter' || x === 'kitchen')) await assertFeature(c, 'staff_roles');
    if (list.includes('kitchen')) await assertFeature(c, 'kitchen_screen_and_stations');
  };
  r.get('/', async (c) => {
    const p = posOf(c);
    return c.json({ staff: await withTenant(p, (db) => listStaff(db, p.outletId)) });
  });
  r.post('/', cloudOnly, async (c) => {
    const p = posOf(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    await roles(c, [body.role]);
    await assertWithinLimit(getOwnerPool(), p.restaurantId, 'staff', c.get('clock').now());
    const staff = await withTenant(p, (db) => createStaff(db, p, body));
    return c.json({ staff, message: `${staff.name} added.` }, 201);
  });
  /** Staff from pasted "Name - role" lines with generated PINs, shown once with a printable slip. */
  r.post('/bulk', cloudOnly, async (c) => {
    const p = posOf(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const parsed = parseStaffLines(typeof body.lines === 'string' ? body.lines : '');
    if (!parsed.ok) throw invalid({ lines: parsed.errors.join(' ') }, parsed.errors[0]);
    await roles(c, parsed.rows.map((x) => x.role));
    await assertWithinLimit(getOwnerPool(), p.restaurantId, 'staff', c.get('clock').now(), parsed.rows.length);
    const staff = await withTenant(p, (db) => bulkStaff(db, p, parsed.rows));
    const names = (await getOwnerPool().query(`SELECT r.name AS restaurant, o.name AS outlet FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`, [p.outletId])).rows[0];
    c.header('cache-control', 'no-store');
    return c.json({
      staff,
      slipPdf: pinSlip(names.restaurant, names.outlet, staff).toString('base64'),
      message: `${staff.length} staff added. Print or note their PINs now: they are not shown again.`,
    }, 201);
  });
  r.patch('/:id', cloudOnly, async (c) => {
    const p = posOf(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    if (body.role !== undefined) await roles(c, [body.role]);
    const staff = await withTenant(p, (db) => updateStaff(db, p.outletId, c.req.param('id'), body));
    return c.json({ staff, message: 'Saved.' });
  });
  return r;
}
