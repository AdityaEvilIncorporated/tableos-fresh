import type { SqliteDb } from '../db/sqlite.ts';
import type { SignedEntitlements } from '../shared/entitlements.ts';
import {
  CATALOG_TABLES, CONFLICT_KEY, COUNTER_COLUMN, COUNTER_TABLES, OPERATIONAL_TABLES, PARTIAL_PUSH, PUSH_TABLES, type Snapshot,
} from '../db/sync-tables.ts';

/** Settings the hub keeps in its own database, so a backup carries them too. */
export type MetaKey =
  | 'server_url' | 'token' | 'terminal_id' | 'restaurant_id' | 'outlet_id' | 'pairing_code'
  | 'catalog_version' | 'needs_resync' | 'replaced' | 'applying' | 'last_sync_at' | 'sync_epoch' | 'orphans_sent'
  | 'entitlements' | 'entitlements_received_at' | 'entitlements_seen' | 'clock_high_water';

export function getMeta(db: SqliteDb, key: MetaKey): string | null {
  const r = db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(key) as { value: string | null } | undefined;
  return r?.value ?? null;
}
export function setMeta(db: SqliteDb, key: MetaKey, value: string | null) {
  if (value === null) db.prepare('DELETE FROM hub_meta WHERE key = ?').run(key);
  else db.prepare('INSERT INTO hub_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

const columnCache = new WeakMap<SqliteDb, Map<string, string[]>>();
export function sqliteColumns(db: SqliteDb, table: string): string[] {
  let m = columnCache.get(db);
  if (!m) columnCache.set(db, (m = new Map()));
  let cols = m.get(table);
  if (!cols) {
    cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    m.set(table, cols);
  }
  return cols;
}

const UUID = `(SELECT lower(substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12)) FROM (SELECT hex(randomblob(16)) AS h))`;
const NOT_APPLYING = `NOT EXISTS (SELECT 1 FROM hub_meta WHERE key = 'applying')`;

/**
 * Every write to an outlet-owned table queues one change in the same transaction, so nothing
 * saved can be missed by sync. Rows written while applying cloud data are not queued.
 */
export function ensureSyncTriggers(db: SqliteDb) {
  const sql: string[] = [];
  for (const t of PUSH_TABLES) {
    const cols = sqliteColumns(db, t);
    const key = CONFLICT_KEY[t] ? CONFLICT_KEY[t].map((k) => `NEW.${k}`).join(` || ':' || `) : 'NEW.id';
    const json = `json_object(${cols.map((c) => `'${c}', NEW.${c}`).join(', ')})`;
    for (const op of ['insert', 'update'] as const) {
      sql.push(`CREATE TRIGGER IF NOT EXISTS sync_${t}_${op} AFTER ${op.toUpperCase()} ON ${t} WHEN ${NOT_APPLYING}
        BEGIN INSERT INTO sync_queue(change_id, entity, entity_id, op, row_json) VALUES (${UUID}, '${t}', ${key}, '${op}', ${json}); END;`);
    }
  }
  for (const [t, partial] of Object.entries(PARTIAL_PUSH)) {
    const pairs: [string, string][] = [['id', 'NEW.id'], ['outlet_id', t === 'outlets' ? 'NEW.id' : 'NEW.outlet_id'], ...partial.map((c): [string, string] => [c, `NEW.${c}`])];
    if (t === 'outlets') pairs.push(['updated_at', 'NEW.updated_at']);
    const json = `json_object(${pairs.map(([k, v]) => `'${k}', ${v}`).join(', ')})`;
    sql.push(`CREATE TRIGGER IF NOT EXISTS sync_${t}_partial AFTER UPDATE OF ${partial.join(', ')} ON ${t} WHEN ${NOT_APPLYING}
      BEGIN INSERT INTO sync_queue(change_id, entity, entity_id, op, row_json) VALUES (${UUID}, '${t}', NEW.id, 'update', ${json}); END;`);
  }
  db.exec(sql.join('\n'));
}

function sqlValue(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

type Mode = 'replace' | 'ignore';
/** Upsert one row that came from the cloud. Counters only move forward. */
/**
 * The hub knows two states: active, or blocked (suspended). Draft counts as active; archived and deleted restaurants
 * are blocked like a suspended one (the SQLite CHECK keeps the original two values).
 */
export function hubRestaurant(row: Record<string, unknown>) {
  const status = row.status === 'suspended' || row.status === 'archived' || row.status === 'deleted' ? 'suspended' : 'active';
  return { ...row, status };
}

export function upsertRow(db: SqliteDb, table: string, row: Record<string, unknown>, mode: Mode = 'replace') {
  const known = sqliteColumns(db, table);
  const cols = Object.keys(row).filter((c) => known.includes(c));
  if (!cols.length) return;
  const key = CONFLICT_KEY[table] ?? ['id'];
  const counter = COUNTER_COLUMN[table];
  const sets = cols
    .filter((c) => !key.includes(c))
    .map((c) => (c === counter ? `${c} = max(${c}, excluded.${c})` : `${c} = excluded.${c}`));
  const action = mode === 'ignore' || !sets.length ? 'NOTHING' : `UPDATE SET ${sets.join(', ')}`;
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT (${key.join(', ')}) DO ${action}`).run(
    ...cols.map((c) => sqlValue(row[c])),
  );
}

/** Run fn with change capture off, inside the caller's transaction. */
export function applying(db: SqliteDb, fn: () => void) {
  db.pragma('defer_foreign_keys = ON');
  setMeta(db, 'applying', '1');
  try {
    fn();
  } finally {
    setMeta(db, 'applying', null);
  }
}

/** Load a full snapshot from the cloud (connect, replacement PC, or the first sync after a restore). */
export function applySnapshot(db: SqliteDb, snap: Snapshot) {
  applying(db, () => {
    upsertRow(db, 'restaurants', hubRestaurant(snap.restaurant));
    upsertRow(db, 'outlets', snap.outlet);
    upsertRow(db, 'terminals', snap.terminal);
    for (const t of [...CATALOG_TABLES, ...OPERATIONAL_TABLES, ...COUNTER_TABLES]) {
      for (const row of snap.rows[t] ?? []) upsertRow(db, t, row);
    }
  });
}

export interface Pull {
  version: string;
  restaurant: Record<string, unknown>;
  outlet: Record<string, unknown>;
  catalog: Record<string, Record<string, unknown>[]> | null;
  qrOrders: Record<string, unknown>[];
  counters: Record<string, Record<string, unknown>[]>;
  entitlements?: SignedEntitlements;
}

/** Apply what the cloud owns: restaurant status, printer settings when newer, catalog, new QR orders and counters. */
export function applyPull(db: SqliteDb, p: Pull) {
  applying(db, () => {
    upsertRow(db, 'restaurants', hubRestaurant(p.restaurant));
    const local = db.prepare('SELECT updated_at FROM outlets WHERE id = ?').get(p.outlet.id) as { updated_at: string } | undefined;
    const cloudAt = new Date(String(p.outlet.updated_at)).getTime();
    const { hub_terminal_id: _h, last_seen_at: _l, ...outlet } = p.outlet;
    if (!local || cloudAt > new Date(local.updated_at).getTime()) upsertRow(db, 'outlets', outlet);
    if (p.catalog) for (const t of CATALOG_TABLES) for (const row of p.catalog[t] ?? []) upsertRow(db, t, row);
    // A QR order decided here keeps its decision; only new ones are added.
    for (const q of p.qrOrders) upsertRow(db, 'qr_orders', q, 'ignore');
    for (const t of COUNTER_TABLES) for (const row of p.counters[t] ?? []) upsertRow(db, t, row);
  });
  setMeta(db, 'catalog_version', p.version);
}
