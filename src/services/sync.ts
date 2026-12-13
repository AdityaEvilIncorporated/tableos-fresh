import { planState } from './plans.ts';
import type pg from 'pg';
import { AppError, conflict } from '../core/errors.ts';
import {
  CATALOG_TABLES, CONFLICT_KEY, INSERT_ONLY, COUNTER_COLUMN, COUNTER_TABLES, OPERATIONAL_TABLES, PARTIAL_PUSH, PUSH_TABLES,
  type Snapshot, type SyncChange,
} from '../db/sync-tables.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const ALREADY_CONNECTED = 'This outlet already has a Windows app. Use Restore this outlet on this PC to replace it.';
export const NOT_CLEAR = 'Close open orders, unpaid bills and the open shift in the browser POS before connecting this PC.';
export const REPLACED = 'This PC was replaced by another PC. Contact the owner to reconnect it.';
export const VIEW_ONLY = 'This outlet uses the TableOS Windows app. Orders and bills are view-only here.';

const columns = new Map<string, Set<string>>();
async function pgColumns(db: Db, table: string) {
  let set = columns.get(table);
  if (!set) {
    const r = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [table]);
    set = new Set(r.rows.map((x) => x.column_name as string));
    if (set.size) columns.set(table, set);
  }
  return set;
}
const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new AppError(422, 'invalid_sync', `Unknown column ${s}.`);
  return `"${s}"`;
};

/** Refusals for Connect this PC, checked in the order the owner should fix them. */
export async function assertConnectable(db: Db, outletId: string) {
  const o = await db.query(`SELECT hub_terminal_id FROM outlets WHERE id = $1 FOR UPDATE`, [outletId]);
  if (o.rows[0]?.hub_terminal_id) throw conflict(ALREADY_CONNECTED, 'hub_exists');
  const busy = await db.query(
    `SELECT (SELECT count(*) FROM orders WHERE outlet_id = $1 AND status IN ('open', 'billed'))
          + (SELECT count(*) FROM bills WHERE outlet_id = $1 AND status = 'unpaid')
          + (SELECT count(*) FROM shifts WHERE outlet_id = $1 AND closed_at IS NULL) AS n`,
    [outletId],
  );
  if (Number(busy.rows[0].n) > 0) throw conflict(NOT_CLEAR, 'outlet_busy');
}

/** Make a hub terminal the outlet's single writer; any earlier hub terminal is revoked. */
export async function registerHub(db: Db, p: { restaurantId: string; outletId: string; name: string; tokenHash: string; now: Date }) {
  await db.query(`UPDATE terminals SET revoked_at = $2 WHERE outlet_id = $1 AND kind = 'hub' AND revoked_at IS NULL`, [p.outletId, p.now]);
  const t = await db.query(
    `INSERT INTO terminals(restaurant_id, outlet_id, kind, name, token_hash, last_seen_at) VALUES ($1, $2, 'hub', $3, $4, $5) RETURNING id`,
    [p.restaurantId, p.outletId, p.name, p.tokenHash, p.now],
  );
  const id = t.rows[0].id as string;
  await db.query(`UPDATE outlets SET hub_terminal_id = $2, last_seen_at = $3, updated_at = now() WHERE id = $1`, [p.outletId, id, p.now]);
  return id;
}

/** The hub's SQLite schema predates optional GSTIN/FSSAI (a restaurant not registered for GST has none): send empty text. */
async function hubRestaurant(db: Db, r: Record<string, unknown>, now: Date) {
  // The plan state is worked out now, so a plan that just ran out reaches the hub at this sync.
  const plan = await planState(db, r.id as string, now);
  return { ...r, gstin: r.gstin ?? '', fssai: r.fssai ?? '', plan_state: plan ?? 'active' };
}

/** Everything the outlet's hub holds: catalog, history, open work and counters. */
export async function buildSnapshot(db: Db, outletId: string, terminalId: string, now = new Date()): Promise<Snapshot> {
  const outlet = (await db.query(`SELECT * FROM outlets WHERE id = $1`, [outletId])).rows[0];
  const restaurant = await hubRestaurant(db, (await db.query(`SELECT * FROM restaurants WHERE id = $1`, [outlet.restaurant_id])).rows[0], now);
  const terminal = (await db.query(`SELECT id, restaurant_id, outlet_id, kind, name, token_hash, created_at FROM terminals WHERE id = $1`, [terminalId])).rows[0];
  const rows: Snapshot['rows'] = {};
  for (const t of [...CATALOG_TABLES, ...OPERATIONAL_TABLES, ...COUNTER_TABLES]) {
    rows[t] = (await db.query(`SELECT * FROM ${t} WHERE outlet_id = $1`, [outletId])).rows;
  }
  return { restaurant, outlet, terminal, rows };
}

/** A cheap fingerprint of the cloud-owned rows, so an unchanged catalog is not sent every 15 seconds. */
async function catalogVersion(db: Db, outletId: string) {
  const parts: string[] = [];
  for (const t of CATALOG_TABLES) {
    const r = await db.query(`SELECT count(*) AS n, max(updated_at) AS at FROM ${t} WHERE outlet_id = $1`, [outletId]);
    parts.push(`${r.rows[0].n}:${r.rows[0].at ? new Date(r.rows[0].at).toISOString() : ''}`);
  }
  return parts.join('|');
}

export async function pullChanges(db: Db, outletId: string, since: string | undefined, now = new Date()) {
  const outlet = (await db.query(`SELECT * FROM outlets WHERE id = $1`, [outletId])).rows[0];
  const restaurant = await hubRestaurant(db, (await db.query(`SELECT * FROM restaurants WHERE id = $1`, [outlet.restaurant_id])).rows[0], now);
  const version = await catalogVersion(db, outletId);
  const catalog: Record<string, unknown[]> | null = version === since ? null : {};
  if (catalog) for (const t of CATALOG_TABLES) catalog[t] = (await db.query(`SELECT * FROM ${t} WHERE outlet_id = $1`, [outletId])).rows;
  const qrOrders = (await db.query(`SELECT * FROM qr_orders WHERE outlet_id = $1 AND status = 'pending'`, [outletId])).rows;
  const counters: Record<string, unknown[]> = {};
  for (const t of COUNTER_TABLES) counters[t] = (await db.query(`SELECT * FROM ${t} WHERE outlet_id = $1`, [outletId])).rows;
  return { version, restaurant, outlet, catalog, qrOrders, counters };
}

// jsonb columns arrive as JSON text from SQLite; objects are re-encoded so pg does not read them as SQL arrays.
const value = (v: unknown) => (v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);

/** Apply a pushed batch once: each change id is recorded in sync_receipts in the same transaction. */
export async function applyPush(db: Db, hub: { restaurantId: string; outletId: string; terminalId: string }, changes: SyncChange[]) {
  let applied = 0;
  /** Shifts this batch closed, so the owner's day summary can be emailed. */
  const closedShifts: { id: string; businessDate: string }[] = [];
  for (const ch of changes) {
    if (!ch || typeof ch.changeId !== 'string' || typeof ch.entity !== 'string' || !ch.row || typeof ch.row !== 'object') {
      throw new AppError(422, 'invalid_sync', 'A change in the batch is malformed. Restart the TableOS app so it sends its changes again.');
    }
    const partial = PARTIAL_PUSH[ch.entity];
    if (!partial && !(PUSH_TABLES as readonly string[]).includes(ch.entity)) throw new AppError(422, 'invalid_sync', `The hub cannot change ${ch.entity}.`);
    const fresh = await db.query(`INSERT INTO sync_receipts(change_id, terminal_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING change_id`, [
      ch.changeId, hub.terminalId,
    ]);
    if (!fresh.rowCount) continue;
    const row = ch.row;
    const outletOf = ch.entity === 'outlets' ? row.id : row.outlet_id;
    if (outletOf !== hub.outletId) throw new AppError(403, 'wrong_outlet', 'This hub can only send changes for its own outlet.');

    if (partial) {
      const cols = partial.filter((c) => c in row);
      if (!cols.length) continue;
      const sets = cols.map((c, i) => `${ident(c)} = $${i + 2}`).join(', ');
      // A printer change made later online wins over an older one from the hub.
      const n = cols.length + 2;
      const guard = ch.entity === 'outlets' ? (row.updated_at ? ` AND updated_at <= $${n}` : '') : ` AND outlet_id = $${n}`;
      const params = [row.id, ...cols.map((c) => value(row[c])), ...(guard ? [ch.entity === 'outlets' ? row.updated_at : hub.outletId] : [])];
      await db.query(`UPDATE ${ch.entity} SET ${sets}${ch.entity === 'outlets' ? ', updated_at = now()' : ''} WHERE id = $1${guard}`, params);
      applied++;
      continue;
    }
    if (ch.entity === 'shifts' && row.closed_at) {
      const was = await db.query(`SELECT closed_at FROM shifts WHERE id = $1`, [row.id]);
      if (!was.rows[0]?.closed_at) closedShifts.push({ id: String(row.id), businessDate: String(row.business_date) });
    }
    const known = await pgColumns(db, ch.entity);
    const cols = Object.keys(row).filter((c) => known.has(c));
    const key = CONFLICT_KEY[ch.entity] ?? ['id'];
    const counter = COUNTER_COLUMN[ch.entity];
    const updates = cols
      .filter((c) => !key.includes(c) && !INSERT_ONLY.includes(ch.entity))
      .map((c) => (c === counter ? `${ident(c)} = GREATEST(${ch.entity}.${ident(c)}, EXCLUDED.${ident(c)})` : `${ident(c)} = EXCLUDED.${ident(c)}`));
    await db.query(
      `INSERT INTO ${ch.entity} (${cols.map(ident).join(', ')}) VALUES (${cols.map((_c, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (${key.map(ident).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`,
      cols.map((c) => value(row[c])),
    );
    applied++;
  }
  return { applied, received: changes.length, closedShifts };
}
