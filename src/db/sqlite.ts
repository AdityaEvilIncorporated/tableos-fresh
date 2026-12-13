import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { hashPin, pinLookup } from '../core/pin.ts';
import { SEED, ids, seedPinKey } from './seed-data.ts';

export type SqliteDb = Database.Database;

const here = path.dirname(fileURLToPath(import.meta.url));
const SQLITE_MIGRATIONS = [path.join(here, 'migrations/sqlite'), path.resolve(here, '../../src/db/migrations/sqlite')].find((d) => {
  try {
    readdirSync(d);
    return true;
  } catch {
    return false;
  }
})!;

/** Open the hub database: WAL journal and full fsync so a power cut loses no saved order. */
export function openSqlite(file: string): SqliteDb {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function migrateSqlite(db: SqliteDb, dir = SQLITE_MIGRATIONS): { applied: string[] } {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`);
  const done = new Set((db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    const sql = readFileSync(path.join(dir, f), 'utf8');
    // A file that rebuilds a table (SQLite cannot change a CHECK) asks for foreign keys off, as
    // SQLite's documented procedure does; every reference is checked again before it commits.
    const fkOff = /^-- sqlite: foreign_keys off$/m.test(sql);
    const fkWas = db.pragma('foreign_keys', { simple: true });
    if (fkOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(sql);
        if (fkOff) {
          const bad = db.pragma('foreign_key_check') as unknown[];
          if (bad.length) throw new Error(`Migration ${f} left ${bad.length} broken references.`);
        }
        db.prepare('INSERT INTO schema_migrations(name) VALUES (?)').run(f);
      }).immediate();
    } finally {
      if (fkOff) db.pragma(`foreign_keys = ${fkWas ? 'ON' : 'OFF'}`);
    }
    applied.push(f);
  }
  return { applied };
}

/** Load one seeded outlet (catalog, tables and staff) into the hub database. Idempotent. */
export async function seedOutletSqlite(db: SqliteDb, code: string): Promise<void> {
  const s = SEED.find((x) => x.outlet.code === code);
  if (!s) throw new Error(`No seed data for outlet ${code}. Use one of ${SEED.map((x) => x.outlet.code).join(', ')}.`);
  const o = s.key;
  const rid = ids.restaurant(o);
  const oid = ids.outlet(o);
  const pinKey = seedPinKey(o);

  // Hash PINs first: the transaction below must be synchronous.
  const people = [...(s.owner ? [{ name: s.owner.staffName, role: 'owner', pin: s.owner.pin, userId: ids.user(s.owner.email) }] : []), ...s.staff];
  const staff = await Promise.all(
    people.map(async (m) => ({ ...m, hash: await hashPin(m.pin), lookup: pinLookup(m.pin, pinKey) })),
  );

  const ins = (table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
  };

  db.transaction(() => {
    const r = s.restaurant;
    ins('restaurants', { id: rid, name: r.name, address: r.address, gstin: r.gstin, fssai: r.fssai, status: 'active' });
    ins('outlets', { id: oid, restaurant_id: rid, code: s.outlet.code, name: s.outlet.name, printer_mode: 'virtual', pin_key: pinKey });
    for (const m of staff) {
      ins('staff', {
        id: ids.staff(o, m.name), restaurant_id: rid, outlet_id: oid, name: m.name, role: m.role,
        pin_hash: m.hash, pin_lookup: m.lookup, user_id: 'userId' in m ? m.userId : null,
      });
    }
    s.tables.forEach((t, i) =>
      ins('tables', { id: ids.table(o, t.label), restaurant_id: rid, outlet_id: oid, label: t.label, seats: t.seats, code: `${s.outlet.code}-${t.label}`, position: i }),
    );
    s.categories.forEach((c, i) => ins('menu_categories', { id: ids.category(o, c), restaurant_id: rid, outlet_id: oid, name: c, position: i }));
    s.items.forEach((it, i) => {
      ins('menu_items', {
        id: ids.item(o, it.name), restaurant_id: rid, outlet_id: oid, category_id: ids.category(o, it.category), name: it.name,
        price_paise: it.pricePaise, gst_rate: it.gstRate, out_of_stock: it.outOfStock ? 1 : 0, position: i,
      });
      (it.variants ?? []).forEach((v, j) =>
        ins('item_variants', { id: ids.variant(o, it.name, v.name), restaurant_id: rid, outlet_id: oid, item_id: ids.item(o, it.name), name: v.name, price_paise: v.pricePaise, position: j }),
      );
      (it.addons ?? []).forEach((a, j) =>
        ins('item_addons', { id: ids.addon(o, it.name, a.name), restaurant_id: rid, outlet_id: oid, item_id: ids.item(o, it.name), name: a.name, price_paise: a.pricePaise, position: j }),
      );
    });
  }).immediate();
}
