import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { seed, seedOutlet } from '../db/seed.ts';
import { asAdmin } from '../db/tenant.ts';
import { addOutlet } from '../services/outlets.ts';
import { VIEW_ONLY } from '../services/sync.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createHub, type Hub } from './hub.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-multi-'));
const DEAD = 'http://127.0.0.1:1';

// A restaurant of its own with two outlets; the hub serves the second one.
const R = Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');
const CODE_A = `M${R}`;
const CODE_B = `N${R}`;
const OWNER = { email: `hub-multi-${R.toLowerCase()}@test.test`, password: 'hub-multi-pass' };

describe.skipIf(!hasDb)('Windows app at the second outlet of a chain', () => {
  let cloud: TestServer;
  let atA: ReturnType<typeof createClient>;
  let atB: ReturnType<typeof createClient>;
  let chainItem: string, hiddenItem: string;
  const hubs: Hub[] = [];

  async function hub(mode: 'connect' | 'restore' | 'existing', dataDir = dir(), serverUrl = cloud.url, outletCode: string | null = CODE_B) {
    const h = await createHub({ dataDir, mode, serverUrl, ...OWNER, outletCode: outletCode ?? undefined, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(h);
    return h;
  }
  function local(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k), patch: (p: string, b: unknown) => c.request('PATCH', p, b, k) };
  }
  async function till(outletId?: string) {
    const c = createClient(cloud.url);
    expect((await c.post('/api/auth/sign-in/email', OWNER)).status).toBe(200);
    expect((await c.post('/api/pos/terminals', { name: 'Browser', ...(outletId ? { outletId } : {}) })).status).toBe(201);
    expect((await c.post('/api/pos/switch-user', { pin: '9191' })).status).toBe(200);
    return c;
  }
  const items = async (api: { get: (p: string) => Promise<{ body: any }> }) =>
    ((await api.get('/api/menu')).body.categories as { items: any[] }[]).flatMap((c) => c.items) as { id: string; name: string; pricePaise: number; gstRate: number; outOfStock: boolean }[];

  beforeAll(async () => {
    await seed();
    const db = await getOwnerPool().connect();
    let restaurantId: string;
    try {
      await seedOutlet(db, {
        key: CODE_A,
        restaurant: { name: 'Chain Hub Cafe', address: '1 Test Road, Pune 411001', gstin: `27${R}CD1234C1Z${R[0]}`, fssai: '11112222333355' },
        outlet: { code: CODE_A, name: 'Chain Hub Cafe' },
        owner: { ...OWNER, name: 'Nisha', staffName: 'Nisha', pin: '9191' },
        staff: [],
        tables: [],
        categories: ['Outlet A only'],
        items: [{ name: 'A Special', category: 'Outlet A only', pricePaise: 5000, gstRate: 5 }],
        invitations: [],
      });
      restaurantId = (await db.query(`SELECT restaurant_id FROM outlets WHERE code = $1`, [CODE_A])).rows[0].restaurant_id;
    } finally {
      db.release();
    }
    const b = await asAdmin((d) => addOutlet(d, restaurantId!, { name: 'Chain Hub Two', code: CODE_B }));
    cloud = await startTestServer();
    atA = await till();
    atB = await till(b.outlet.id);
    const cat = await atA.post('/api/categories', { name: `Chain ${R}`, scope: 'chain' });
    expect(cat.status, cat.text).toBe(201);
    chainItem = (await atA.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Masala Dosa', pricePaise: 10000, gstRate: 5 })).body.item.id;
    hiddenItem = (await atA.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Rava Dosa', pricePaise: 11000, gstRate: 5 })).body.item.id;
    expect((await atB.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 12000, gstRate: 18 })).status).toBe(200);
    expect((await atB.put(`/api/menu/items/${hiddenItem}/override`, { available: false })).status).toBe(200);
    expect((await atB.post('/api/tables', { label: 'B1' })).status).toBe(201);
    expect((await atB.post('/api/staff', { name: 'Bala', role: 'cashier', pin: '3434' })).status).toBe(201);
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('asks which outlet when the owner runs several', async () => {
    await expect(hub('connect', dir(), cloud.url, null)).rejects.toThrow(/This account runs several outlets .*Enter the outlet code for this PC\./);
    await expect(hub('connect', dir(), cloud.url, 'ZZZZ')).rejects.toThrow(/Outlet ZZZZ is not one of yours/);
  });

  it('gets the chain menu with this outlet prices, bills offline, and syncs stock back to this outlet only', async () => {
    const dataDir = dir();
    const first = await hub('connect', dataDir);
    const menu = await items(local(first));
    expect(menu.find((i) => i.id === chainItem)).toMatchObject({ name: 'Masala Dosa', pricePaise: 12000, gstRate: 18 });
    expect(menu.some((i) => i.id === hiddenItem)).toBe(false);
    expect(menu.some((i) => i.name === 'A Special')).toBe(false);
    await first.stop();

    // No internet at the outlet.
    const off = await hub('existing', dataDir, DEAD);
    const pc = local(off);
    expect((await pc.post('/api/pos/switch-user', { pin: '3434' })).body.staff.name).toBe('Bala');
    expect((await pc.post('/api/shifts/open', { openingCash: 0 })).status).toBe(201);
    const t = (await pc.get('/api/tables')).body.tables.find((x: { label: string }) => x.label === 'B1');
    expect((await pc.post(`/api/tables/${t.id}/items`, { menuItemId: chainItem })).status).toBe(201);
    const bill = (await pc.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect(bill.total).toBe(14200); // ₹120 + 18 % GST = ₹141.60, rounded
    expect(bill.invoice).toMatch(new RegExp(`^${CODE_B}/`));
    expect((await pc.post(`/api/bills/${bill.id}/payments`, { method: 'cash' })).status).toBe(201);
    expect((await pc.patch(`/api/menu/items/${chainItem}/stock`, { outOfStock: true })).status).toBe(200);
    await off.stop();

    // Back online: the bill and the stock mark reach the cloud, for outlet B only.
    const on = await hub('existing', dataDir);
    await on.sync();
    expect(await on.syncStatus()).toBe('All changes synced');
    expect((await atB.get(`/api/bills/${bill.id}`)).body.bill).toMatchObject({ invoice: bill.invoice, total: 14200, status: 'paid' });
    expect((await items(atB)).find((i) => i.id === chainItem)?.outOfStock).toBe(true);
    expect((await items(atA)).find((i) => i.id === chainItem)).toMatchObject({ outOfStock: false, pricePaise: 10000 });

    // A new outlet price set online reaches the hub on the next sync; the stock mark stays.
    // (Stock at B is the Windows app's to change; the browser there is view-only for it.)
    expect((await atB.patch(`/api/menu/items/${chainItem}/stock`, { outOfStock: false })).body.error.message).toBe(VIEW_ONLY);
    expect((await atB.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 13000, gstRate: 18 })).status).toBe(200);
    await on.sync();
    expect((await items(local(on))).find((i) => i.id === chainItem)).toMatchObject({ pricePaise: 13000, outOfStock: true });
    // Switching the chain item off at B removes it from the hub.
    expect((await atB.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 13000, available: false })).status).toBe(200);
    await on.sync();
    expect((await items(local(on))).some((i) => i.id === chainItem)).toBe(false);
  });
});
