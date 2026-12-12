import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from 'pg';
import { loadApp } from '../fixtures/api';

async function withClient<T>(fn: (c: Client) => Promise<T>, url = process.env.DATABASE_URL) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

test('seed matches the contract', async () => {
  await withClient(async (c) => {
    const r = await c.query(`select r.name, o.code from restaurants r join outlets o on o.restaurant_id=r.id`);
    expect(r.rows.map((x) => `${x.name}/${x.code}`)).toEqual(expect.arrayContaining(['Demo Dhaba/DEMO', 'Second Cafe/CAFE', 'Fresh Bowl/FRSH']));
    const codes = (await c.query(`select code from tables where code like 'DEMO-T%'`)).rows.map((x) => x.code);
    for (let i = 1; i <= 30; i++) expect(codes).toContain(`DEMO-T${i}`);
    const pt = await c.query(`select 1 from menu_items where name='Paneer Tikka' and price_paise=25000 and gst_rate=5`);
    expect(pt.rowCount).toBeGreaterThan(0);
    const gj = await c.query(`select out_of_stock from menu_items where name='Gulab Jamun'`);
    expect(gj.rows[0].out_of_stock).toBe(true);
  });
});

test('seed is idempotent', async () => {
  const counts = () => withClient(async (c) => {
    const tabs = await c.query(`select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1`);
    const out: Record<string, number> = {};
    for (const t of tabs.rows) out[t.table_name] = (await c.query(`select count(*)::int n from "${t.table_name}"`)).rows[0].n;
    return out;
  });
  const before = await counts();
  execFileSync('npm', ['run', 'db:seed'], { stdio: 'pipe', cwd: process.env.BS_REPO_ROOT ?? resolve(__dirname, '../../..') });
  expect(await counts()).toEqual(before);
});

test('row-level security: no tenant set returns zero rows', async () => {
  const url = process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL;
  await withClient(async (c) => {
    const role = await c.query(`select 1 from pg_roles where rolname='tableos_app'`);
    if (role.rowCount) await c.query('set role tableos_app');
    for (const t of ['menu_items', 'tables', 'staff']) {
      const r = await c.query(`select count(*)::int n from ${t}`);
      expect(r.rows[0].n, `${t} visible without tenant`).toBe(0);
    }
  }, url);
});

test('PIN hashes are salted and verify', async () => {
  const hash = await withClient(async (c) => (await c.query(`select pin_hash from staff where name='Arjun'`)).rows[0].pin_hash as string);
  expect(hash).not.toBe('1111');
  expect(hash).not.toContain('1111');
  const m = await loadApp(['../../src/server/pin.ts', '../../src/server/auth/pin.ts', '../../src/shared/pin.ts', '../../src/lib/pin.ts']);
  expect(await m.verifyPin('1111', hash)).toBe(true);
  expect(await m.verifyPin('1112', hash)).toBe(false);
});

test('SQLite migrations create the tenant tables and seed DEMO', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tableos-sqlite-'));
  const sqlite = await loadApp(['../../src/db/sqlite.ts', '../../src/hub/db.ts', '../../hub/src/db.ts', '../../src/server/sqlite.ts']);
  const db = await sqlite.openSqlite(join(dir, 'test.db'));
  await sqlite.migrateSqlite(db);
  await sqlite.seedOutletSqlite(db, 'DEMO');
  const n = (q: string) => Object.values(db.prepare(q).get() as any)[0];
  expect(n('select count(*) from tables')).toBe(30);
  expect(n('select count(*) from menu_items')).toBe(6);
  const pgNames = await withClient(async (c) =>
    (await c.query(`select table_name from information_schema.tables where table_schema='public' and table_name in ('restaurants','outlets','tables','menu_items','staff','bills','orders')`)).rows.map((r) => r.table_name));
  for (const t of pgNames) expect(n(`select count(*) from sqlite_master where name='${t}'`)).toBe(1);
});
