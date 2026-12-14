import { ensureCounterSlots } from './counter.ts';
import { planState } from './plans.ts';
import { usesWhileOff, watchesUse, type OffUse } from './entitlements.ts';
import type { FeatureState } from '../shared/features.ts';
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
  await ensureCounterSlots(db, outlet.restaurant_id, outletId);
  const rows: Snapshot['rows'] = {};
  for (const t of CATALOG_TABLES) rows[t] = await catalogRows(db, t, outletId, outlet.restaurant_id);
  for (const t of [...OPERATIONAL_TABLES, ...COUNTER_TABLES]) {
    rows[t] = (await db.query(`SELECT * FROM ${t} WHERE outlet_id = $1`, [outletId])).rows;
  }
  return { restaurant, outlet, terminal, rows };
}

/** A cheap fingerprint of the cloud-owned rows, so an unchanged catalog is not sent every 15 seconds. */
async function catalogVersion(db: Db, outletId: string, restaurantId: string) {
  const parts: string[] = [];
  for (const t of [...CATALOG_TABLES, 'menu_item_overrides']) {
    const shared = CHAIN_TABLES.has(t);
    const r = await db.query(
      `SELECT count(*) AS n, max(updated_at) AS at FROM ${t} WHERE outlet_id = $1${shared ? ' OR (outlet_id IS NULL AND restaurant_id = $2)' : ''}`,
      shared ? [outletId, restaurantId] : [outletId],
    );
    parts.push(`${r.rows[0].n}:${r.rows[0].at ? new Date(r.rows[0].at).toISOString() : ''}`);
  }
  return parts.join('|');
}

/** Menu tables that hold chain rows (outlet_id NULL) as well as each outlet's own. */
const CHAIN_TABLES = new Set(['menu_categories', 'menu_items', 'item_variants', 'item_addons']);

/**
 * The catalog rows an outlet's hub holds. Chain rows arrive as if they were the outlet's own, with
 * the outlet's overrides applied: its price, GST rate and stock flag, and a chain item it does not
 * sell arrives deleted. The hub never needs to know about the chain.
 */
export async function catalogRows(db: Db, table: string, outletId: string, restaurantId: string) {
  if (!CHAIN_TABLES.has(table)) return (await db.query(`SELECT * FROM ${table} WHERE outlet_id = $1`, [outletId])).rows;
  if (table !== 'menu_items') {
    const r = await db.query(`SELECT * FROM ${table} WHERE outlet_id = $1 OR (outlet_id IS NULL AND restaurant_id = $2)`, [outletId, restaurantId]);
    return r.rows.map((x) => ({ ...x, outlet_id: outletId }));
  }
  const r = await db.query(
    `SELECT i.*, o.price_paise AS o_price, o.gst_rate AS o_gst, o.available AS o_available, o.out_of_stock AS o_stock, o.updated_at AS o_at
       FROM menu_items i LEFT JOIN menu_item_overrides o ON o.item_id = i.id AND o.outlet_id = $1
      WHERE i.outlet_id = $1 OR (i.outlet_id IS NULL AND i.restaurant_id = $2)`,
    [outletId, restaurantId],
  );
  return r.rows.map(({ o_price, o_gst, o_available, o_stock, o_at, ...i }) => {
    if (i.outlet_id != null) return i;
    const later = o_at && new Date(o_at) > new Date(i.updated_at) ? o_at : i.updated_at;
    return {
      ...i,
      outlet_id: outletId,
      price_paise: o_price ?? i.price_paise,
      gst_rate: o_gst ?? i.gst_rate,
      out_of_stock: o_stock ?? false,
      deleted_at: i.deleted_at ?? (o_available === false ? o_at : null),
      updated_at: later,
    };
  });
}

export async function pullChanges(db: Db, outletId: string, since: string | undefined, now = new Date()) {
  const outlet = (await db.query(`SELECT * FROM outlets WHERE id = $1`, [outletId])).rows[0];
  const restaurant = await hubRestaurant(db, (await db.query(`SELECT * FROM restaurants WHERE id = $1`, [outlet.restaurant_id])).rows[0], now);
  const version = await catalogVersion(db, outletId, outlet.restaurant_id);
  const catalog: Record<string, unknown[]> | null = version === since ? null : {};
  if (catalog) for (const t of CATALOG_TABLES) catalog[t] = await catalogRows(db, t, outletId, outlet.restaurant_id);
  const qrOrders = (await db.query(`SELECT * FROM qr_orders WHERE outlet_id = $1 AND status = 'pending'`, [outletId])).rows;
  const counters: Record<string, unknown[]> = {};
  for (const t of COUNTER_TABLES) counters[t] = (await db.query(`SELECT * FROM ${t} WHERE outlet_id = $1`, [outletId])).rows;
  return { version, restaurant, outlet, catalog, qrOrders, counters };
}

// jsonb columns arrive as JSON text from SQLite; objects are re-encoded so pg does not read them as SQL arrays.
const value = (v: unknown) => (v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);

/** Apply a pushed batch once: each change id is recorded in sync_receipts in the same transaction. */
export async function applyPush(
  db: Db, hub: { restaurantId: string; outletId: string; terminalId: string }, changes: SyncChange[],
  /** The outlet's features now: rows that used one which is off are still applied, and listed in offUses. */
  features: Record<string, FeatureState> | null = null,
) {
  // Counter orders made offline sit on slots the cloud makes the same way (src/shared/counter.ts).
  await ensureCounterSlots(db, hub.restaurantId, hub.outletId);
  let applied = 0;
  const offUses: OffUse[] = [];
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
      if (ch.entity === 'menu_items') {
        // A chain item's stock flag belongs to this outlet only: it goes in the outlet's override.
        const it = await db.query(`SELECT outlet_id, restaurant_id FROM menu_items WHERE id = $1`, [row.id]);
        if (it.rows[0] && it.rows[0].outlet_id == null && it.rows[0].restaurant_id === hub.restaurantId && 'out_of_stock' in row) {
          await db.query(
            `INSERT INTO menu_item_overrides(restaurant_id, outlet_id, item_id, out_of_stock) VALUES ($1, $2, $3, $4)
             ON CONFLICT (outlet_id, item_id) DO UPDATE SET out_of_stock = EXCLUDED.out_of_stock, updated_at = now()`,
            [hub.restaurantId, hub.outletId, row.id, value(row.out_of_stock) === true || row.out_of_stock === 1],
          );
          applied++;
          continue;
        }
      }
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
    if (features && watchesUse(ch.entity) && typeof row.id === 'string') {
      const key = usesWhileOff(features, ch.entity, row);
      if (key) {
        // Only when this change starts the use: a row the cloud already has with the same use was noted before.
        const old = (await db.query(`SELECT * FROM ${ch.entity} WHERE id = $1`, [row.id])).rows[0];
        if (!old || usesWhileOff(features, ch.entity, old) !== key) offUses.push({ entity: ch.entity, id: row.id, featureKey: key });
      }
    }
    const known = await pgColumns(db, ch.entity);
    const cols = Object.keys(row).filter((c) => known.has(c));
    const key = CONFLICT_KEY[ch.entity] ?? ['id'];
    const counter = COUNTER_COLUMN[ch.entity];
    const updates = cols
      .filter((c) => !key.includes(c) && !INSERT_ONLY.includes(ch.entity))
      .map((c) => (c === counter ? `${ident(c)} = GREATEST(${ch.entity}.${ident(c)}, EXCLUDED.${ident(c)})` : `${ident(c)} = EXCLUDED.${ident(c)}`));
    // Note when the hub's row replaces a cloud row that was changed after it (last write wins, but support should know).
    const watch = updates.length && key.length === 1 && key[0] === 'id' && cols.includes('id') && known.has('updated_at') && typeof row.updated_at === 'string';
    const up = await db.query(
      `${watch ? `WITH old AS (SELECT updated_at FROM ${ch.entity} WHERE id = $${cols.indexOf('id') + 1}) ` : ''}
       INSERT INTO ${ch.entity} (${cols.map(ident).join(', ')}) VALUES (${cols.map((_c, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (${key.map(ident).join(', ')}) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}
       ${watch ? 'RETURNING (SELECT updated_at FROM old) AS old_updated_at' : ''}`,
      cols.map((c) => value(row[c])),
    );
    const older = watch ? up.rows[0]?.old_updated_at : null;
    if (older && new Date(older).getTime() > Date.parse(String(row.updated_at))) {
      await db.query(
        `INSERT INTO sync_conflicts(restaurant_id, outlet_id, terminal_id, kind, entity, entity_id, change_id, details)
         VALUES ($1, $2, $3, 'overwrote_newer', $4, $5, $6, $7) ON CONFLICT (change_id, kind) WHERE change_id IS NOT NULL DO NOTHING`,
        [hub.restaurantId, hub.outletId, hub.terminalId, ch.entity, String(row.id), ch.changeId,
          JSON.stringify({ cloudUpdatedAt: new Date(older).toISOString(), hubUpdatedAt: row.updated_at })],
      );
    }
    applied++;
  }
  return { applied, received: changes.length, closedShifts, offUses };
}

/** What a Windows app says about itself on each pull (header X-TableOS-Hub-Status, JSON). Bad input is ignored. */
export interface HubStatus {
  appVersion: string;
  queueSize: number;
  oldestUnsyncedAt: string | null;
  sqliteBytes: number | null;
  lastBackupAt: string | null;
  lastError: string | null;
}

export function parseHubStatus(raw: string | undefined): HubStatus | null {
  if (!raw || raw.length > 2000) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const int = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 2 ** 52 ? x : null);
  const time = (x: unknown) => (typeof x === 'string' && x.length <= 40 && !Number.isNaN(Date.parse(x)) ? new Date(x).toISOString() : null);
  const text = (x: unknown, n: number) => (typeof x === 'string' ? x.slice(0, n) : null);
  return {
    appVersion: text(v.appVersion, 40) ?? '',
    queueSize: Math.min(int(v.queueSize) ?? 0, 2_000_000_000),
    oldestUnsyncedAt: time(v.oldestUnsyncedAt),
    sqliteBytes: int(v.sqliteBytes),
    lastBackupAt: time(v.lastBackupAt),
    lastError: text(v.lastError, 300),
  };
}

export async function recordHubStatus(db: Db, hub: { restaurantId: string; outletId: string; terminalId: string }, s: HubStatus, now: Date) {
  await db.query(
    `INSERT INTO hub_status(terminal_id, restaurant_id, outlet_id, app_version, queue_size, oldest_unsynced_at, sqlite_bytes, last_backup_at, last_error, reported_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (terminal_id) DO UPDATE SET app_version = EXCLUDED.app_version, queue_size = EXCLUDED.queue_size,
       oldest_unsynced_at = EXCLUDED.oldest_unsynced_at, sqlite_bytes = EXCLUDED.sqlite_bytes, last_backup_at = EXCLUDED.last_backup_at,
       last_error = EXCLUDED.last_error, reported_at = EXCLUDED.reported_at`,
    [hub.terminalId, hub.restaurantId, hub.outletId, s.appVersion, s.queueSize, s.oldestUnsyncedAt, s.sqliteBytes, s.lastBackupAt, s.lastError, now],
  );
}

/**
 * Changes a replaced PC still had unsent. They are never applied (the new PC owns the outlet and its invoice
 * numbers); they are kept as conflict reports for support to go through with the owner.
 */
export async function keepOrphans(db: Db, hub: { restaurantId: string; outletId: string; terminalId: string }, changes: SyncChange[]) {
  let kept = 0;
  for (const ch of changes) {
    if (!ch || typeof ch.changeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ch.changeId) || typeof ch.entity !== 'string' || !ch.row || typeof ch.row !== 'object') continue;
    const row = ch.row as Record<string, unknown>;
    const outletOf = ch.entity === 'outlets' ? row.id : row.outlet_id;
    if (outletOf !== undefined && outletOf !== hub.outletId) continue;
    const r = await db.query(
      `INSERT INTO sync_conflicts(restaurant_id, outlet_id, terminal_id, kind, entity, entity_id, change_id, details)
       VALUES ($1, $2, $3, 'replaced_pc', $4, $5, $6, $7) ON CONFLICT (change_id, kind) WHERE change_id IS NOT NULL DO NOTHING`,
      [hub.restaurantId, hub.outletId, hub.terminalId, ch.entity.slice(0, 60), String(row.id ?? '').slice(0, 80), ch.changeId, JSON.stringify({ op: ch.op ?? null, row })],
    );
    kept += r.rowCount ?? 0;
  }
  return kept;
}
