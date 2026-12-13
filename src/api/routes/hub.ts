import { queueDaySummary } from '../../services/summary-mail.ts';
import { Hono, type Context } from 'hono';
import { AppError, badRequest, unauthorized } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { asAdmin, withTenant } from '../../db/tenant.ts';
import { getAuth } from '../../server/auth.ts';
import { SUSPENDED_SIGN_IN } from '../../services/restaurants.ts';
import {
  REPLACED, applyPush, assertConnectable, buildSnapshot, keepOrphans, parseHubStatus, pullChanges, recordHubStatus, registerHub,
} from '../../services/sync.ts';
import type { SyncChange } from '../../db/sync-tables.ts';
import type { AppEnv } from '../app.ts';
import { assertWithinLimit } from '../../services/plans.ts';
import { newToken, tokenHash } from '../middleware/pos.ts';
import { WRONG_LOGIN, assertSignInAllowed, noteSignInFailure } from './auth.ts';
import { ownerHome, ownerOutlets } from './pos.ts';
import { assertOn, featuresFor } from '../../services/features.ts';
import { guardedInHandler } from '../middleware/features.ts';
import { issueEntitlements, noteAppliedAfterOff } from '../../services/entitlements.ts';

const MAX_BATCH = 500;

async function json(c: Context): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw badRequest('Send a JSON object.', 'invalid_json');
}

/** Check the owner's email and password without keeping a browser session. */
async function ownerFromLogin(body: Record<string, unknown>) {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) throw unauthorized(WRONG_LOGIN, 'invalid_login');
  // Same limit as the sign-in page: 10 wrong passwords per email in 15 minutes.
  const now = Date.now();
  assertSignInAllowed(email, now);
  type SignIn = { token?: string | null; user?: { id: string; role?: string } };
  let res: SignIn | null = null;
  try {
    res = (await getAuth().api.signInEmail({ body: { email, password } })) as unknown as SignIn;
  } catch {
    noteSignInFailure(email, now);
    throw unauthorized(WRONG_LOGIN, 'invalid_login');
  }
  if (res?.token) await getOwnerPool().query(`DELETE FROM session WHERE token = $1`, [res.token]);
  if (!res?.user || res.user.role !== 'owner') throw new AppError(403, 'not_owner', 'Sign in with the restaurant owner account to connect this PC.');
  const code = typeof body.outletCode === 'string' ? body.outletCode.trim().toUpperCase() : '';
  const outlets = await ownerOutlets(res.user.id);
  if (!outlets.length) throw new AppError(403, 'no_restaurant', 'Your account is not linked to a restaurant yet. Ask TableOS support.');
  let outletId: string | undefined;
  if (code) {
    outletId = outlets.find((o) => o.code === code)?.id;
    if (!outletId) throw new AppError(422, 'unknown_outlet', `Outlet ${code} is not one of yours. Your outlets: ${outlets.map((o) => o.code).join(', ')}.`);
  } else if (outlets.length > 1) {
    throw new AppError(409, 'choose_outlet', `This account runs several outlets (${outlets.map((o) => `${o.code} ${o.name}`).join(', ')}). Enter the outlet code for this PC.`);
  }
  const home = await ownerHome(res.user.id, outletId);
  if (!home) throw new AppError(403, 'no_restaurant', 'Your account is not linked to a restaurant yet. Ask TableOS support.');
  if (home.status !== 'active' && home.status !== 'draft') throw new AppError(409, 'restaurant_suspended', SUSPENDED_SIGN_IN);
  return home;
}

/** The hub terminal behind a bearer token. A replaced PC gets 409 with the spec message and stops syncing. */
async function hubOf(c: Context<AppEnv>, allowReplaced = false) {
  const auth = c.req.header('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) throw unauthorized('This PC is not connected. Connect it again from the TableOS app.', 'no_hub_token');
  const r = await getOwnerPool().query(
    `SELECT t.id, t.restaurant_id, t.outlet_id, t.revoked_at, o.hub_terminal_id FROM terminals t JOIN outlets o ON o.id = t.outlet_id
      WHERE t.token_hash = $1 AND t.kind = 'hub'`,
    [tokenHash(token)],
  );
  const t = r.rows[0];
  if (!t) throw unauthorized('This PC is not connected. Connect it again from the TableOS app.', 'no_hub_token');
  if (!allowReplaced && (t.revoked_at || t.hub_terminal_id !== t.id)) throw new AppError(409, 'hub_replaced', REPLACED);
  return { terminalId: t.id as string, restaurantId: t.restaurant_id as string, outletId: t.outlet_id as string };
}

async function seen(hub: { terminalId: string; outletId: string }, now: Date) {
  await getOwnerPool().query(`UPDATE terminals SET last_seen_at = $2 WHERE id = $1`, [hub.terminalId, now]);
  // The hub's sync is the outlet's heartbeat for QR ordering.
  await getOwnerPool().query(`UPDATE outlets SET last_seen_at = $2 WHERE id = $1`, [hub.outletId, now]);
}

/** Cloud side of the outlet hub: connect, replace, snapshot, push and pull. */
export function hubCloudRoutes() {
  const r = new Hono<AppEnv>();

  async function connect(c: Context<AppEnv>, mode: 'connect' | 'restore') {
    const body = await json(c);
    const home = await ownerFromLogin(body);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 40) : 'Billing PC';
    const now = c.get('clock').now();
    const token = newToken();
    let oldPc: { name: string; lastSeenAt: string | null; queueSize: number | null } | null = null;
    const terminalId = await asAdmin(async (db) => {
      if (mode === 'connect') {
        // A connected PC keeps syncing and can be restored; only a new connection needs the feature.
        assertOn(await featuresFor(db, { restaurantId: home.restaurant_id, outletId: home.outlet_id }, now), 'offline_windows_app');
        await assertConnectable(db, home.outlet_id);
        await assertWithinLimit(db, home.restaurant_id, 'tills', now);
      }
      else {
        await db.query(`SELECT 1 FROM outlets WHERE id = $1 FOR UPDATE`, [home.outlet_id]);
        const was = await db.query(
          `SELECT t.name, t.last_seen_at, s.queue_size FROM outlets o JOIN terminals t ON t.id = o.hub_terminal_id
             LEFT JOIN hub_status s ON s.terminal_id = t.id WHERE o.id = $1`,
          [home.outlet_id],
        );
        const w = was.rows[0];
        if (w) oldPc = { name: w.name, lastSeenAt: w.last_seen_at ? new Date(w.last_seen_at).toISOString() : null, queueSize: w.queue_size };
      }
      return registerHub(db, { restaurantId: home.restaurant_id, outletId: home.outlet_id, name, tokenHash: tokenHash(token), now });
    });
    const snapshot = await withTenant({ restaurantId: home.restaurant_id, outletId: home.outlet_id }, (db) => buildSnapshot(db, home.outlet_id, terminalId, c.get('clock').now()));
    snapshot.entitlements = await issueEntitlements(getOwnerPool(), { restaurantId: home.restaurant_id, outletId: home.outlet_id, terminalId }, now);
    const old = oldPc as { queueSize: number | null } | null;
    const unsent = old?.queueSize ? ` The old PC had ${old.queueSize} changes not yet sent. If it can still start, connect it to the internet once: it hands them to TableOS support to check.` : '';
    return c.json({ token, terminalId, snapshot, oldPc, message: mode === 'connect' ? 'This PC is connected.' : `This outlet is restored on this PC.${unsent}` }, 201);
  }

  guardedInHandler('offline_windows_app');
  r.post('/hub/register', (c) => connect(c, 'connect'));
  r.post('/hub/restore', (c) => connect(c, 'restore'));

  r.get('/hub/snapshot', async (c) => {
    const hub = await hubOf(c);
    const now = c.get('clock').now();
    await seen(hub, now);
    const snapshot = await withTenant(hub, (db) => buildSnapshot(db, hub.outletId, hub.terminalId, now));
    snapshot.entitlements = await issueEntitlements(getOwnerPool(), hub, now);
    return c.json(snapshot);
  });

  r.post('/sync/push', async (c) => {
    const hub = await hubOf(c);
    const body = await json(c);
    const changes = body.changes;
    if (!Array.isArray(changes)) throw badRequest('Send changes as a list.', 'invalid_sync');
    if (changes.length > MAX_BATCH) throw badRequest(`Send at most ${MAX_BATCH} changes at a time.`, 'batch_too_large');
    const now = c.get('clock').now();
    // Never refused because a switch changed meanwhile: applied, and noted in the activity log (spec section 4).
    const features = await featuresFor(getOwnerPool(), { restaurantId: hub.restaurantId, outletId: hub.outletId }, now);
    const { closedShifts, offUses, ...out } = await withTenant(hub, (db) => applyPush(db, hub, changes as SyncChange[], features));
    if (offUses.length) await noteAppliedAfterOff(getOwnerPool(), hub, offUses, now);
    await seen(hub, now);
    for (const s of closedShifts) await queueDaySummary(hub.outletId, s.businessDate);
    return c.json(out);
  });

  r.get('/sync/pull', async (c) => {
    const hub = await hubOf(c);
    const now = c.get('clock').now();
    await seen(hub, now);
    const status = parseHubStatus(c.req.header('x-tableos-hub-status'));
    if (status) await withTenant(hub, (db) => recordHubStatus(db, hub, status, now));
    const pull = await withTenant(hub, (db) => pullChanges(db, hub.outletId, c.req.query('version') || undefined, now));
    return c.json({ ...pull, entitlements: await issueEntitlements(getOwnerPool(), hub, now) });
  });

  // A replaced PC hands over what it never sent. Nothing is applied; support reviews it (C6).
  r.post('/sync/orphaned', async (c) => {
    const hub = await hubOf(c, true);
    const body = await json(c);
    const changes = body.changes;
    if (!Array.isArray(changes)) throw badRequest('Send changes as a list.', 'invalid_sync');
    if (changes.length > MAX_BATCH) throw badRequest(`Send at most ${MAX_BATCH} changes at a time.`, 'batch_too_large');
    const kept = await withTenant(hub, (db) => keepOrphans(db, hub, changes as SyncChange[]));
    return c.json({ kept, received: changes.length });
  });

  return r;
}
