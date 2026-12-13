import { Hono, type Context } from 'hono';
import { badRequest, notFound } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { resolveTableCode, withTenant } from '../../db/tenant.ts';
import { readMenu } from '../../services/menu.ts';
import { UNAVAILABLE, outletAvailable, placeQrOrder, publicOrderStatus } from '../../services/qr.ts';
import type { AppEnv } from '../app.ts';
import { assertOn, featuresFor } from '../../services/features.ts';
import { guardedInHandler } from '../middleware/features.ts';

export const INVALID_TABLE_CODE = 'This table code is not valid. Please ask the staff.';
const CODE = /^[A-Z0-9]{1,4}-[A-Z0-9-]{1,10}$/;

async function table(c: Context<AppEnv>) {
  const code = c.req.param('code')!.toUpperCase();
  const t = CODE.test(code) ? await resolveTableCode(code) : null;
  if (!t) throw notFound(INVALID_TABLE_CODE, 'table_not_found');
  return { ...t, code };
}

export const QR_OFF = 'QR ordering is not available at this restaurant. Please ask the staff.';

/** Guests reach a restaurant by table code, so its features decide (spec section 4: QR public routes). */
async function qrOn(c: Context<AppEnv>, t: { restaurant_id: string; outlet_id: string }) {
  const f = await featuresFor(getOwnerPool(), { restaurantId: t.restaurant_id, outletId: t.outlet_id }, c.get('clock').now());
  assertOn(f, 'qr_menu_and_ordering', QR_OFF);
}

/** Routes for QR customers: no login and no personal details. Table codes are the only key. */
export function publicRoutes() {
  const r = new Hono<AppEnv>();
  guardedInHandler('qr_menu_and_ordering');
  r.get('/tables/:code/menu', async (c) => {
    const t = await table(c);
    await qrOn(c, t);
    const now = c.get('clock').now();
    const body = await withTenant({ restaurantId: t.restaurant_id, outletId: t.outlet_id }, async (db) => {
      const head = await db.query(
        `SELECT o.name AS outlet, r.name AS restaurant, tb.label FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id
           JOIN tables tb ON tb.outlet_id = o.id WHERE tb.id = $1`,
        [t.table_id],
      );
      const available = await outletAvailable(db, t.outlet_id, now);
      return {
        restaurant: head.rows[0].restaurant,
        outlet: head.rows[0].outlet,
        table: { code: t.code, label: head.rows[0].label },
        available,
        ...(available ? {} : { unavailableMessage: UNAVAILABLE }),
        // Customers see names, prices and stock only; tax rates stay on the bill.
        // Chain prices and overrides are the restaurant's business, not the customer's.
        categories: (await readMenu(db, t.outlet_id)).categories
          .map(({ chain: _c, ...cat }) => ({
            ...cat,
            items: cat.items.map(({ id, categoryId, name, description, pricePaise, outOfStock, variants, addons }) => ({
              id, categoryId, name, description, pricePaise, outOfStock, variants, addons,
            })),
          })),
      };
    });
    c.header('cache-control', 'no-store');
    return c.json(body);
  });

  r.post('/tables/:code/orders', async (c) => {
    const t = await table(c);
    await qrOn(c, t);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw badRequest('The request body is not valid JSON. Fix it and send again.', 'invalid_json');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Send a JSON object.', 'invalid_json');
    const out = await withTenant({ restaurantId: t.restaurant_id, outletId: t.outlet_id }, (db) =>
      placeQrOrder(db, t, body as Record<string, unknown>, c.get('clock').now()),
    );
    return c.json({ order: { id: out.id, status: out.status }, message: out.message }, 201);
  });

  r.get('/orders/:id', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await publicOrderStatus(getOwnerPool(), c.req.param('id')));
  });
  return r;
}
