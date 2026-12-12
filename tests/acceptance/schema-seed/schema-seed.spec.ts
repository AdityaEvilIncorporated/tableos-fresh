import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { verifyPin } from '../../../src/core/pin.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../../../src/db/sqlite.ts';
import { ROOT } from '../paths.ts';

// Runs against the database the app uses, after `npm run db:seed`.
async function withClient<T>(fn: (c: pg.Client) => Promise<T>, url = process.env.DATABASE_URL) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

test('seed matches the contract', async () => {
  await withClient(async (c) => {
    const r = await c.query(`select r.name, o.code from restaurants r join outlets o on o.restaurant_id = r.id`);
    expect(r.rows.map((x) => `${x.name}/${x.code}`)).toEqual(expect.arrayContaining(['Demo Dhaba/DEMO', 'Second Cafe/CAFE', 'Fresh Bowl/FRSH']));
    const codes = (await c.query(`select code from tables where code like 'DEMO-T%'`)).rows.map((x) => x.code);
    for (let i = 1; i <= 30; i++) expect(codes).toContain(`DEMO-T${i}`);
    expect((await c.query(`select 1 from menu_items where name = 'Paneer Tikka' and price_paise = 25000 and gst_rate = 5`)).rowCount).toBe(1);
    expect((await c.query(`select out_of_stock from menu_items where name = 'Gulab Jamun'`)).rows[0].out_of_stock).toBe(true);
  });
});

test('seed is idempotent', async () => {
  const counts = () =>
    withClient(async (c) => {
      const tabs = await c.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
      const out: Record<string, number> = {};
      for (const t of tabs.rows) out[t.table_name] = (await c.query(`select count(*)::int n from "${t.table_name}"`)).rows[0].n;
      return out;
    });
  const before = await counts();
  expect(Object.keys(before).length).toBeGreaterThan(20);
  execFileSync('npm', ['run', 'db:seed'], { stdio: 'pipe', cwd: ROOT });
  expect(await counts()).toEqual(before);
});

test('row-level security: the app role sees nothing without a tenant', async () => {
  await withClient(async (c) => {
    await c.query('set role tableos_app');
    for (const t of ['menu_items', 'tables', 'staff', 'restaurants', 'outlets']) {
      expect((await c.query(`select count(*)::int n from ${t}`)).rows[0].n, `${t} visible without tenant`).toBe(0);
    }
  }, process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL);
});

test('row-level security: a tenant cannot read or write another restaurant', async () => {
  await withClient(async (c) => {
    const ids = (await c.query(`select r.id rid, o.code from restaurants r join outlets o on o.restaurant_id = r.id where o.code in ('DEMO', 'CAFE')`)).rows;
    const demo = ids.find((x) => x.code === 'DEMO').rid;
    const cafe = (await c.query(`select restaurant_id, outlet_id, category_id from menu_items where name = 'Cold Coffee'`)).rows[0];
    await c.query('begin');
    await c.query('set local role tableos_app');
    await c.query(`select set_config('app.restaurant_id', $1, true)`, [demo]);
    const names = (await c.query('select name from menu_items')).rows.map((r) => r.name);
    expect(names).toContain('Paneer Tikka');
    expect(names).not.toContain('Cold Coffee');
    await expect(
      c.query(`insert into menu_items(restaurant_id, outlet_id, category_id, name, price_paise, gst_rate) values ($1, $2, $3, 'X', 1, 5)`, [
        cafe.restaurant_id, cafe.outlet_id, cafe.category_id,
      ]),
    ).rejects.toThrow(/row-level security/);
    await c.query('rollback');
  });
});

test('PIN hashes are salted and verify', async () => {
  const hash = await withClient(async (c) => (await c.query(`select pin_hash from staff where name = 'Arjun'`)).rows[0].pin_hash as string);
  expect(hash).not.toContain('1111');
  expect(await verifyPin('1111', hash)).toBe(true);
  expect(await verifyPin('1112', hash)).toBe(false);
});

test('SQLite migrations create the tenant tables and seed DEMO', async () => {
  const db = openSqlite(join(mkdtempSync(join(tmpdir(), 'tableos-sqlite-')), 'test.db'));
  migrateSqlite(db);
  await seedOutletSqlite(db, 'DEMO');
  const n = (q: string) => Object.values(db.prepare(q).get() as Record<string, number>)[0];
  expect(n('select count(*) from tables')).toBe(30);
  expect(n('select count(*) from menu_items')).toBe(6);
  for (const t of ['restaurants', 'outlets', 'tables', 'menu_items', 'staff', 'bills', 'orders']) {
    expect(n(`select count(*) from sqlite_master where name = '${t}'`), t).toBe(1);
  }
  db.close();
});
