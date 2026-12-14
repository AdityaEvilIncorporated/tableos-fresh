import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { verifyPin } from '../core/pin.ts';
import { ids } from './seed-data.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from './sqlite.ts';
import { OUTLET_TABLES } from './tables.ts';

const fresh = () => openSqlite(path.join(mkdtempSync(path.join(tmpdir(), 'tableos-hub-')), 'hub.db'));
const count = (db: ReturnType<typeof openSqlite>, t: string) => (db.prepare(`select count(*) n from ${t}`).get() as { n: number }).n;

describe('SQLite hub database', () => {
  it('creates every outlet table and seeds DEMO idempotently', async () => {
    const db = fresh();
    expect(migrateSqlite(db).applied).toEqual(['001_init.sql', '002_cancel_tickets.sql', '003_live_orders.sql', '004_audit_idempotency.sql', '005_menu_overrides.sql', '006_db_management.sql', '010_onboarding.sql', '011_plan_state.sql', '050_kds.sql', '060_feature_switches.sql', '070_tax_classes.sql', '071_counter_orders.sql']);
    expect(migrateSqlite(db).applied).toEqual([]);
    // 050 rebuilds staff with foreign keys off for that file only.
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    for (const t of OUTLET_TABLES) expect(count(db, `sqlite_master where type = 'table' and name = '${t}'`), t).toBe(1);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');

    await seedOutletSqlite(db, 'DEMO');
    expect(count(db, 'tables')).toBe(30);
    expect(count(db, 'menu_items')).toBe(6);
    expect(count(db, 'staff')).toBe(4);
    await seedOutletSqlite(db, 'DEMO');
    expect(count(db, 'tables')).toBe(30);
    expect(count(db, 'staff')).toBe(4);

    const item = db.prepare(`select id, price_paise, gst_rate, out_of_stock from menu_items where name = 'Gulab Jamun'`).get();
    expect(item).toEqual({ id: ids.item('DEMO', 'Gulab Jamun'), price_paise: 12000, gst_rate: 5, out_of_stock: 1 });
    const arjun = db.prepare(`select pin_hash from staff where name = 'Arjun'`).get() as { pin_hash: string };
    expect(await verifyPin('1111', arjun.pin_hash)).toBe(true);
    await expect(seedOutletSqlite(db, 'NOPE')).rejects.toThrow(/No seed data/);
    db.close();
  });

  it.skipIf(!process.env.DATABASE_URL)('has the same columns as PostgreSQL for every outlet table', async () => {
    const db = fresh();
    migrateSqlite(db);
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      for (const t of OUTLET_TABLES) {
        const pgCols = (await c.query(`select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 order by 1`, [t])).rows.map((r) => r.column_name);
        const liteCols = (db.prepare(`select name from pragma_table_info(?) order by 1`).all(t) as { name: string }[]).map((r) => r.name);
        expect(liteCols, t).toEqual(pgCols);
      }
    } finally {
      await c.end();
      db.close();
    }
  });
});
