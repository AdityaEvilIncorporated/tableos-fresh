import { Hono } from 'hono';
import { withTenant } from '../../db/tenant.ts';
import { createStaff, listStaff, updateStaff } from '../../services/staff.ts';
import type { AppEnv } from '../app.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { assertWithinLimit } from '../../services/plans.ts';
import { cloudOnly, posOf, requirePos } from '../middleware/pos.ts';

/** Staff management: owner only (staff.manage). */
export function staffRoutes() {
  const r = new Hono<AppEnv>();
  r.use('*', requirePos('staff.manage'));
  r.get('/', async (c) => {
    const p = posOf(c);
    return c.json({ staff: await withTenant(p, (db) => listStaff(db, p.outletId)) });
  });
  r.post('/', cloudOnly, async (c) => {
    const p = posOf(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    await assertWithinLimit(getOwnerPool(), p.restaurantId, 'staff', c.get('clock').now());
    const staff = await withTenant(p, (db) => createStaff(db, p, body));
    return c.json({ staff, message: `${staff.name} added.` }, 201);
  });
  r.patch('/:id', cloudOnly, async (c) => {
    const p = posOf(c);
    const body = (await c.req.json()) as Record<string, unknown>;
    const staff = await withTenant(p, (db) => updateStaff(db, p.outletId, c.req.param('id'), body));
    return c.json({ staff, message: 'Saved.' });
  });
  return r;
}
