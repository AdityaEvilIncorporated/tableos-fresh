import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { AppError, invalid, notFound } from '../../core/errors.ts';
import { Limiter } from '../../core/limiter.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { backupStatus, listRuns } from '../../ops/backups.ts';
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
