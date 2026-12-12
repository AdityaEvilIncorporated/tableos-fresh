import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { ids } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();

describe.skipIf(!hasDb)('orders and kitchen tickets', () => {
  let s: TestServer;
  let menu: { categories: { items: { id: string; name: string; variants: { id: string; name: string }[]; addons: { id: string; name: string }[] }[] }[] };
  const item = (name: string) => menu.categories.flatMap((c) => c.items).find((i) => i.name === name)!;

  beforeAll(async () => {
    await seed();
    s = await startTestServer({ now: '2026-12-12T10:00:00Z' });
  }, 30_000);
  afterAll(() => s.close());

  async function till(pin: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Test till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    if (!menu) menu = (await api.get('/api/menu')).body;
    return api;
  }
  async function table(o: Awaited<ReturnType<typeof till>>) {
    const r = await o.post('/api/tables', { label: `O${tag()}` });
    expect(r.status, r.text).toBe(201);
    return r.body.table as { id: string; label: string };
  }

  it('prices lines from variants and add-ons, merges repeat taps, edits and removes unsent lines', async () => {
    const o = await till('9999');
    const t = await table(o);
    const dal = item('Dal Makhani');
    const naan = item('Butter Naan');
    const a = await o.post(`/api/tables/${t.id}/items`, { menuItemId: dal.id, variantId: dal.variants.find((v) => v.name === 'Full')!.id, qty: 2 });
    expect(a.status, a.text).toBe(201);
    await o.post(`/api/tables/${t.id}/items`, { menuItemId: naan.id, addonIds: [naan.addons[0].id] });
    await o.post(`/api/tables/${t.id}/items`, { menuItemId: naan.id, addonIds: [naan.addons[0].id] });
    const r = (await o.get(`/api/tables/${t.id}/order`)).body;
    expect(r.status).toBe('occupied');
    const lines = r.order.items.map((l: { name: string; variantName: string; qty: number; unitPricePaise: number }) => [l.name, l.variantName, l.qty, l.unitPricePaise]);
    expect(lines).toEqual([['Dal Makhani', 'Full', 2, 30000], ['Butter Naan', null, 2, 7500]]);
    expect(r.order.subtotalPaise).toBe(2 * 30000 + 2 * 7500);
    const naanLine = r.order.items[1].id;
    expect((await o.patch(`/api/order-items/${naanLine}`, { qty: 0 })).status).toBe(422);
    expect((await o.patch(`/api/order-items/${naanLine}`, { qty: 3, note: 'crispy' })).body.order.items[1]).toMatchObject({ qty: 3, note: 'crispy' });
    expect((await o.post(`/api/tables/${t.id}/items`, { menuItemId: naan.id, addonIds: [dal.variants[0].id] })).status).toBe(422);
    expect((await o.del(`/api/order-items/${naanLine}`)).body.message).toBe('Butter Naan removed.');
    expect((await o.del(`/api/order-items/${r.order.items[0].id}`)).status).toBe(200);
    expect((await o.get(`/api/tables/${t.id}/order`)).body).toMatchObject({ status: 'free', order: null });
  });

  it('numbers tickets per business date, refuses sent-line removal and resets the next IST day', async () => {
    const o = await till('9999');
    const t = await table(o);
    const tikka = item('Paneer Tikka');
    await o.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id, note: 'no onion' });
    const k = await o.post(`/api/tables/${t.id}/send`);
    expect(k.status, k.text).toBe(200);
    expect(k.body.ticket).toMatchObject({ kind: 'new', table: t.label, businessDate: '2026-12-12', lines: [{ qty: 1, name: 'Paneer Tikka', note: 'no onion' }] });
    const sentLine = k.body.order.items[0];
    expect(sentLine).toMatchObject({ status: 'sent', ticketNo: k.body.ticket.number });
    const rm = await o.del(`/api/order-items/${sentLine.id}`);
    expect(rm.status).toBe(409);
    const read = await o.get(`/api/kitchen-tickets/${k.body.ticket.id}`);
    expect(read.body.ticket.number).toBe(k.body.ticket.number);
    expect((await o.get('/api/kitchen-tickets/nope')).status).toBe(404);

    // 18:30 UTC is midnight in India: one minute later a new business date starts again at KOT 1.
    // A random far-off day keeps reruns on the same database independent.
    const day = new Date(Date.UTC(2030 + Math.floor(Math.random() * 60), 0, 1) + Math.floor(Math.random() * 360) * 86400_000);
    const istDate = new Date(day.getTime() + 86400_000).toISOString().slice(0, 10);
    await o.post('/api/test/clock', { now: new Date(day.getTime() + (18 * 60 + 31) * 60_000).toISOString() });
    try {
      expect((await o.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
      await o.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id });
      const next = await o.post(`/api/tables/${t.id}/send`);
      expect(next.body.ticket, next.text).toMatchObject({ number: 1, businessDate: istDate });
    } finally {
      await o.post('/api/test/clock', { now: '2026-12-12T10:00:00Z' });
    }
  });

  it('billed tables refuse changes; suspended restaurants refuse new orders only', async () => {
    const o = await till('9999');
    const t = await table(o);
    const t2 = await table(o);
    const tikka = item('Paneer Tikka');
    await o.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id });
    const pool = getOwnerPool();
    const orderId = (await o.get(`/api/tables/${t.id}/order`)).body.order.id;
    await pool.query(`UPDATE orders SET status = 'billed' WHERE id = $1`, [orderId]);
    try {
      const add = await o.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id });
      expect(add.status).toBe(409);
      expect(add.body.error.message).toBe(`Table ${t.label} has a bill issued. Void the bill to change the order.`);
      expect((await o.post(`/api/tables/${t.id}/move`, { toTableId: t2.id })).status).toBe(409);
    } finally {
      await pool.query(`UPDATE orders SET status = 'open' WHERE id = $1`, [orderId]);
    }
    await pool.query(`UPDATE restaurants SET status = 'suspended' WHERE id = $1`, [ids.restaurant('DEMO')]);
    try {
      const fresh = await o.post(`/api/tables/${t2.id}/items`, { menuItemId: tikka.id });
      expect(fresh.status).toBe(409);
      expect(fresh.body.error.message).toBe('This restaurant is suspended. You can finish open bills, but new orders are blocked.');
      expect((await o.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id })).status).toBe(201);
      expect((await o.post(`/api/tables/${t.id}/send`)).status).toBe(200);
    } finally {
      await pool.query(`UPDATE restaurants SET status = 'active' WHERE id = $1`, [ids.restaurant('DEMO')]);
    }
  });

  it('cancel ticket shows the item and reason; merge needs an occupied target', async () => {
    const o = await till('3333');
    const owner = await till('9999');
    const a = await table(owner);
    const b = await table(owner);
    const tikka = item('Paneer Tikka');
    await o.post(`/api/tables/${a.id}/items`, { menuItemId: tikka.id, qty: 2 });
    await o.post(`/api/tables/${a.id}/items`, { menuItemId: item('Veg Biryani').id });
    const sent = await o.post(`/api/tables/${a.id}/send`);
    const line = sent.body.order.items[0];
    const c = await o.post(`/api/order-items/${line.id}/cancel`, { reason: '  Burnt  ' });
    expect(c.status, c.text).toBe(200);
    expect(c.body.ticket).toMatchObject({ kind: 'cancel', reason: 'Burnt', lines: [{ qty: 2, name: 'Paneer Tikka' }] });
    expect(c.body.ticket.number).toBe(sent.body.ticket.number + 1);
    expect((await o.post(`/api/order-items/${line.id}/cancel`, { reason: 'again' })).status).toBe(409);
    expect((await o.get(`/api/tables/${a.id}/order`)).body.status).toBe('occupied');

    const free = await o.post(`/api/tables/${a.id}/merge`, { intoTableId: b.id });
    expect(free.status).toBe(409);
    expect(free.body.error.message).toBe(`Table ${b.label} is free. Use Move instead.`);
    expect((await o.post(`/api/tables/${a.id}/move`, { toTableId: a.id })).status).toBe(409);
  });
});
