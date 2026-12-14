import type pg from 'pg';
import { hubContext } from './context.ts';
import { getAppPool, getOwnerPool } from './pg.ts';

export interface Tenant {
  restaurantId: string;
  outletId?: string;
}

/**
 * Run fn in a transaction as role tableos_app with the tenant set, so row-level security
 * limits every statement to that restaurant. Rolls back if fn throws.
 */
export async function withTenant<T>(tenant: Tenant, fn: (db: pg.PoolClient) => Promise<T>, pool?: pg.Pool): Promise<T> {
  // The hub holds one outlet; SQLite has no row-level security, and services filter by outlet.
  const hub = hubContext();
  if (hub && !pool) return hub.store.tx((tx) => fn(tx as unknown as pg.PoolClient));
  pool ??= getAppPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE tableos_app');
    await client.query("SELECT set_config('app.restaurant_id', $1, true), set_config('app.outlet_id', $2, true)", [
      tenant.restaurantId,
      tenant.outletId ?? '',
    ]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const adminRoleKnown = new WeakMap<pg.Pool, boolean>();

/** Whether role tableos_admin exists (migration 030); cached per pool. TABLEOS_ADMIN_ROLE=off skips it. */
async function useAdminRole(pool: pg.Pool, client: pg.PoolClient): Promise<boolean> {
  if (process.env.TABLEOS_ADMIN_ROLE === 'off') return false;
  let known = adminRoleKnown.get(pool);
  if (known === undefined) {
    const r = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'tableos_admin'`);
    known = Boolean(r.rowCount);
    if (known) adminRoleKnown.set(pool, known);
  }
  return known;
}

/**
 * Run fn in a transaction for the control center and global lookups. Uses role tableos_admin:
 * every table through its admin_all policy, but no DDL and no changes to audit rows.
 */
export async function asAdmin<T>(fn: (db: pg.PoolClient) => Promise<T>, pool?: pg.Pool): Promise<T> {
  const hub = hubContext();
  if (hub && !pool) return hub.store.tx((tx) => fn(tx as unknown as pg.PoolClient));
  pool ??= getOwnerPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (await useAdminRole(pool, client)) await client.query('SET LOCAL ROLE tableos_admin');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Public QR lookup: table code -> tenant. Global lookup on the owner connection. */
export async function resolveTableCode(code: string, pool: pg.Pool = getOwnerPool()) {
  const r = await pool.query<{ table_id: string; restaurant_id: string; outlet_id: string; restaurant_status: string }>(
    `SELECT t.id AS table_id, t.restaurant_id, t.outlet_id, r.status AS restaurant_status
       FROM tables t JOIN restaurants r ON r.id = t.restaurant_id
      WHERE t.code = $1 AND t.deleted_at IS NULL AND t.kind = 'table' AND r.status NOT IN ('archived', 'deleted')`,
    [code],
  );
  return r.rows[0] ?? null;
}
