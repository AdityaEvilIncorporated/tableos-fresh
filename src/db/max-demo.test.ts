import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetAdminLimits } from '../api/routes/admin.ts';
import { resetSignInLimits } from '../api/routes/auth.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { featuresFor } from '../services/features.ts';
import { FEATURES } from '../shared/features.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { MAX_KEY, MAX_OUTLETS, MAX_OWNER, MAX_SEED, MAX_TILLS_PER_OUTLET, resetMaxFeatures, seedMax } from './max-demo.ts';
import { getOwnerPool } from './pg.ts';
import { ADMIN_TOTP_BASE32, ids } from './seed-data.ts';
import { seed } from './seed.ts';

/**
 * The max features restaurant (owner decision, 13 Dec 2026): three outlets at Level 5 with every pack,
 * many tills and staff, and a heavy day of trade. A full day runs at the top level, then at Level 1 with
 * the bigger features switched off, then back.
 */
const url = process.env.DATABASE_URL;
const rid = ids.restaurant(MAX_KEY);

describe.skipIf(!url)('max features restaurant (npm run db:max)', () => {
  let s: TestServer;
  let admin: TestClient;
  let bills = 0;

  beforeAll(async () => {
    await seed(url);
    bills = (await seedMax(url, { days: 1, billsPerDay: 25 })).bills;
    await withDb((db) => resetMaxFeatures(db));
    s = await startTestServer();
    resetSignInLimits();
    admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
  }, 300_000);
  afterAll(async () => {
    await withDb((db) => resetMaxFeatures(db));
    await s?.close();
  });

  async function withDb<T>(fn: (db: pg.ClientBase) => Promise<T>) {
    const c = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL ?? url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  /** The owner on a new till at one outlet. */
  async function till(code: (typeof MAX_OUTLETS)[number]) {
    resetSignInLimits();
    const c = createClient(s.url);
    expect((await c.post('/api/auth/sign-in/email', { email: MAX_OWNER.email, password: MAX_OWNER.password })).status).toBe(200);
    const t = await c.post('/api/pos/terminals', { name: `Test till ${code}`, outletId: ids.outlet(code) });
    expect(t.status, t.text).toBe(201);
    expect((await c.post('/api/pos/switch-user', { pin: MAX_OWNER.pin })).status).toBe(200);
    return c;
  }

  it('has three outlets, 27 staff and 8 tills each, 40 tables, four stations and a heavy day of trade; loading again changes nothing', async () => {
    const db = getOwnerPool();
    const count = async () =>
      (await db.query(
        `SELECT (SELECT count(*) FROM outlets WHERE restaurant_id = $1)::int AS outlets, (SELECT count(*) FROM staff WHERE restaurant_id = $1)::int AS staff,
                (SELECT count(*) FROM terminals WHERE restaurant_id = $1 AND name LIKE 'Till %')::int AS tills, (SELECT count(*) FROM tables WHERE restaurant_id = $1 AND kind = 'table')::int AS tables,
                (SELECT count(*) FROM kitchen_stations WHERE restaurant_id = $1 AND deleted_at IS NULL)::int AS stations,
                (SELECT count(*) FROM bills WHERE restaurant_id = $1)::int AS bills`,
        [rid],
      )).rows[0];
    const before = await count();
    expect(before).toMatchObject({ outlets: 3, staff: 3 * (MAX_SEED[0].staff.length + 1), tills: 3 * MAX_TILLS_PER_OUTLET, tables: 120, stations: 12 });
    expect(MAX_SEED[0].staff.length + 1).toBe(27);
    expect([0, 75]).toContain(bills); // 0 when an earlier run already loaded the trade
    expect(before.bills).toBeGreaterThanOrEqual(75);
    await seedMax(url);
    expect(await count()).toEqual(before);
  });

  it('every built feature is on at every outlet (Level 5, Cafe, Outlet and Bar packs)', async () => {
    for (const code of MAX_OUTLETS) {
      const f = await featuresFor(getOwnerPool(), { restaurantId: rid, outletId: ids.outlet(code) }, new Date());
      for (const d of FEATURES.filter((x) => x.built)) expect(f[d.key].on, `${code} ${d.key}`).toBe(true);
    }
    const v = (await admin.get(`/api/admin/restaurants/${rid}/features`)).body;
    expect(v).toMatchObject({ level: 5, businessType: 'fine_dining' });
    expect(v.addons.map((a: { addonKey: string }) => a.addonKey)).toEqual(expect.arrayContaining(['bar', 'cafe', 'outlet']));
  });

  it('a full day at Level 5: shift, table order split to stations, kitchen screen, QR order, bill, payments, reports and the owner view', async () => {
    const owner = await till('GPA');
    await owner.post('/api/shifts/close', { countedCash: 0 });
    expect((await owner.post('/api/shifts/open', { openingCash: 500000 })).status).toBe(201);
    const tables = (await owner.get('/api/tables')).body.tables as { id: string; label: string; code: string; status: string }[];
    expect(tables).toHaveLength(40);
    const [t1, t2] = tables.filter((t) => t.status === 'free');
    const menu = (await owner.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string; variants: { id: string }[] }[];
    const item = (name: string) => menu.find((i) => i.name === name)!.id;
    for (const [name, qty] of [['Paneer Tikka', 2], ['Butter Chicken', 1], ['Virgin Mojito', 2], ['Cappuccino', 1]] as const) {
      const body: Record<string, unknown> = { menuItemId: item(name), qty };
      if (name === 'Cappuccino') body.variantId = menu.find((i) => i.name === name)!.variants[0].id;
      const r = await owner.post(`/api/tables/${t1.id}/items`, body);
      expect(r.status, r.text).toBe(201);
    }
    const sent = await owner.post(`/api/tables/${t1.id}/send`, {});
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.tickets.map((t: { station: string }) => t.station)).toEqual(['kitchen', 'tandoor', 'cafe', 'bar']);
    for (const station of ['tandoor', 'kitchen', 'cafe', 'bar']) {
      const b = await owner.get(`/api/kds/board?station=${station}`);
      expect(b.status, b.text).toBe(200);
    }

    expect((await owner.post('/api/pos/heartbeat', {})).status).toBe(200);
    const guest = createClient(s.url);
    const qr = await guest.post(`/api/public/tables/${t2.code}/orders`, { items: [{ menuItemId: item('Cafe Latte'), qty: 2 }] });
    expect(qr.status, qr.text).toBe(201);
    expect((await owner.post(`/api/qr-orders/${qr.body.order.id}/accept`, {})).status).toBe(200);

    for (const t of [t1, t2]) {
      const bill = await owner.post(`/api/tables/${t.id}/bill`, {});
      expect(bill.status, bill.text).toBe(201);
      const pay = await owner.post(`/api/bills/${bill.body.bill.id}/payments`, { method: 'upi', reference: `UPI${t.label}` });
      expect(pay.status, pay.text).toBe(201);
    }
    expect((await owner.get('/api/reports/daily')).status).toBe(200);
    const overview = await owner.get('/api/owner/overview');
    expect(overview.status, overview.text).toBe(200);
    expect(overview.body.outlets).toHaveLength(3);
    expect((await owner.get('/api/owner/reports')).status).toBe(200);
    const closed = await owner.post('/api/shifts/close', { countedCash: 500000 });
    expect(closed.status, closed.text).toBe(200);
  });

  it('the same day at Level 1: bigger features refuse with plain reasons, ordering, billing and daily sales still work; back to Level 5 after', async () => {
    resetAdminLimits();
    const lv = await admin.patch(`/api/admin/restaurants/${rid}/level`, { level: 1 });
    expect(lv.status, lv.text).toBe(200);
    // Packs and add-ons still bring their features; end them now, and drop the demo's overrides, to see the smallest setup.
    await withDb((db) => db.query(`DELETE FROM feature_overrides WHERE restaurant_id = $1`, [rid]));
    for (const p of (await admin.get(`/api/admin/restaurants/${rid}/features`)).body.addons.map((a: { addonKey: string }) => a.addonKey)) {
      resetAdminLimits();
      expect((await admin.del(`/api/admin/restaurants/${rid}/addons/${p}?now=1`)).status).toBe(200);
    }
    const owner = await till('GPB');
    const off = (await owner.get('/api/features')).body.features as { key: string; on: boolean; message?: string }[];
    const byKey = Object.fromEntries(off.map((f) => [f.key, f]));
    for (const k of ['kitchen_screen_and_stations', 'qr_menu_and_ordering', 'cash_shifts', 'multiple_outlets', 'tables_move_and_merge', 'full_reports']) {
      expect(byKey[k].on, k).toBe(false);
      expect(byKey[k].message, k).toMatch(/not part of your plan|needs/);
    }
    expect((await owner.get('/api/kds/board')).body.error.code).toBe('plan_feature');
    expect((await owner.post('/api/shifts/open', { openingCash: 0 })).body.error.code).toBe('plan_feature');
    expect((await owner.get('/api/owner/reports/compare')).body.error.code).toBe('plan_feature');
    expect((await owner.post('/api/pos/switch-outlet', { outletId: ids.outlet('GPA'), pin: MAX_OWNER.pin })).body.error.code).toBe('plan_feature');
    const tables = (await owner.get('/api/tables')).body.tables as { id: string; status: string }[];
    const free = tables.find((x) => x.status === 'free')!;
    const menu = (await owner.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string }[];
    const dal = menu.find((i) => i.name === 'Dal Tadka')!.id;
    // Tables are off: a new table order is refused, an order without a table works (kitchen ticket on screen, not printed).
    expect((await owner.post(`/api/tables/${free.id}/items`, { menuItemId: dal, qty: 1 })).body.error.code).toBe('plan_feature');
    const started = await owner.post('/api/counter-orders', {});
    expect(started.status, started.text).toBe(201);
    const t = started.body.table as { id: string; label: string };
    expect(t.label).toBe(`#${started.body.orderNo}`);
    expect((await owner.post(`/api/tables/${t.id}/items`, { menuItemId: dal, qty: 1 })).status).toBe(201);
    const sent = await owner.post(`/api/tables/${t.id}/send`, {});
    expect(sent.status, sent.text).toBe(200);
    const bill = await owner.post(`/api/tables/${t.id}/bill`, {});
    expect(bill.status, bill.text).toBe(201);
    expect(bill.body.bill.table).toBe(t.label);
    expect((await owner.post(`/api/bills/${bill.body.bill.id}/payments`, { method: 'cash', received: 100000 })).status).toBe(201);
    expect((await owner.get('/api/reports/daily')).status).toBe(200);

    await withDb((db) => resetMaxFeatures(db));
    const back = await featuresFor(getOwnerPool(), { restaurantId: rid, outletId: ids.outlet('GPB') }, new Date());
    for (const d of FEATURES.filter((x) => x.built)) expect(back[d.key].on, d.key).toBe(true);
  });
});
