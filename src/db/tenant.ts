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

/** Run fn in a transaction on the owner connection (control center and global lookups only). */
export async function asAdmin<T>(fn: (db: pg.PoolClient) => Promise<T>, pool?: pg.Pool): Promise<T> {
  const hub = hubContext();
  if (hub && !pool) return hub.store.tx((tx) => fn(tx as unknown as pg.PoolClient));
  pool ??= getOwnerPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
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
      WHERE t.code = $1 AND t.deleted_at IS NULL`,
    [code],
  );
  return r.rows[0] ?? null;
}
