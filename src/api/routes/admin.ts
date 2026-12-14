import { databaseRoutes } from './database.ts';
import { asAdmin } from '../../db/tenant.ts';
import { kickOutbox } from '../../server/mailer.ts';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { Limiter } from '../../core/limiter.ts';
import { AppError, conflict, forbidden, invalid, notFound, unauthorized } from '../../core/errors.ts';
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
  checkRestaurant, getRestaurant, issueInvite, resendInvite, suggestCode,
} from '../../services/restaurants.ts';
import { finishDraft, onboardingOf, quickCreate, updateDraft } from '../../services/onboarding.ts';
import { wizardOf } from '../../services/setup-wizard.ts';
import { clearBlocked, confirmGoLive, onboardingBoard, setBlocked, tickCare } from '../../services/onboarding-board.ts';
import { kitInfo, welcomeKit } from '../../services/welcome-kit.ts';
import { createTemplate, getTemplate, listTemplates, updateTemplate } from '../../services/templates.ts';
import {
  assertWithinLimit, changePlan, createInvoice, currentUsage, extendTrial, listInvoices, listLevels, listPlans, markPaid, savePlan, subscriptionOf, usageHistory,
} from '../../services/plans.ts';
import { addOutlet } from '../../services/outlets.ts';
import { REGIME_NAMES, readTaxSettings, setTaxRegime } from '../../services/tax-settings.ts';
import { COPY_PARTS, copySetup, type CopyPart } from '../../services/bulk-setup.ts';
import type { AppEnv } from '../app.ts';
import { sessionUser } from './pos.ts';
import {
  actOnRequest, addAddon, adminFeatures, clearOverride, endAddon, killSwitches, listRequests, previewLevel, setKillSwitch, setLevel, setOverride, setSwitch,
} from '../../services/features.ts';
import { ALWAYS_ON, FEATURES, LEVEL_NAMES, PACK_NAMES } from '../../shared/features.ts';
import { applyFeaturePreset } from '../../services/features.ts';
import { appVersions, deleteRollout, listRings, listRollouts, setRing, setRollout } from '../../services/hub-updates.ts';
import { previewInvoice, priceListView, restaurantPricesView, setListPrice, setRestaurantPrice, useListPrice } from '../../services/pricing.ts';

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

/** Creating and preparing restaurants: super admins and onboarding agents (not support). */
const onboarders: MiddlewareHandler<AdminEnv> = async (c, next) => {
  const role = c.get('admin').role;
  // Support keeps the v2 control-center answer for creating restaurants.
  if (role !== 'super_admin' && role !== 'agent') throw forbidden(SUPER_ONLY, 'super_admin_only');
  await next();
};

export const AGENT_NOT_ASSIGNED = 'This restaurant is assigned to another onboarding agent. Ask a super admin.';
/** Agents work only on restaurants assigned to them; super admins and support on all. */
async function assertAssigned(c: Context<AdminEnv>, restaurantId: string) {
  const a = c.get('admin');
  if (a.role !== 'agent') return;
  const r = await getOwnerPool().query(`SELECT assigned_agent_id FROM onboarding WHERE restaurant_id = $1`, [restaurantId]);
  if (r.rows[0]?.assigned_agent_id !== a.id) throw forbidden(AGENT_NOT_ASSIGNED, 'not_assigned');
}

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

  r.post('/admin/restaurants', onboarders, async (c) => {
    const body = await json(c);
    const input = checkRestaurant({ autoCode: true, ...body });
    // A retried create with the same requestId returns the first restaurant (provision_restaurant is idempotent).
    const requestId = typeof body.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId) ? body.requestId : undefined;
    const out = await tx(async (db) => {
      const created = await quickCreate(db, input, c.get('admin'), publicBaseUrl(c), now(c), requestId);
      const r0 = created.restaurant;
      if (!created.repeated) await applyFeaturePreset(db, actor(c), r0.id, created.template?.key ?? null, body, now(c));
      const contact = input.ownerEmail ?? input.ownerPhone ?? '';
      if (!created.repeated) {
        await recordAdminAudit(db, {
          actor: actor(c), action: input.draft ? 'restaurant.draft_created' : 'restaurant.created', restaurantId: r0.id, target: r0.name,
          summary: input.draft
            ? `${r0.name} saved as a draft with outlet ${r0.outletCode}${created.template ? ` from the ${created.template.name} template` : ''}.`
            : `${r0.name} created with outlet ${r0.outletCode}; owner invite for ${contact}.`,
          details: { plan: input.planId, template: created.template?.key ?? null }, at: now(c),
        });
      }
      return created;
    });
    kickOutbox();
    const onboarding = await onboardingOf(getOwnerPool(), out.restaurant.id);
    if (!out.invite) {
      return c.json({ restaurant: out.restaurant, onboarding, applied: out.applied, message: 'Draft saved. Nothing was sent to the owner.' }, 201);
    }
    return c.json(
      {
        restaurant: out.restaurant,
        onboarding,
        applied: out.applied,
        inviteLink: out.invite.link,
        invite: out.invite,
        message: 'Restaurant created',
        emailNote: out.invite.note,
      },
      201,
    );
  });

  r.patch('/admin/restaurants/:id/draft', onboarders, async (c) => {
    await assertAssigned(c, c.req.param('id'));
    const input = checkRestaurant({ autoCode: true, ...(await json(c)) });
    const restaurant = await tx(async (db) => {
      const r0 = await updateDraft(db, c.req.param('id'), input);
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.draft_updated', restaurantId: r0.id, target: r0.name, summary: `Draft ${r0.name} changed.`, at: now(c) });
      return r0;
    });
    return c.json({ restaurant, message: 'Draft saved.' });
  });

  /** `Create restaurant` on a draft: invite the owner. */
  r.post('/admin/restaurants/:id/create', onboarders, async (c) => {
    await assertAssigned(c, c.req.param('id'));
    const out = await tx(async (db) => {
      const done = await finishDraft(db, c.req.param('id'), publicBaseUrl(c), now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'restaurant.created', restaurantId: done.restaurant.id, target: done.restaurant.name,
        summary: `${done.restaurant.name} created from its draft; owner invited.`, at: now(c),
      });
      return done;
    });
    kickOutbox();
    return c.json({ restaurant: out.restaurant, inviteLink: out.invite.link, invite: out.invite, message: 'Restaurant created', emailNote: out.invite.note }, 201);
  });

  r.get('/admin/restaurants/:id/onboarding', async (c) => {
    const restaurant = await getRestaurant(getOwnerPool(), c.req.param('id'));
    c.header('cache-control', 'no-store');
    const onboarding = await onboardingOf(getOwnerPool(), restaurant.id);
    // Go-live checks the owner's setup wizard uses (docs/onboarding-plan.md 9), shown to agents until the restaurant is live.
    const gate = onboarding && !['live', 'confirmed'].includes(onboarding.stage) && restaurant.status !== 'draft'
      ? (await wizardOf(getOwnerPool(), restaurant.id, restaurant.outletId)).gate
      : null;
    return c.json({ restaurant, onboarding, gate });
  });

  // ---------- templates ----------
  r.get('/admin/templates', async (c) => c.json({ templates: await listTemplates(getOwnerPool(), { includeInactive: c.req.query('all') === '1' }) }));
  r.get('/admin/templates/:key', async (c) => c.json({ template: await getTemplate(getOwnerPool(), c.req.param('key')) }));
  r.post('/admin/templates', superOnly, async (c) => {
    const body = await json(c);
    const template = await tx(async (db) => {
      const t = await createTemplate(db, body, c.get('admin').email);
      await recordAdminAudit(db, { actor: actor(c), action: 'template.created', target: t.name, summary: `Template ${t.name} added.`, at: now(c) });
      return t;
    });
    return c.json({ template, message: `Template ${template.name} added.` }, 201);
  });
  r.patch('/admin/templates/:key', superOnly, async (c) => {
    const body = await json(c);
    const template = await tx(async (db) => {
      const t = await updateTemplate(db, c.req.param('key'), body, c.get('admin').email);
      await recordAdminAudit(db, { actor: actor(c), action: 'template.updated', target: t.name, summary: `Template ${t.name} saved as version ${t.version}.`, at: now(c) });
      return t;
    });
    return c.json({ template, message: `Saved. ${template.name} is now version ${template.version}; restaurants made earlier keep their version.` });
  });

  // ---------- plans and subscriptions (docs/v2-spec.md section 4) ----------
  r.get('/admin/plans', async (c) => c.json({ plans: await listPlans(getOwnerPool()), levels: await listLevels(getOwnerPool()) }));
  r.post('/admin/plans', superOnly, async (c) => {
    const body = await json(c);
    const plan = await tx(async (db) => {
      const p = await savePlan(db, body);
      await recordAdminAudit(db, { actor: actor(c), action: 'plan.created', target: p.name, summary: `Plan ${p.name} added.`, details: { ...p }, at: now(c) });
      return p;
    });
    return c.json({ plan, message: `Plan ${plan.name} added.` }, 201);
  });
  r.patch('/admin/plans/:id', superOnly, async (c) => {
    const body = await json(c);
    const plan = await tx(async (db) => {
      const p = await savePlan(db, body, c.req.param('id'));
      await recordAdminAudit(db, { actor: actor(c), action: 'plan.updated', target: p.name, summary: `Plan ${p.name} saved.`, details: { ...p }, at: now(c) });
      return p;
    });
    return c.json({ plan, message: `Saved. Limits apply to new outlets, staff and tills from now on.` });
  });

  // ---------- feature switches (docs/features/feature-switches-spec.md) ----------
  r.get('/admin/features', async (c) => c.json({ features: FEATURES, alwaysOn: ALWAYS_ON, levels: LEVEL_NAMES, packs: PACK_NAMES, killSwitches: await killSwitches(getOwnerPool()) }));
  r.put('/admin/features/:key/kill', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setKillSwitch(db, actor(c), c.req.param('key'), body, now(c)));
    return c.json({ ...out, message: out.killed ? 'Paused for every restaurant.' : 'Running again for every restaurant.' });
  });
  // ---------- Windows app updates: staged rollout (Wave 0 task 0.6) ----------
  r.get('/admin/hub-updates', async (c) => {
    const db = getOwnerPool();
    c.header('cache-control', 'no-store');
    return c.json({ rollouts: await listRollouts(db), rings: await listRings(db), apps: await appVersions(db) });
  });
  r.put('/admin/hub-updates/:version', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setRollout(db, actor(c), c.req.param('version'), body, now(c)));
    return c.json({ rollout: out, message: out.paused ? `Version ${out.version} is paused.` : `Version ${out.version} is offered to ${out.percent}% of restaurants. Windows apps pick it up at their next sync.` });
  });
  r.delete('/admin/hub-updates/:version', superOnly, async (c) => {
    await tx((db) => deleteRollout(db, actor(c), c.req.param('version'), now(c)));
    return c.json({ message: 'Rollout removed.' });
  });
  r.put('/admin/restaurants/:id/update-ring', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setRing(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json({ ...out, message: out.ring === 'early' ? 'This restaurant now gets updates early.' : out.ring === 'hold' ? 'Updates are on hold for this restaurant.' : 'This restaurant gets updates in the normal order.' });
  });
  r.get('/admin/restaurants/:id/features', async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    const outletId = c.req.query('outletId') || null;
    if (outletId) {
      const o = await getOwnerPool().query(`SELECT 1 FROM outlets WHERE id::text = $1 AND restaurant_id = $2`, [outletId, rest.id]);
      if (!o.rowCount) throw invalid({ outletId: 'Choose one of the restaurant\'s outlets.' });
    }
    c.header('cache-control', 'no-store');
    return c.json(await adminFeatures(getOwnerPool(), { restaurantId: rest.id, outletId }, now(c)));
  });
  /** Switches and level: support and super admins, and the restaurant's own onboarding agent. */
  const featureEditors: MiddlewareHandler<AdminEnv> = async (c, next) => {
    await getRestaurant(getOwnerPool(), c.req.param('id')!);
    await assertAssigned(c, c.req.param('id')!);
    await next();
  };
  r.put('/admin/restaurants/:id/features/switch', featureEditors, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setSwitch(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json({ ...out, message: `Switched ${out.enabled ? 'on' : 'off'}.` });
  });
  r.patch('/admin/restaurants/:id/level', featureEditors, async (c) => {
    const body = await json(c);
    await tx((db) => setLevel(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json(await adminFeatures(getOwnerPool(), { restaurantId: c.req.param('id'), outletId: null }, now(c)));
  });
  r.post('/admin/restaurants/:id/features/overrides', superOnly, featureEditors, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setOverride(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json({ override: out, message: 'Override saved.' }, 201);
  });
  r.delete('/admin/restaurants/:id/features/overrides', superOnly, featureEditors, async (c) => {
    const body = await json(c);
    await tx((db) => clearOverride(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json({ message: 'Override removed.' });
  });
  r.post('/admin/restaurants/:id/addons', superOnly, featureEditors, async (c) => {
    const body = await json(c);
    const out = await tx((db) => addAddon(db, actor(c), c.req.param('id'), body, now(c)));
    return c.json({ ...out, message: 'Added.' }, 201);
  });
  r.delete('/admin/restaurants/:id/addons/:key', superOnly, featureEditors, async (c) => {
    const out = await tx((db) => endAddon(db, actor(c), c.req.param('id'), c.req.param('key'), now(c), { immediately: c.req.query('now') === '1' }));
    const ends = new Date(out.endsAt).getTime() <= now(c).getTime();
    return c.json({ ...out, message: ends ? 'Ended now.' : `Ends at the end of the paid period (${out.endsAt.slice(0, 10)}).` });
  });
  r.get('/admin/restaurants/:id/features/preview', async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    return c.json(await previewLevel(getOwnerPool(), rest.id, { level: c.req.query('level'), businessType: c.req.query('businessType') }, now(c)));
  });

  // ---------- feature requests inbox ----------
  /** Support and super admins work requests; agents only read. */
  const requestDeciders: MiddlewareHandler<AdminEnv> = async (c, next) => {
    if (c.get('admin').role === 'agent') throw forbidden('Only support or a super admin can answer feature requests.', 'support_only');
    await next();
  };
  r.get('/admin/feature-requests', async (c) => c.json({ requests: await listRequests(getOwnerPool(), c.req.query('status')) }));
  r.post('/admin/feature-requests/:id', requestDeciders, async (c) => {
    const body = await json(c);
    const request = await tx((db) => actOnRequest(db, actor(c), c.req.param('id'), body, now(c)));
    const said: Record<string, string> = { quoted: 'Quote saved.', accepted: 'Owner approval recorded.', done: 'Switched on.', declined: 'Declined.' };
    return c.json({ request, message: said[request.status] ?? 'Saved.' });
  });

  // ---------- live pricing (super admins change; everyone reads) ----------
  r.get('/admin/prices', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json({ items: await priceListView(getOwnerPool(), now(c)) });
  });
  r.put('/admin/prices', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx((db) => setListPrice(db, actor(c), body, now(c)));
    const when = new Date(out.effectiveFrom).getTime() <= now(c).getTime() ? 'from now' : `from ${out.effectiveFrom.slice(0, 10)}`;
    return c.json({ ...out, message: `Price saved ${when}.${out.moved ? ` ${out.moved} restaurants move to it at their next billing cycle.` : ''}` });
  });
  r.get('/admin/restaurants/:id/prices', async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    c.header('cache-control', 'no-store');
    return c.json(await restaurantPricesView(getOwnerPool(), rest.id, now(c)));
  });
  r.post('/admin/restaurants/:id/prices', superOnly, async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    const body = await json(c);
    const out = body.useList === true
      ? await tx((db) => useListPrice(db, actor(c), rest.id, body, now(c)))
      : await tx((db) => setRestaurantPrice(db, actor(c), rest.id, body, now(c)));
    return c.json({ ...out, message: `Price saved from ${out.effectiveFrom.slice(0, 10)}.` }, 201);
  });
  r.get('/admin/restaurants/:id/invoices/preview', async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    c.header('cache-control', 'no-store');
    return c.json(await previewInvoice(getOwnerPool(), rest.id, c.req.query('months') ?? 1, now(c)));
  });

  r.get('/admin/restaurants/:id/plan', async (c) => {
    const rest = await getRestaurant(getOwnerPool(), c.req.param('id'));
    const db = getOwnerPool();
    c.header('cache-control', 'no-store');
    return c.json({
      subscription: await subscriptionOf(db, rest.id, now(c)),
      usage: await currentUsage(db, rest.id, now(c)),
      history: await usageHistory(db, rest.id),
      invoices: await listInvoices(db, rest.id),
    });
  });

  /** Support and super admins change plans; agents only before the restaurant goes live. */
  const planChangers: MiddlewareHandler<AdminEnv> = async (c, next) => {
    if (c.get('admin').role === 'agent') {
      const st = (await getOwnerPool().query(`SELECT stage FROM onboarding WHERE restaurant_id = $1`, [c.req.param('id')])).rows[0]?.stage;
      if (!st || ['live', 'confirmed'].includes(st)) throw forbidden('After go-live only support or a super admin can change the plan.', 'agent_after_live');
      await assertAssigned(c, c.req.param('id')!);
    }
    await next();
  };

  r.post('/admin/restaurants/:id/plan', planChangers, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      const ch = await changePlan(db, rest.id, body.planId, now(c));
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.plan_changed', restaurantId: rest.id, target: rest.name, summary: `${rest.name}: plan ${ch.from} changed to ${ch.to}.`, details: ch, at: now(c) });
      return { rest, ch };
    });
    return c.json({ message: `${out.rest.name} is now on the ${out.ch.plan.name} plan.` });
  });

  r.post('/admin/restaurants/:id/plan/extend-trial', planChangers, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      const end = await extendTrial(db, rest.id, body.days, now(c));
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.trial_extended', restaurantId: rest.id, target: rest.name, summary: `${rest.name}: trial extended by ${body.days} days.`, at: now(c) });
      return end;
    });
    return c.json({ trialEndsAt: out.toISOString(), message: 'Trial extended.' });
  });

  r.post('/admin/restaurants/:id/invoices', async (c) => {
    if (c.get('admin').role === 'agent') throw forbidden('Only support or a super admin can make invoices.', 'agent_invoice');
    const body = await json(c);
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      const inv = await createInvoice(db, rest.id, body.months, c.get('admin').email, now(c));
      await recordAdminAudit(db, { actor: actor(c), action: 'invoice.created', restaurantId: rest.id, target: rest.name, summary: `Invoice ${inv.number} for ${inv.amount} made for ${rest.name}.`, at: now(c) });
      return inv;
    });
    return c.json({ invoice: out, message: `Invoice ${out.number} made for ${out.amount}.` }, 201);
  });

  r.post('/admin/invoices/:id/mark-paid', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      const paid = await markPaid(db, c.req.param('id'), body, c.get('admin').email, now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'invoice.marked_paid', restaurantId: paid.restaurantId, target: paid.number,
        summary: `Invoice ${paid.number} marked paid (${String(body.method)}${body.reference ? `, ${String(body.reference)}` : ''}).`, at: now(c),
      });
      return paid;
    });
    return c.json({ message: `Invoice ${out.number} marked paid. The plan is active to the end of its period.` });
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
    const onboarding = await onboardingOf(getOwnerPool(), restaurant.id);
    return c.json({ restaurant: { ...restaurant, ...health, outletCode: restaurant.outletCode }, checklist: restaurant.checklist, progress: restaurant.progress, onboarding });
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

  // GST regime (tax-class model, src/core/tax.ts): regular, composition or unregistered.
  r.get('/admin/restaurants/:id/tax', async (c) => c.json(await tx((db) => readTaxSettings(db, c.req.param('id')))));
  r.put('/admin/restaurants/:id/tax', superOnly, async (c) => {
    const body = await json(c);
    const tax = await tx((db) => setTaxRegime(db, c.req.param('id'), body, actor(c), now(c)));
    return c.json({ tax, message: `${tax.name}: new bills use ${REGIME_NAMES[tax.taxRegime]}.` });
  });

  for (const [path, status] of [['suspend', 'suspended'], ['reactivate', 'active']] as const) {
    r.post(`/admin/restaurants/:id/${path}`, superOnly, async (c) => {
      const reason = checkReason((await json(c)).reason, false);
      const { restaurant } = await tx((db) => changeStatus(db, c.req.param('id'), status, reason, actor(c), now(c)));
      return c.json({ restaurant, message: status === 'suspended' ? `${restaurant.name} is suspended.` : `${restaurant.name} is active again.` });
    });
  }

  /** Add an outlet (multi-outlet). Owners get their owner record there with the same PIN. */
  /**
   * Copy setup from another restaurant's outlet (by its outlet code) into this restaurant's first outlet: menu, tables
   * layout, kitchen stations, printer settings. Never staff or PINs. Within one restaurant the owner uses Copy menu.
   */
  r.post('/admin/restaurants/:id/copy-setup', onboarders, async (c) => {
    const id = c.req.param('id');
    await assertAssigned(c, id);
    const body = await json(c);
    const code = typeof body.fromOutletCode === 'string' ? body.fromOutletCode.trim().toUpperCase() : '';
    const parts = Array.isArray(body.parts) ? body.parts.filter((x): x is CopyPart => COPY_PARTS.includes(x as CopyPart)) : [];
    const fields: Record<string, string> = {};
    if (!code) fields.fromOutletCode = 'Type the outlet code to copy from, like DEMO.';
    if (!parts.length) fields.parts = 'Choose what to copy.';
    if (Object.keys(fields).length) throw invalid(fields);
    const out = await tx(async (db) => {
      const from = (await db.query(`SELECT o.id, o.restaurant_id, o.code, r.name FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.code = $1`, [code])).rows[0];
      if (!from) throw invalid({ fromOutletCode: `No outlet has the code ${code}.` });
      if (from.restaurant_id === id) throw invalid({ fromOutletCode: 'That outlet is in this restaurant. The owner copies menus between their outlets from the Menu screen.' });
      const to = (await db.query(`SELECT o.id, o.code, r.name FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.restaurant_id = $1 ORDER BY o.created_at, o.code LIMIT 1`, [id])).rows[0];
      if (!to) throw notFound('Restaurant not found.', 'restaurant_not_found');
      const done = await copySetup(db, { restaurantId: from.restaurant_id, outletId: from.id }, { restaurantId: id, outletId: to.id, outletCode: to.code }, parts, now(c));
      const summary = `Copied from ${from.name} (${from.code}): ${done.join(', ') || 'nothing'}.`;
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.setup_copied', restaurantId: id, target: to.name, summary, details: { from: from.code, parts }, at: now(c) });
      return summary;
    });
    return c.json({ message: out });
  });

  r.post('/admin/restaurants/:id/outlets', superOnly, async (c) => {
    const body = await json(c);
    const out = await tx(async (db) => {
      await assertWithinLimit(db, c.req.param('id'), 'outlets', now(c));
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
      if (rest.status === 'draft') throw conflict('This restaurant is still a draft. Press Create restaurant to invite the owner.', 'draft');
      const invite = await issueInvite(db, rest, rest.ownerEmail, publicBaseUrl(c), now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'restaurant.invite_created', restaurantId: rest.id, target: rest.name,
        summary: `New owner invite link for ${rest.ownerEmail ?? rest.ownerPhone}; older links stop working.`, at: now(c),
      });
      return invite;
    });
    kickOutbox();
    return c.json({ inviteLink: out.link, invite: out, message: 'New invite link created. Older links no longer work.', emailNote: out.note }, 201);
  });

  /** Send the open invite again: same link, a new email when email is set up. */
  r.post('/admin/restaurants/:id/invites/resend', async (c) => {
    const out = await tx(async (db) => {
      const rest = await getRestaurant(db, c.req.param('id'));
      if (rest.ownerJoined) throw conflict('The owner has already set up their account.', 'owner_joined');
      const invite = await resendInvite(db, rest, publicBaseUrl(c), now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: 'restaurant.invite_resent', restaurantId: rest.id, target: rest.name,
        summary: `Owner invite sent again to ${rest.ownerEmail ?? rest.ownerPhone}.`, at: now(c),
      });
      return invite;
    });
    kickOutbox();
    return c.json({ inviteLink: out.link, invite: out, message: out.emailed ? 'Invite sent again. The link is unchanged.' : 'Here is the same invite link again.', emailNote: out.note });
  });

  // ---------- onboarding board (docs/onboarding-plan.md 10 and 12) ----------
  /** Every admin sees the board; agents act only on restaurants assigned to them. */
  r.get('/admin/onboarding/board', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await onboardingBoard(getOwnerPool(), now(c)));
  });

  r.post('/admin/restaurants/:id/onboarding/block', async (c) => {
    const id = c.req.param('id');
    await assertAssigned(c, id);
    const b = await json(c);
    const reason = await tx(async (db) => {
      const rest = await getRestaurant(db, id);
      const text = await setBlocked(db, id, b.reason);
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.onboarding_blocked', restaurantId: id, target: rest.name, summary: `Marked blocked: ${text}`, at: now(c) });
      return text;
    });
    return c.json({ message: 'Marked blocked.', reason });
  });

  r.post('/admin/restaurants/:id/onboarding/unblock', async (c) => {
    const id = c.req.param('id');
    await assertAssigned(c, id);
    await tx(async (db) => {
      const rest = await getRestaurant(db, id);
      await clearBlocked(db, id);
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.onboarding_unblocked', restaurantId: id, target: rest.name, summary: 'No longer blocked.', at: now(c) });
    });
    return c.json({ message: 'No longer blocked.' });
  });

  r.post('/admin/restaurants/:id/care/:key', async (c) => {
    const id = c.req.param('id');
    await assertAssigned(c, id);
    const b = await json(c);
    const done = b.done !== false;
    const check = await tx(async (db) => {
      const rest = await getRestaurant(db, id);
      const ch = await tickCare(db, id, c.req.param('key'), done, actor(c).email, now(c));
      await recordAdminAudit(db, {
        actor: actor(c), action: done ? 'restaurant.care_ticked' : 'restaurant.care_unticked', restaurantId: id, target: rest.name,
        summary: `${done ? 'Ticked' : 'Unticked'} day ${ch.day} check: ${ch.label}.`, at: now(c),
      });
      return ch;
    });
    return c.json({ message: done ? `Ticked: ${check.label}.` : `Unticked: ${check.label}.` });
  });

  r.post('/admin/restaurants/:id/confirm', async (c) => {
    const id = c.req.param('id');
    await assertAssigned(c, id);
    await tx(async (db) => {
      const rest = await getRestaurant(db, id);
      await confirmGoLive(db, id, now(c));
      await recordAdminAudit(db, { actor: actor(c), action: 'restaurant.golive_confirmed', restaurantId: id, target: rest.name, summary: 'Go-live confirmed after the first-week checks.', at: now(c) });
    });
    return c.json({ message: 'Go-live confirmed.' });
  });

  r.get('/admin/restaurants/:id/welcome-kit.pdf', async (c) => {
    const k = await kitInfo(getOwnerPool(), c.req.param('id'), publicBaseUrl(c));
    c.header('content-type', 'application/pdf');
    c.header('content-disposition', `attachment; filename="welcome-kit-${k.outletCode}.pdf"`);
    c.header('cache-control', 'no-store');
    return c.body(new Uint8Array(welcomeKit(k)));
  });

  // ---------- view as owner (read only) ----------
  r.post('/admin/restaurants/:id/view-as', async (c) => {
    await assertAssigned(c, c.req.param('id'));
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
