import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { ids } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();

describe.skipIf(!hasDb)('menu and tables', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function till(pin: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Test till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    return api;
  }

  it('owner manages categories and items; validation and duplicates', async () => {
    const o = await till('9999');
    const name = `Soups ${tag()}`;
    const c = await o.post('/api/categories', { name, displayOrder: 7 });
    expect(c.status, c.text).toBe(201);
    expect((await o.post('/api/categories', { name: name.toLowerCase() })).status).toBe(409);
    const bad = await o.post('/api/menu/items', { name: '', categoryId: c.body.category.id, pricePaise: -1, gstRate: 7 });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(['gstRate', 'name', 'pricePaise']);
    const i = await o.post('/api/menu/items', {
      name: 'Tomato', categoryId: c.body.category.id, gstRate: 5,
      variants: [{ name: 'Small', pricePaise: 9000 }, { name: 'Large', pricePaise: 12000 }],
    });
    expect(i.status, i.text).toBe(201);
    expect(i.body.item.pricePaise).toBe(9000);
    const smallId = i.body.item.variants[0].id;
    const dup = await o.post('/api/menu/items', { name: 'TOMATO', categoryId: c.body.category.id, pricePaise: 100, gstRate: 5 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`Tomato already exists in ${name}.`);
    const upd = await o.patch(`/api/menu/items/${i.body.item.id}`, { variants: [{ name: 'small', pricePaise: 9500 }], addons: [{ name: 'Cream', pricePaise: 1000 }] });
    expect(upd.status, upd.text).toBe(200);
    expect(upd.body.item.variants).toEqual([{ id: smallId, name: 'small', pricePaise: 9500 }]);
    expect(upd.body.item.addons.map((a: { name: string }) => a.name)).toEqual(['Cream']);
    const del = await o.del(`/api/categories/${c.body.category.id}`);
    expect(del.status).toBe(409);
    expect((await o.del(`/api/menu/items/${i.body.item.id}`)).status).toBe(200);
    expect((await o.del(`/api/categories/${c.body.category.id}`)).status).toBe(200);
    const menu = await o.get('/api/menu');
    expect(JSON.stringify(menu.body)).not.toContain(name);
  });

  it('import is all or nothing and updates in place keeping stock', async () => {
    const o = await till('9999');
    const cat = `Imp ${tag()}`;
    const first = await o.request('POST', '/api/menu/import', `category,item,variant,price,gst_rate,addons\n${cat},Lassi,,80,5,"Mango:20"\n`, { 'content-type': 'text/csv' });
    expect(first.status, first.text).toBe(200);
    expect(first.body.message).toBe('Menu imported: 1 categories, 1 items.');
    const find = async () => {
      const m = await o.get('/api/menu');
      return m.body.categories.find((c: { name: string }) => c.name === cat).items[0];
    };
    const lassi = await find();
    await o.patch(`/api/menu/items/${lassi.id}/stock`, { outOfStock: true });
    const bad = await o.request('POST', '/api/menu/import', `category,item,variant,price,gst_rate,addons\n${cat},lassi,,90,5,\n${cat},Other,,x,5,\n`, { 'content-type': 'text/csv' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.errors).toEqual(['Row 3: price must be a number like 250 or 250.50.']);
    expect((await find()).pricePaise).toBe(8000);
    const again = await o.request('POST', '/api/menu/import', `category,item,variant,price,gst_rate,addons\n${cat.toUpperCase()},LASSI,,90,12,\n`, { 'content-type': 'text/csv' });
    expect(again.status, again.text).toBe(200);
    const after = await find();
    expect(after).toMatchObject({ id: lassi.id, name: 'Lassi', pricePaise: 9000, gstRate: 12, outOfStock: true, addons: [] });
  });

  it('stock is for everyone, menu changes are owner only', async () => {
    const w = await till('3333');
    const m = await w.get('/api/menu');
    expect(m.status).toBe(200);
    const id = m.body.categories[0].items[0].id;
    expect((await w.patch(`/api/menu/items/${id}/stock`, { outOfStock: true })).body.item.outOfStock).toBe(true);
    expect((await w.patch(`/api/menu/items/${id}/stock`, { outOfStock: false })).body.item.outOfStock).toBe(false);
    for (const [method, path] of [['POST', '/api/categories'], ['PATCH', `/api/menu/items/${id}`], ['POST', '/api/menu/import']] as const) {
      const r = await w.request(method, path, {});
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Only the owner can change the menu.');
    }
    const t = await w.post('/api/tables', { label: 'Z1' });
    expect(t.status).toBe(403);
    expect(t.body.error.message).toBe('Only the owner can change tables.');
  });

  it('tables: label rules, fixed codes, reused codes, status and delete', async () => {
    const o = await till('9999');
    expect((await o.post('/api/tables', { label: 'has space' })).status).toBe(422);
    expect((await o.post('/api/tables', { label: 'ABCDEFGHIJK' })).status).toBe(422);
    expect((await o.post('/api/tables', { label: 'T1' })).body.error.message).toBe('A table named T1 already exists.');
    const label = `Q${tag()}`;
    const t = (await o.post('/api/tables', { label, seats: 2 })).body.table;
    expect(t).toMatchObject({ code: `DEMO-${label}`, status: 'free', seats: 2 });
    await o.patch(`/api/tables/${t.id}`, { label: `R${tag()}` });
    const reuse = await o.post('/api/tables', { label: label.toLowerCase() });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.message).toBe(`Table code DEMO-${label} is already in use. Choose another label.`);

    // An open order makes the table Occupied and stops deletion; a billed one shows Billed.
    const pool = getOwnerPool();
    const order = await pool.query(
      `INSERT INTO orders(restaurant_id, outlet_id, table_id, business_date) VALUES ($1, $2, $3, '2026-12-12') RETURNING id`,
      [ids.restaurant('DEMO'), ids.outlet('DEMO'), t.id],
    );
    const status = async () => (await o.get('/api/tables')).body.tables.find((x: { id: string }) => x.id === t.id).status;
    expect(await status()).toBe('occupied');
    const del = await o.del(`/api/tables/${t.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error.message).toMatch(/^Table R\w+ has an open order\. Finish it before deleting the table\.$/);
    await pool.query(`UPDATE orders SET status = 'billed' WHERE id = $1`, [order.rows[0].id]);
    expect(await status()).toBe('billed');
    await pool.query(`UPDATE orders SET status = 'closed' WHERE id = $1`, [order.rows[0].id]);
    expect(await status()).toBe('free');
    await pool.query(`DELETE FROM orders WHERE id = $1`, [order.rows[0].id]); // keep the seed free of orders
    expect((await o.del(`/api/tables/${t.id}`)).status).toBe(200);
    expect((await o.get('/api/tables')).body.tables.some((x: { id: string }) => x.id === t.id)).toBe(false);
  });
});
