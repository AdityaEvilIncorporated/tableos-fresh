import type { Context, Hono, MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { getOwnerPool } from '../../db/pg.ts';
import { backupStatus, listRuns } from '../../ops/backups.ts';
import type { AdminActor } from '../../services/admin-audit.ts';

/** What the database routes need from the control center routes (auth, roles, audit, transactions). */
export interface DbRouteKit<E extends { Variables: any }> {
  superOnly: MiddlewareHandler<E>;
  actor: (c: Context<E>) => AdminActor;
  now: (c: Context<E>) => Date;
  tx: <T>(fn: (db: pg.PoolClient) => Promise<T>) => Promise<T>;
  json: (c: Context) => Promise<Record<string, unknown>>;
}

/** Control center database pages: backups (C2); later restore, tenant data, health and hubs. Mounted under /admin. */
export function databaseRoutes<E extends { Variables: any }>(r: Hono<E>, kit: DbRouteKit<E>) {
  // Support admins may look (read-only); every change is super admin only.
  r.get('/admin/backups', async (c) => {
    c.header('cache-control', 'no-store');
    const db = getOwnerPool();
    const [status, runs] = await Promise.all([backupStatus(db, kit.now(c)), listRuns(db, c.req.query('kind'), 30)]);
    return c.json({ ...status, runs });
  });
  return kit;
}
