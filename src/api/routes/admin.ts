import { kickOutbox } from '../../server/mailer.ts';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { conflict, forbidden, notFound, unauthorized } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import {
  checkRestaurant, createRestaurant, getRestaurant, issueInvite, listRestaurants, setStatus, suggestCode,
} from '../../services/restaurants.ts';
import type { AppEnv } from '../app.ts';
import { sessionUser } from './pos.ts';

export const ADMIN_ONLY = 'Only TableOS admins can do this.';

/** Admin routes need a Better Auth session (password + TOTP) of a user with role admin. */
const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await sessionUser(c.req.raw.headers);
  if (!user) throw unauthorized('Sign in as a TableOS admin to continue.', 'not_signed_in');
  if (user.role !== 'admin') throw forbidden(ADMIN_ONLY, 'admin_only');
  await next();
};

export function publicBaseUrl(c: Context) {
  return process.env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin;
}

/** Run fn in a transaction on the owner pool (the control center works across tenants). */
async function tx<T>(fn: (db: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await getOwnerPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if ((e as { code?: string }).code === '23505') throw conflict('Someone else just saved the same outlet code or GSTIN. Check the list and try again.', 'duplicate');
    throw e;
  } finally {
    client.release();
  }
}

export function adminRoutes() {
  const r = new Hono<AppEnv>();
  r.use('/admin/*', requireAdmin);

  r.get('/admin/restaurants', async (c) => c.json({ restaurants: await listRestaurants(getOwnerPool()) }));

  r.get('/admin/outlet-code', (c) => c.json({ code: suggestCode(c.req.query('name') ?? '') }));

  r.post('/admin/restaurants', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const input = checkRestaurant(body);
    // A retried create with the same requestId returns the first restaurant (provision_restaurant is idempotent).
    const requestId = typeof body.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId) ? body.requestId : undefined;
    const out = await tx((db) => createRestaurant(db, input, publicBaseUrl(c), c.get('clock').now(), requestId));
    kickOutbox();
    return c.json(
      {
        restaurant: out.restaurant,
        inviteLink: out.invite.link,
        invite: out.invite,
        message: 'Restaurant created',
        emailNote: out.invite.note,
      },
      201,
    );
  });

  r.get('/admin/restaurants/:id', async (c) => {
    const restaurant = await getRestaurant(getOwnerPool(), c.req.param('id'));
    return c.json({ restaurant, checklist: restaurant.checklist, progress: restaurant.progress });
  });

  r.post('/admin/restaurants/:id/suspend', async (c) => {
    const restaurant = await tx((db) => setStatus(db, c.req.param('id'), 'suspended'));
    return c.json({ restaurant, message: `${restaurant.name} is suspended.` });
  });
  r.post('/admin/restaurants/:id/reactivate', async (c) => {
    const restaurant = await tx((db) => setStatus(db, c.req.param('id'), 'active'));
    return c.json({ restaurant, message: `${restaurant.name} is active again.` });
  });

  /** A new owner invite link, for when the first one expired or got lost. */
  r.post('/admin/restaurants/:id/invites', async (c) => {
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      if (rest.ownerJoined) throw conflict('The owner has already set up their account.', 'owner_joined');
      if (!rest.ownerEmail) throw notFound('This restaurant has no owner email. Add the owner email, then create the invite link.');
      return issueInvite(db, rest, rest.ownerEmail, publicBaseUrl(c), c.get('clock').now());
    });
    kickOutbox();
    return c.json({ inviteLink: out.link, invite: out, message: 'New invite link created', emailNote: out.note }, 201);
  });
  return r;
}
