import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { AppError, invalid, notFound } from '../../core/errors.ts';
import { Limiter } from '../../core/limiter.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { backupStatus, finishRun, listRuns, startRun } from '../../ops/backups.ts';
import { dbHealth, listConflicts, listHubs } from '../../ops/db-health.ts';
import { checkRestaurant } from '../../ops/integrity.ts';
import { bumpSyncEpoch } from '../../ops/tenant-data.ts';
import { createExport, listExports, takeExport } from '../../ops/tenant-export.ts';
import { importExport } from '../../ops/tenant-export.ts';
import { recordAdminAudit, type AdminActor } from '../../services/admin-audit.ts';
import { issueInvite } from '../../services/restaurants.ts';
import { DELETE_WINDOW_DAYS, GST_NOTE, changeLifecycle, lifecycleView, purgeRestaurant, type Lifecycle } from '../../services/tenant-lifecycle.ts';
import { kickOutbox } from '../../server/mailer.ts';
import { asAdmin } from '../../db/tenant.ts';
import { recordAudit } from '../../services/audit.ts';
import type { AppEnv } from '../app.ts';
import { posOf, requirePos } from '../middleware/pos.ts';

/** What the database routes need from the control center routes (auth, roles, audit, transactions). */
export interface DbRouteKit {
  superOnly: MiddlewareHandler<any>;
  actor: (c: Context<any>) => AdminActor;
  now: (c: Context<any>) => Date;
  tx: <T>(fn: (db: pg.PoolClient) => Promise<T>) => Promise<T>;
  json: (c: Context) => Promise<Record<string, unknown>>;
  baseUrl: (c: Context) => string;
}

/** Work that removes or rewrites whole restaurants runs as the database owner (audit rows go with a purged restaurant). */
export async function asOwner<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getOwnerPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Data exports: 5 an hour per restaurant (each reads every row). */
const exportLimit = new Limiter(5, 3600_000);
export const resetExportLimits = () => exportLimit.clear();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function rateExport(restaurantId: string, now: Date) {
  if (exportLimit.blocked(restaurantId, now.getTime())) throw new AppError(429, 'too_many_exports', 'Five exports were made in the last hour. Download one of them, or wait an hour.');
  exportLimit.hit(restaurantId, now.getTime());
}

export function zipResponse(c: Context, file: Buffer, name: string, sha256: string) {
  c.header('content-type', 'application/zip');
  c.header('content-disposition', `attachment; filename="${name}"`);
  c.header('x-content-sha256', sha256);
  c.header('cache-control', 'no-store');
  return c.body(new Uint8Array(file));
}

export const exportName = (restaurant: string, at: Date) =>
  `tableos-${restaurant.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'restaurant'}-${at.toISOString().slice(0, 10)}.zip`;

/** Control center database pages, mounted under /admin (requireAdmin already ran). */
export function databaseRoutes(r: Hono<any>, kit: DbRouteKit) {
  // ---------- backups (C2): support admins may look ----------
  r.get('/admin/backups', async (c) => {
    c.header('cache-control', 'no-store');
    const db = getOwnerPool();
    const [status, runs] = await Promise.all([backupStatus(db, kit.now(c)), listRuns(db, c.req.query('kind'), 30)]);
    return c.json({ ...status, runs });
  });

  // ---------- DB health and hubs (C5, C6): every admin may look; query text for super admins only ----------
  const isSuper = (c: Context<any>) => c.get('admin')?.role === 'super_admin';
  r.get('/admin/db-health', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await dbHealth(getOwnerPool(), kit.now(c), isSuper(c)));
  });
  r.get('/admin/hubs', async (c) => {
    c.header('cache-control', 'no-store');
    const rid = c.req.query('restaurantId');
    return c.json({ hubs: await listHubs(getOwnerPool(), kit.now(c), rid && UUID.test(rid) ? rid : undefined) });
  });
  r.get('/admin/sync-conflicts', async (c) => {
    c.header('cache-control', 'no-store');
    const oid = c.req.query('outletId');
    const conflicts = await listConflicts(getOwnerPool(), { outletId: oid && UUID.test(oid) ? oid : undefined, open: c.req.query('all') !== '1' });
    return c.json({ conflicts });
  });
  r.post('/admin/sync-conflicts/:cid/resolve', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const cid = c.req.param('cid');
    if (!UUID.test(cid)) throw notFound('This conflict does not exist. Reload the list.');
    const body = await kit.json(c);
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
    if (!note) throw invalid({ note: 'Write what was done about it, for example "Owner re-entered the bill on the new PC".' });
    const actor = kit.actor(c);
    return c.json(await kit.tx(async (db) => {
      const x = await db.query(
        `UPDATE sync_conflicts SET resolved_at = $2, resolved_by = $3 WHERE id = $1 AND resolved_at IS NULL
         RETURNING restaurant_id, kind, entity, entity_id`,
        [cid, at, actor.email],
      );
      if (!x.rowCount) throw notFound('This conflict does not exist or is already resolved. Reload the list.');
      const k = x.rows[0];
      await recordAdminAudit(db, {
        actor, action: 'sync.conflict_resolved', restaurantId: k.restaurant_id, target: `${k.entity} ${k.entity_id}`,
        summary: `Resolved a ${k.kind === 'replaced_pc' ? 'replaced PC' : 'sync'} conflict: ${note}`, details: { conflictId: cid, kind: k.kind, note }, at,
      });
      return { message: 'Marked as resolved.' };
    }));
  });
  // Force a resync: the outlet's Windows app sends again every change from the last hours, and the cloud keeps what it lacks.
  r.post('/admin/outlets/:oid/resync', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const oid = c.req.param('oid');
    if (!UUID.test(oid)) throw notFound('This outlet does not exist. Reload the page.');
    const body = await kit.json(c);
    const hours = body.hours === undefined ? 24 : Number(body.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw invalid({ hours: 'Choose between 1 and 168 hours (7 days).' });
    return c.json(await kit.tx(async (db) => {
      const o = await db.query(`SELECT o.id, o.code, o.restaurant_id, o.hub_terminal_id FROM outlets o WHERE o.id = $1`, [oid]);
      if (!o.rowCount) throw notFound('This outlet does not exist. Reload the page.');
      const out = o.rows[0];
      if (!out.hub_terminal_id) throw new AppError(409, 'no_hub', 'This outlet has no Windows app, so there is nothing to resync.');
      const since = new Date(at.getTime() - hours * 3600_000);
      await bumpSyncEpoch(db, since, out.restaurant_id, out.id);
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'outlet.resync', restaurantId: out.restaurant_id, target: out.code,
        summary: `Asked the Windows app at ${out.code} to send the last ${hours} hours again.`, details: { outletId: out.id, hours }, at,
      });
      return { message: `The Windows app at ${out.code} sends the last ${hours} hours again on its next sync (within a minute when it is online).` };
    }));
  });

  // Break glass (C7): a super admin writes why before connecting to the database directly (Cloud SQL Studio, gcloud sql connect).
  r.post('/admin/break-glass', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const body = await kit.json(c);
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 10 || reason.length > 500) throw invalid({ reason: 'Write why you need direct database access (10 to 500 characters).' });
    const rid = typeof body.restaurantId === 'string' && UUID.test(body.restaurantId) ? body.restaurantId : null;
    await kit.tx(async (db) => {
      if (rid) await restaurantOf(db, rid);
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'database.break_glass', restaurantId: rid, target: 'database',
        summary: `Direct database access: ${reason}`, details: { reason }, at,
      });
    });
    return c.json({ message: 'Recorded. Connect with your own Google account (Cloud SQL Studio or gcloud sql connect), never the app password.' });
  });

  // ---------- data checks (C5) ----------
  const integrityLimit = new Limiter(10, 3600_000);
  r.post('/admin/restaurants/:id/integrity', async (c) => {
    const at = kit.now(c);
    const id = c.req.param('id');
    if (integrityLimit.blocked(id, at.getTime())) throw new AppError(429, 'too_many_checks', 'This restaurant was checked 10 times in the last hour. Wait a while.');
    integrityLimit.hit(id, at.getTime());
    const db = getOwnerPool();
    const rest = await restaurantOf(db, id);
    const run = await startRun(db, 'integrity', rest.name, { restaurantId: rest.id, by: kit.actor(c).email }, at);
    const checks = await checkRestaurant(db, rest.id);
    const ok = checks.every((x) => x.ok);
    await finishRun(db, run, { ok, checks, details: { failed: ok ? [] : [{ restaurantId: rest.id, name: rest.name, checks: checks.filter((x) => !x.ok).map((x) => x.name) }] } }, new Date());
    return c.json({ ok, checks, message: ok ? 'No problems found.' : 'Some checks failed. Each one lists examples.' });
  });

  // ---------- restaurant data (C4): super admins only ----------
  const restaurantOf = async (db: Pick<pg.PoolClient, 'query'>, id: string) => {
    if (!UUID.test(id)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
    const x = await db.query(`SELECT id, name, status, archived_at, deleted_at, delete_after FROM restaurants WHERE id = $1`, [id]);
    if (!x.rowCount) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
    return x.rows[0];
  };

  r.get('/admin/restaurants/:id/data', kit.superOnly, async (c) => {
    c.header('cache-control', 'no-store');
    const db = getOwnerPool();
    const rest = await restaurantOf(db, c.req.param('id'));
    return c.json({ ...lifecycleView(rest), name: rest.name, exports: await listExports(db, rest.id), deleteWindowDays: DELETE_WINDOW_DAYS, gstNote: GST_NOTE });
  });

  r.post('/admin/restaurants/:id/exports', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const out = await kit.tx(async (db) => {
      const rest = await restaurantOf(db, c.req.param('id'));
      rateExport(rest.id, at);
      const made = await createExport(db, rest.id, { kind: 'admin', who: kit.actor(c).email }, at);
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'restaurant.data_exported', restaurantId: rest.id, target: rest.name,
        summary: `Data export of ${rest.name} made (${made.sizeBytes} bytes).`, details: { exportId: made.id, sha256: made.sha256 }, at,
      });
      return made;
    });
    return c.json({ export: out, message: 'Export ready. Download it within 7 days.' }, 201);
  });

  r.get('/admin/restaurants/:id/exports/:eid/download', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const out = await kit.tx(async (db) => {
      const rest = await restaurantOf(db, c.req.param('id'));
      const f = await takeExport(db, rest.id, c.req.param('eid'), at);
      if (!f) throw notFound('This export has expired or does not exist. Make a new one.');
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'restaurant.export_downloaded', restaurantId: rest.id, target: rest.name,
        summary: `Data export of ${rest.name} downloaded.`, details: { exportId: c.req.param('eid'), sha256: f.sha256 }, at,
      });
      return { ...f, name: rest.name as string };
    });
    return zipResponse(c, out.file, exportName(out.name, out.createdAt), out.sha256);
  });

  const LIFECYCLE: Record<string, Lifecycle> = { archive: 'archive', delete: 'delete', restore: 'restore' };
  for (const [path, action] of Object.entries(LIFECYCLE)) {
    r.post(`/admin/restaurants/:id/${path}`, kit.superOnly, async (c) => {
      const at = kit.now(c);
      const id = c.req.param('id');
      const out = await kit.tx(async (db) => {
        const rest = await restaurantOf(db, id);
        const done = await changeLifecycle(db, rest.id, action, at);
        await recordAdminAudit(db, {
          actor: kit.actor(c), action: `restaurant.${action === 'delete' ? 'deleted' : action === 'archive' ? 'archived' : 'restored'}`,
          restaurantId: rest.id, target: rest.name, summary: done.summary, details: { from: done.from }, at,
        });
        return { ...lifecycleView((await db.query(`SELECT status, archived_at, deleted_at, delete_after FROM restaurants WHERE id = $1`, [rest.id])).rows[0]), message: done.summary };
      });
      return c.json(out);
    });
  }

  r.post('/admin/restaurants/:id/purge', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const body = await kit.json(c);
    const id = c.req.param('id');
    const out = await asOwner(async (db) => {
      const gone = await purgeRestaurant(db, id, body.confirmName, at);
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'restaurant.purged', restaurantId: null, target: gone.name,
        summary: `${gone.name} removed for good (${gone.rows} rows, ${gone.accounts} owner account(s)).`,
        details: { restaurantId: id, exportSha256: gone.exportSha256 }, at,
      });
      return gone;
    });
    return c.json({ message: `${out.name} was removed for good.`, rows: out.rows });
  });

  // Upload a TableOS export (zip body). ?mode=move|clone&ownerEmail=…; clone also needs name, gstin and codes=AB,CD.
  r.post('/admin/imports', kit.superOnly, async (c) => {
    const at = kit.now(c);
    const q = c.req.query();
    const mode = q.mode === 'move' || q.mode === 'clone' ? q.mode : null;
    const ownerEmail = (q.ownerEmail ?? '').trim().toLowerCase();
    const fields: Record<string, string> = {};
    if (!mode) fields.mode = 'Choose Move or Clone.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) fields.ownerEmail = 'Enter the owner email for the new invite.';
    if (Object.keys(fields).length) throw invalid(fields);
    const buf = Buffer.from(await c.req.arrayBuffer());
    if (!buf.length) throw invalid({ file: 'Choose the export zip to upload.' });
    const out = await asOwner(async (db) => {
      if ((await db.query(`SELECT 1 FROM "user" WHERE lower(email) = $1`, [ownerEmail])).rowCount) {
        throw invalid({ ownerEmail: 'An account with this email already exists. Use another email for the owner.' });
      }
      const done = await importExport(db, buf, mode!, { name: q.name, gstin: q.gstin, outletCodes: (q.codes ?? '').split(',').map((s) => s.trim()).filter(Boolean) });
      const invite = await issueInvite(db, { id: done.restaurantId, name: done.name }, ownerEmail, kit.baseUrl(c), at);
      await recordAdminAudit(db, {
        actor: kit.actor(c), action: 'restaurant.imported', restaurantId: done.restaurantId, target: done.name,
        summary: `${done.name} imported (${mode}) with ${Object.values(done.counts).reduce((a, n) => a + n, 0)} rows; owner invite for ${ownerEmail}.`,
        details: { mode, counts: done.counts }, at,
      });
      return { ...done, invite };
    });
    kickOutbox();
    return c.json({ restaurantId: out.restaurantId, name: out.name, counts: out.counts, inviteLink: out.invite.link, invite: out.invite, message: `${out.name} imported. Staff set new PINs; send the owner the invite.` }, 201);
  });
  return kit;
}

/** Owners take their own data: make an export and download it (owner PIN, browser POS, cloud only). */
export function ownerDataRoutes() {
  const r = new Hono<AppEnv>();
  r.use('/data/*', requirePos('staff.manage'));
  r.get('/data/exports', async (c) => {
    const p = posOf(c);
    c.header('cache-control', 'no-store');
    return c.json({ exports: await asAdmin((db) => listExports(db, p.restaurantId)), gstNote: GST_NOTE });
  });
  r.post('/data/exports', async (c) => {
    const p = posOf(c);
    const at = c.get('clock').now();
    const made = await asAdmin(async (db) => {
      rateExport(p.restaurantId, at);
      const out = await createExport(db, p.restaurantId, { kind: 'owner', who: p.staff.name }, at);
      await recordAudit(db, {
        restaurantId: p.restaurantId, outletId: p.outletId, staffId: p.staff.id, action: 'data.exported', entity: 'restaurant',
        entityId: p.restaurantId, summary: `Data export made by ${p.staff.name}.`, details: { exportId: out.id, sha256: out.sha256 }, at,
      });
      return out;
    });
    return c.json({ export: made, message: 'Export ready. Download it within 7 days.' }, 201);
  });
  r.get('/data/exports/:eid/download', async (c) => {
    const p = posOf(c);
    const at = c.get('clock').now();
    const f = await asAdmin(async (db) => {
      const got = await takeExport(db, p.restaurantId, c.req.param('eid'), at);
      if (!got) throw notFound('This export has expired or does not exist. Make a new one.');
      await recordAudit(db, {
        restaurantId: p.restaurantId, outletId: p.outletId, staffId: p.staff.id, action: 'data.export_downloaded', entity: 'restaurant',
        entityId: p.restaurantId, summary: `Data export downloaded by ${p.staff.name}.`, details: { exportId: c.req.param('eid') }, at,
      });
      return got;
    });
    return zipResponse(c, f.file, exportName(p.restaurantName, f.createdAt), f.sha256);
  });
  return r;
}
