import { Hono } from 'hono';
import { notFound } from '../../core/errors.ts';
import { resolveTableCode, withTenant } from '../../db/tenant.ts';
import { readMenu } from '../../services/menu.ts';
import type { AppEnv } from '../app.ts';

export const INVALID_TABLE_CODE = 'This table code is not valid. Please ask the staff.';

/** Routes for QR customers: no login. Table codes are the only key. */
export function publicRoutes() {
  const r = new Hono<AppEnv>();
  r.get('/tables/:code/menu', async (c) => {
    const code = c.req.param('code').toUpperCase();
    const t = /^[A-Z0-9]{1,4}-[A-Z0-9]{1,10}$/.test(code) ? await resolveTableCode(code) : null;
    if (!t) throw notFound(INVALID_TABLE_CODE, 'table_not_found');
    const body = await withTenant({ restaurantId: t.restaurant_id, outletId: t.outlet_id }, async (db) => {
      const head = await db.query(`SELECT o.name AS outlet, tb.label FROM outlets o JOIN tables tb ON tb.outlet_id = o.id WHERE tb.id = $1`, [t.table_id]);
      return { outlet: head.rows[0].outlet, table: { code, label: head.rows[0].label }, ...(await readMenu(db, t.outlet_id)) };
    });
    return c.json(body);
  });
  return r;
}
