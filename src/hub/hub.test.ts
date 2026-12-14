import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { seed, seedOutlet } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createHub, WRONG_PAIRING, type Hub } from './hub.ts';
import { ALREADY_CONNECTED, NOT_CLEAR, REPLACED, VIEW_ONLY } from '../services/sync.ts';
import { bumpSyncEpoch, readTenant, restoreTenant } from '../ops/tenant-data.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-unit-'));

// A restaurant of its own, so taking it over never makes another test file's outlet view-only.
const R = Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');
const CODE = `H${R}`;
const OWNER = { email: `hub-${R.toLowerCase()}@test.test`, password: 'hub-owner-pass' };

describe.skipIf(!hasDb)('outlet hub', () => {
  let cloud: TestServer;
  let owner: ReturnType<typeof createClient>;
  const hubs: Hub[] = [];

  async function hub(mode: 'connect' | 'restore' | 'existing', dataDir = dir(), serverUrl = cloud.url) {
    const h = await createHub({ dataDir, mode, serverUrl, ...OWNER, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(h);
    return h;
  }
  /** The billing PC's own window. */
  function local(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return {
      get: (p: string) => c.get(p, k),
      post: (p: string, b: unknown = {}) => c.post(p, b, k),
    };
  }

  beforeAll(async () => {
    await seed();
    const db = await getOwnerPool().connect();
    try {
      await seedOutlet(db, {
        key: CODE,
        restaurant: { name: 'Hub Test Cafe', address: '1 Test Road, Pune 411001', gstin: `27${R}AB1234C1Z${R[0]}`, fssai: '11112222333344' },
        outlet: { code: CODE, name: 'Hub Test Cafe' },
        owner: { ...OWNER, name: 'Hema', staffName: 'Hema', pin: '9090' },
        staff: [{ name: 'Kiran', role: 'cashier', pin: '1212' }],
        tables: [1, 2, 3].map((i) => ({ label: `H${i}`, seats: 2 })),
        categories: ['Drinks'],
        items: [{ name: 'Filter Coffee', category: 'Drinks', pricePaise: 10000, gstRate: 5 }],
        invitations: [],
      });
    } finally {
      db.release();
    }
    cloud = await startTestServer();
    owner = createClient(cloud.url);
    expect((await owner.post('/api/auth/sign-in/email', OWNER)).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Browser' })).status).toBe(201);
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('connect is refused while the browser POS has open work', async () => {
    const t = (await owner.get('/api/tables')).body.tables[0];
    const coffee = (await owner.get('/api/menu')).body.categories[0].items[0];
    expect((await owner.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id })).status).toBe(201);
    await expect(hub('connect')).rejects.toThrow(NOT_CLEAR);
    expect((await owner.del(`/api/order-items/${(await owner.get(`/api/tables/${t.id}/order`)).body.order.items[0].id}`)).status).toBe(200);
  });

  it('connects, serves the outlet offline of the cloud, pairs phones and makes the browser view-only', async () => {
    const h = await hub('connect');
    await expect(hub('connect')).rejects.toThrow(ALREADY_CONNECTED);
    const pc = local(h);
    expect((await pc.get('/api/tables')).body.tables.map((t: { label: string }) => t.label)).toEqual(['H1', 'H2', 'H3']);

    const phone = createClient(h.url);
    expect((await phone.post('/api/pos/switch-user', { pin: '1212' })).body.error.message).toBe('Enter the pairing code shown on the billing PC.');
    expect((await phone.post('/api/pair', { code: 'nope' })).body.error.message).toBe(WRONG_PAIRING);
    expect((await phone.post('/api/pair', { code: h.pairingCode })).status).toBe(200);
    expect((await phone.post('/api/pos/switch-user', { pin: '1212' })).body.staff.name).toBe('Kiran');

    const t = (await owner.get('/api/tables')).body.tables[0];
    const coffee = (await owner.get('/api/menu')).body.categories[0].items[0];
    const refused = await owner.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id });
    expect([refused.status, refused.body.error.message]).toEqual([409, VIEW_ONLY]);
    expect((await owner.get('/api/me')).body.outlet.windowsApp).toBe(true);
    expect((await pc.post('/api/menu/items', { name: 'X' })).status).toBe(401);
    expect((await pc.post('/api/pos/switch-user', { pin: '9090' })).status).toBe(200);
    expect((await pc.post('/api/categories', { name: 'Snacks' })).body.error.message).toBe('Menu changes are made in the browser POS while online.');
  });

  it('bills offline, syncs once with the same invoice numbers, and ignores a resent batch', async () => {
    const dataDir = dir();
    const first = await hub('restore', dataDir);
    await first.stop();
    const off = await hub('existing', dataDir, 'http://127.0.0.1:1');
    const pc = local(off);
    expect((await pc.post('/api/pos/switch-user', { pin: '1212' })).status).toBe(200);
    const t = (await pc.get('/api/tables')).body.tables.find((x: { status: string }) => x.status === 'free');
    const coffee = (await pc.get('/api/menu')).body.categories[0].items[0];
    expect((await pc.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id, qty: 2 })).status).toBe(201);
    const bill = (await pc.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect(bill.total).toBe(21000);
    expect((await pc.post(`/api/bills/${bill.id}/payments`, { method: 'upi' })).status).toBe(201);
    await off.sync();
    expect(await off.syncStatus()).toMatch(/^Offline\. \d+ changes will sync when the internet is back\.$/);
    await off.stop();

    const on = await hub('existing', dataDir);
    await on.sync();
    expect(await on.syncStatus()).toBe('All changes synced');
    const cloudBill = (await owner.get(`/api/bills/${bill.id}`)).body.bill;
    expect([cloudBill.invoice, cloudBill.total, cloudBill.status]).toEqual([bill.invoice, 21000, 'paid']);
    const before = JSON.stringify((await owner.get('/api/bills')).body);
    await on.resendLastBatch();
    expect(JSON.stringify((await owner.get('/api/bills')).body)).toBe(before);

    // A replacement PC takes over; the old one is told and stops.
    const next = await hub('restore');
    expect(JSON.stringify((await local(next).get('/api/bills')).body)).toContain(bill.invoice);
    await on.sync();
    expect(await on.syncStatus()).toBe(REPLACED);
  });

  it('syncs a counter order (no table) made on the hub, keeping its order number and slot', async () => {
    const h = await hub('restore');
    const pc = local(h);
    expect((await pc.post('/api/pos/switch-user', { pin: '1212' })).status).toBe(200);
    const started = await pc.post('/api/counter-orders', {});
    expect(started.status).toBe(201);
    const order = started.body;
    expect(order.table.label).toBe(`#${order.orderNo}`);
    const coffee = (await pc.get('/api/menu')).body.categories[0].items[0];
    expect((await pc.post(`/api/tables/${order.table.id}/items`, { menuItemId: coffee.id })).status).toBe(201);
    const bill = (await pc.post(`/api/tables/${order.table.id}/bill`, {})).body.bill;
    expect(bill.table).toBe(`#${order.orderNo}`);
    expect((await pc.post(`/api/bills/${bill.id}/payments`, { method: 'upi' })).status).toBe(201);
    await h.sync();
    expect(await h.syncStatus()).toBe('All changes synced');
    const cloudBill = (await owner.get(`/api/bills/${bill.id}`)).body.bill;
    expect([cloudBill.invoice, cloudBill.table, cloudBill.status]).toEqual([bill.invoice, `#${order.orderNo}`, 'paid']);
    const row = (await getOwnerPool().query(`SELECT o.order_no, t.kind FROM orders o JOIN tables t ON t.id = o.table_id WHERE o.id = $1`, [order.order.id])).rows[0];
    expect(row).toEqual({ order_no: order.orderNo, kind: 'counter' });
    // The cloud's own table list still shows only real tables.
    const labels = (await owner.get('/api/tables')).body.tables.map((t: { label: string }) => t.label);
    expect(labels.every((l: string) => !l.startsWith('~'))).toBe(true);
  });

  it('prints KOTs to a network printer over TCP and records a refused connection', async () => {
    const got: Buffer[] = [];
    const printer = createServer((s) => s.on('data', (d) => got.push(d)));
    await new Promise<void>((res) => printer.listen(0, '127.0.0.1', res));
    const port = (printer.address() as { port: number }).port;
    const h = await hub('restore');
    const k = { 'x-tableos-local-key': h.localKey };
    const c = createClient(h.url);
    await c.post('/api/pos/switch-user', { pin: '9090' }, k);
    expect((await c.request('PUT', '/api/settings/printer', { mode: 'network', ip: '127.0.0.1', port }, k)).status).toBe(200);
    const t = (await c.get('/api/tables', k)).body.tables.find((x: { status: string }) => x.status === 'free');
    const coffee = (await c.get('/api/menu', k)).body.categories[0].items[0];
    await c.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id, note: 'strong' }, k);
    await c.post(`/api/tables/${t.id}/send`, {}, k);
    const kot = (await c.get('/api/print-jobs', k)).body.jobs[0];
    expect(kot).toMatchObject({ type: 'kot', status: 'printed' });
    await new Promise((r) => setTimeout(r, 100));
    const raw = await fetch(`${h.url}/api/print-jobs/${kot.id}/escpos`, { headers: { ...k, cookie: [...c.cookies].map(([a, b]) => `${a}=${b}`).join('; ') } });
    expect(Buffer.concat(got).equals(Buffer.from(await raw.arrayBuffer()))).toBe(true);
    printer.close();
    await c.post(`/api/order-items/${(await c.get(`/api/tables/${t.id}/order`, k)).body.order.items[0].id}/cancel`, { reason: 'Changed mind' }, k);
    const failed = (await c.get('/api/print-jobs', k)).body.jobs[0];
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('refused the connection');
    printer.close();
  });

  it('after the cloud is restored to an earlier time, the hub sends its bills again (sync epoch)', async () => {
    const h = await hub('restore');
    const pc = local(h);
    expect((await pc.post('/api/pos/switch-user', { pin: '1212' })).status).toBe(200);
    const restaurantId = (await owner.get('/api/me')).body.restaurant?.id ?? (await getOwnerPool().query(`SELECT restaurant_id FROM outlets WHERE code = $1`, [CODE])).rows[0].restaurant_id;
    await h.sync();
    const before = new Date();
    const copy = await readTenant(getOwnerPool(), restaurantId);
    const t = (await pc.get('/api/tables')).body.tables.find((x: { status: string }) => x.status === 'free');
    const coffee = (await pc.get('/api/menu')).body.categories[0].items[0];
    expect((await pc.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id })).status).toBe(201);
    const bill = (await pc.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect((await pc.post(`/api/bills/${bill.id}/payments`, { method: 'cash', tenderedPaise: 20000 })).status).toBe(201);
    await h.sync();
    expect((await owner.get(`/api/bills/${bill.id}`)).body.bill.status).toBe('paid');

    // The cloud goes back to the copy taken before the bill, and tells the outlet's hubs.
    const db = await getOwnerPool().connect();
    try {
      await db.query('BEGIN');
      await restoreTenant(db, copy, 'replace');
      expect(await bumpSyncEpoch(db, before, restaurantId)).toBe(1);
      await db.query('COMMIT');
    } finally {
      db.release();
    }
    expect((await owner.get(`/api/bills/${bill.id}`)).status).toBe(404);
    await h.sync();
    const back = (await owner.get(`/api/bills/${bill.id}`)).body.bill;
    expect([back.invoice, back.status]).toEqual([bill.invoice, 'paid']);
    expect(await h.syncStatus()).toBe('All changes synced');
  });
});
