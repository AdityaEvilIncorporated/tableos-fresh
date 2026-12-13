import { databaseRoutes } from './database.ts';
import { asAdmin } from '../../db/tenant.ts';
import { kickOutbox } from '../../server/mailer.ts';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { Limiter } from '../../core/limiter.ts';
import { AppError, conflict, forbidden, notFound, unauthorized } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import {
  ADMIN_DISABLED, ROLE_NAMES, SUPER_ONLY, adminAccess, createAdminAccount, getAdmin, issueSetupLink, listAdmins, updateAdminAccount,
  type AdminRole,
} from '../../services/admin-accounts.ts';
import { listAdminAudit, recordAdminAudit, type AdminActor } from '../../services/admin-audit.ts';
import {
  addNote, bulkStatus, changeStatus, checkReason, dashboard, dashboardRowFor, overview, ownerView, startViewAs,
} from '../../services/control-center.ts';
import {
  checkRestaurant, createRestaurant, getRestaurant, issueInvite, suggestCode,
} from '../../services/restaurants.ts';
import { addOutlet } from '../../services/outlets.ts';
import type { AppEnv } from '../app.ts';
import { sessionUser } from './pos.ts';

export const ADMIN_ONLY = 'Only TableOS admins can do this.';
export const TOO_MANY_CHANGES = 'Too many changes in a minute. Wait a moment, then try again.';

/** Admin changes per admin: 60 a minute. */
const changeLimit = new Limiter(60, 60_000);
export const resetAdminLimits = () => changeLimit.clear();

type AdminEnv = AppEnv & { Variables: { admin: AdminActor & { role: AdminRole } } };

/** Admin routes need a Better Auth session (password + TOTP) of a user with role admin whose account is on. */
const requireAdmin: MiddlewareHandler<AdminEnv> = async (c, next) => {
  const user = await sessionUser(c.req.raw.headers);
  if (!user) throw unauthorized('Sign in as a TableOS admin to continue.', 'not_signed_in');
  if (user.role !== 'admin') throw forbidden(ADMIN_ONLY, 'admin_only');
  const access = await adminAccess(getOwnerPool(), user.id);
  if (access.disabled) throw forbidden(ADMIN_DISABLED, 'admin_disabled');
  c.set('admin', { id: user.id, email: user.email, role: access.role });
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const now = c.get('clock').now().getTime();
    if (changeLimit.blocked(user.id, now)) throw new AppError(429, 'too_many_changes', TOO_MANY_CHANGES);
    changeLimit.hit(user.id, now);
  }
  await next();
};

const superOnly: MiddlewareHandler<AdminEnv> = async (c, next) => {
  if (c.get('admin').role !== 'super_admin') throw forbidden(SUPER_ONLY, 'super_admin_only');
  await next();
};

export function publicBaseUrl(c: Context) {
  return process.env.PUBLIC_BASE_URL ?? new URL(c.req.url).origin;
}

/** Run fn in a transaction on the owner pool (the control center works across tenants). */
async function tx<T>(fn: (db: import('pg').PoolClient) => Promise<T>): Promise<T> {
  // Control center writes run as role tableos_admin (no DDL, audit rows insert-only); see src/db/tenant.ts.
  return asAdmin(fn).catch((e) => {
    if ((e as { code?: string }).code === '23505') throw conflict('Someone else just saved the same outlet code or GSTIN. Check the list and try again.', 'duplicate');
    throw e;
  });
}

async function json(c: Context): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => ({}));
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function adminRoutes() {
  const r = new Hono<AdminEnv>();
  r.use('/admin/*', requireAdmin);
  const actor = (c: Context<AdminEnv>): AdminActor => ({ id: c.get('admin').id, email: c.get('admin').email });
  const now = (c: Context<AdminEnv>) => c.get('clock').now();

  r.get('/admin/me', (c) => {
    const a = c.get('admin');
    return c.json({ id: a.id, email: a.email, role: a.role, roleName: ROLE_NAMES[a.role] });
  });

  // ---------- dashboard ----------
  r.get('/admin/restaurants', async (c) => {
    const out = await dashboard(getOwnerPool(), c.req.query(), now(c));
    c.header('cache-control', 'no-store');
    return c.json(out);
  });

  r.get('/admin/outlet-code', (c) => c.json({ code: suggestCode(c.req.query('name') ?? '') }));

  r.post('/admin/restaurants', superOnly, async (c) => {
    const body = await json(c);
    const input = checkRestaurant(body);
    // A retried create with the same requestId returns the first restaurant (provision_restaurant is idempotent).
    const requestId = typeof body.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId) ? body.requestId : undefined;
    const out = await tx(async (db) => {
      const created = await createRestaurant(db, input, publicBaseUrl(c), now(c), requestId);
      if (!created.repeated) {
        await recordAdminAudit(db, {
          actor: actor(c), action: 'restaurant.created', restaurantId: created.restaurant.id, target: created.restaurant.name,
          summary: `${created.restaurant.name} created with outlet ${created.restaurant.outletCode}; owner invite for ${input.ownerEmail}.`, at: now(c),
        });
      }
      return created;
    });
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

  r.post('/admin/restaurants/bulk', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx((db) => bulkStatus(db, body, actor(c), now(c)));
    return c.json(out);
  });

  // ---------- one restaurant ----------
  r.get('/admin/restaurants/:id', async (c) => {
    const restaurant = await getRestaurant(getOwnerPool(), c.req.param('id'));
    const health = await dashboardRowFor(getOwnerPool(), restaurant.id, now(c));
    return c.json({ restaurant: { ...restaurant, ...health, outletCode: restaurant.outletCode }, checklist: restaurant.checklist, progress: restaurant.progress });
  });

  r.get('/admin/restaurants/:id/overview', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await overview(getOwnerPool(), c.req.param('id'), now(c)));
  });

  r.post('/admin/restaurants/:id/notes', async (c) => {
    const body = await json(c);
    const notes = await tx((db) => addNote(db, c.req.param('id'), body.body, actor(c), now(c)));
    return c.json({ notes, message: 'Note added.' }, 201);
  });

  for (const [path, status] of [['suspend', 'suspended'], ['reactivate', 'active']] as const) {
    r.post(`/admin/restaurants/:id/${path}`, superOnly, async (c) => {
      const reason = checkReason((await json(c)).reason, false);
      const { restaurant } = await tx((db) => changeStatus(db, c.req.param('id'), status, reason, actor(c), now(c)));
      return c.json({ restaurant, message: status === 'suspended' ? `${restaurant.name} is suspended.` : `${restaurant.name} is active again.` });
    });
  }

  /** Add an outlet (multi-outlet). Owners get their owner record there with the same PIN. */
  r.post('/admin/restaurants/:id/outlets', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const added = await addOutlet(db, c.req.param('id'), body);
      await recordAdminAudit(db, {
        actor: actor(c), action: 'outlet.added', restaurantId: added.restaurant.id, target: added.restaurant.name,
        summary: `Outlet ${added.outlet.name} (${added.outlet.code}) added.`, details: { code: added.outlet.code }, at: now(c),
      });
      return added;
    });
    return c.json({ ...out, message: `Outlet ${out.outlet.name} (${out.outlet.code}) added to ${out.restaurant.name}.` }, 201);
  });

  /** A new owner invite link, for when the first one expired or got lost. */
  r.post('/admin/restaurants/:id/invites', async (c) => {
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      if (rest.ownerJoined) throw conflict('The owner has already set up their account.', 'owner_joined');
      if (!rest.ownerEmail) throw notFound('This restaurant has no owner email. Add the owner email, then create the invite link.');
      const invite = await issueInvite(db, rest, rest.ownerEmail, publicBaseUrl(c), now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'restaurant.invite_created', restaurantId: rest.id, target: rest.name,
        summary: `New owner invite link for ${rest.ownerEmail}.`, at: now(c),
      });
      return invite;
    });
    kickOutbox();
    return c.json({ inviteLink: out.link, invite: out, message: 'New invite link created', emailNote: out.note }, 201);
  });

  // ---------- view as owner (read only) ----------
  r.post('/admin/restaurants/:id/view-as', async (c) => {
    const body = await json(c);
    const out = await tx((db) => startViewAs(db, c.req.param('id'), body, actor(c), now(c)));
    return c.json({ ...out, message: 'Viewing as owner. Read only. This visit is logged.' }, 201);
  });

  r.get('/admin/restaurants/:id/view', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await ownerView(getOwnerPool(), c.req.param('id'), c.req.query('outlet') || undefined, actor(c), now(c)));
  });

  // ---------- admin audit log ----------
  r.get('/admin/audit', superOnly, async (c) => {
    c.header('cache-control', 'no-store');
    const q = c.req.query();
    return c.json(await listAdminAudit(getOwnerPool(), { ...q, limit: q.limit ? Number(q.limit) : undefined }));
  });

  // ---------- admin accounts ----------
  r.get('/admin/admins', superOnly, async (c) => c.json({ admins: await listAdmins(getOwnerPool()) }));

  r.post('/admin/admins', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const created = await createAdminAccount(db, body, actor(c), publicBaseUrl(c), now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'admin.created', target: created.admin.email,
        summary: `Admin ${created.admin.email} added as ${created.admin.roleName}.`, details: { role: created.admin.role }, at: now(c),
      });
      return created;
    });
    return c.json({ admin: out.admin, setupLink: out.setup.link, expiresAt: out.setup.expiresAt, message: `Admin added. Send the setup link to ${out.admin.email}; it works once, for 24 hours.` }, 201);
  });

  r.patch('/admin/admins/:id', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const res = await updateAdminAccount(db, c.req.param('id'), body, actor(c));
      for (const change of res.changes) {
        const action = change.startsWith('role') ? 'admin.role_changed' : change === 'turned off' ? 'admin.disabled' : 'admin.enabled';
        await recordAdminAudit(db, { actor: actor(c), action, target: res.admin.email, summary: `Admin ${res.admin.email}: ${change}.`, at: now(c) });
      }
      return res;
    });
    return c.json({ admin: out.admin, message: out.changes.length ? `Saved: ${out.changes.join(', ')}.` : 'Nothing changed.' });
  });

  r.post('/admin/admins/:id/setup-link', superOnly, async (c) => {
    const out = await tx(async (db) => {
      const admin = await getAdmin(db, c.req.param('id'));
      if (admin.disabled) throw conflict('Turn this admin on before creating a setup link.', 'admin_disabled');
      const setup = await issueSetupLink(db, admin.id, publicBaseUrl(c), now(c));
      await recordAdminAudit(db, { actor: actor(c), action: 'admin.setup_link', target: admin.email, summary: `New setup link for ${admin.email}.`, at: now(c) });
      return { admin, setup };
    });
    return c.json({ setupLink: out.setup.link, expiresAt: out.setup.expiresAt, message: `New setup link for ${out.admin.email}. It works once, for 24 hours, and replaces older links.` }, 201);
  });

  databaseRoutes(r, { superOnly, actor, now, tx, json, baseUrl: publicBaseUrl });
  return r;
}
