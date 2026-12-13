import { Hono, type MiddlewareHandler } from 'hono';
import { conflict, forbidden, unauthorized } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { asAdmin } from '../../db/tenant.ts';
import { addOutlet, listOutlets } from '../../services/outlets.ts';
import type { AppEnv } from '../app.ts';
import { sessionUser } from './pos.ts';

const ADMIN_ONLY = 'Only TableOS admins can do this.';

const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await sessionUser(c.req.raw.headers);
  if (!user) throw unauthorized('Sign in as a TableOS admin to continue.', 'not_signed_in');
  if (user.role !== 'admin') throw forbidden(ADMIN_ONLY, 'admin_only');
  await next();
};

/** Control center: a restaurant's outlets, and Add outlet. */
export function adminOutletRoutes() {
  const r = new Hono<AppEnv>();
  r.use('/admin/restaurants/:id/outlets', requireAdmin);

  r.get('/admin/restaurants/:id/outlets', async (c) => c.json({ outlets: await listOutlets(getOwnerPool(), c.req.param('id')) }));

  r.post('/admin/restaurants/:id/outlets', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const out = await asAdmin(async (db) => {
      try {
        return await addOutlet(db, c.req.param('id'), body && typeof body === 'object' ? body : {});
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw conflict('Someone else just saved the same outlet code. Choose another.', 'outlet_code_taken');
        throw e;
      }
    });
    return c.json({ ...out, message: `Outlet ${out.outlet.name} (${out.outlet.code}) added to ${out.restaurant.name}.` }, 201);
  });
  return r;
}
