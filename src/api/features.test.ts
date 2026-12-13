import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { withTenant } from '../db/tenant.ts';
import { featuresFor } from '../services/features.ts';
import { FEATURES, UI_ONLY } from '../shared/features.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { GUARDED_FEATURES } from './middleware/features.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const NO_ID = '00000000-0000-4000-8000-000000000000';
const here = path.dirname(fileURLToPath(import.meta.url));

describe.skipIf(!hasDb)('feature switches', () => {
  let s: TestServer;
  let admin: TestClient;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    admin = await superAdmin();
  }, 30_000);
  afterAll(() => s.close());

  async function adminAs(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }
  function superAdmin() {
    return adminAs('admin@tableos.test', 'demo-admin-pass');
  }

  /** A fresh cafe (tables, kitchen and bar stations) with its owner signed in on one till. */
  async function restaurant(planId = 'chain') {
    resetAdminLimits();
    const c = rnd(4);
    const email = `feat-${c.toLowerCase()}@example.test`;
    const r = await admin.post('/api/admin/restaurants', { name: `Feature ${c} Cafe`, ownerEmail: email, city: 'Pune', planId, templateKey: 'cafe' });
    expect(r.status, r.text).toBe(201);
    const owner = createClient(s.url);
    const pw = 'feature-owner-pass-1';
    expect((await owner.post(`/api/invites/${r.body.inviteLink.split('/').pop()}/accept`, { password: pw, confirmPassword: pw, pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: pw })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    const id = r.body.restaurant.id as string;
    const outletId = (await owner.get('/api/me')).body.outlet.id as string;
    const tables = (await owner.get('/api/tables')).body.tables as { id: string; code: string }[];
    return { id, outletId, owner, email, pw, table: tables[0] };
  }

  const toggle = async (id: string, featureKey: string, enabled: boolean, outletId?: string) => {
    resetAdminLimits();
    const r = await admin.put(`/api/admin/restaurants/${id}/features/switch`, { featureKey, enabled, outletId });
    expect(r.status, r.text).toBe(200);
  };

  it('every built feature has a route guard or is listed as UI only', () => {
    for (const f of FEATURES.filter((x) => x.built)) {
      expect(GUARDED_FEATURES.has(f.key) || UI_ONLY.includes(f.key), `${f.key} has no guard`).toBe(true);
    }
    for (const k of UI_ONLY) expect(GUARDED_FEATURES.has(k), `${k} is guarded, take it off UI_ONLY`).toBe(false);
    for (const k of GUARDED_FEATURES) expect(FEATURES.find((f) => f.key === k)?.built, `${k} is guarded but not built`).toBe(true);
  });

  it('GET /api/features lists every feature with its state; a new restaurant without a level has every built feature', async () => {
    const { owner } = await restaurant();
    const r = await owner.get('/api/features');
    expect(r.status, r.text).toBe(200);
    expect(r.body.source).toBe('cloud');
    expect(r.body.features).toHaveLength(FEATURES.length);
    const by = Object.fromEntries(r.body.features.map((f: { key: string }) => [f.key, f]));
    for (const f of FEATURES) expect(by[f.key].on, f.key).toBe(f.built);
    expect(by.token_numbers).toMatchObject({ on: false, reason: 'not_entitled', message: 'Token numbers is not part of your plan. Ask TableOS support to add it.' });
    expect((await createClient(s.url).get('/api/features')).status).toBe(401);
  });

  /** Every guarded route: 403 with the switch off, anything but feature_off with it on. Ids are made up: the guard answers first. */
  it('each guarded route refuses with feature_off when its switch is off, and works again when on', async () => {
    const { id, outletId, owner, email, pw, table } = await restaurant();
    const guest = createClient(s.url);
    const cases: { key: string; call: () => Promise<{ status: number; body: any; text: string }>; message?: string }[] = [
      { key: 'tables_move_and_merge', call: () => owner.post(`/api/tables/${table.id}/move`, { toTableId: NO_ID }) },
      { key: 'tables_move_and_merge', call: () => owner.post(`/api/tables/${table.id}/merge`, { intoTableId: NO_ID }) },
      { key: 'cancel_kitchen_ticket', call: () => owner.post(`/api/order-items/${NO_ID}/cancel`, { reason: 'Guest left' }) },
      { key: 'order_notes', call: () => owner.post(`/api/tables/${table.id}/items`, { menuItemId: NO_ID, note: 'no onion' }) },
      { key: 'order_notes', call: () => owner.patch(`/api/order-items/${NO_ID}`, { note: 'less spicy' }) },
      { key: 'discounts_with_pin', call: () => owner.post(`/api/tables/${table.id}/bill/preview`, { discount: { type: 'percent', value: 10 } }) },
      { key: 'discounts_with_pin', call: () => owner.post(`/api/tables/${table.id}/bill`, { discount: { type: 'percent', value: 10 } }) },
      { key: 'card_payment_record', call: () => owner.post(`/api/bills/${NO_ID}/payments`, { method: 'card', amount: 100 }) },
      { key: 'void_and_refund', call: () => owner.post(`/api/bills/${NO_ID}/refund`, { amount: 100, reason: 'Wrong item' }) },
      { key: 'out_of_stock_flag', call: () => owner.patch(`/api/menu/items/${NO_ID}/stock`, { outOfStock: true }) },
      { key: 'out_of_stock_flag', call: () => owner.get('/api/stock/alerts') },
      { key: 'photo_menu_import', call: () => owner.post('/api/menu/import/photo', 'x') },
      { key: 'kitchen_screen_and_stations', call: () => owner.get('/api/kds/board') },
      { key: 'kitchen_screen_and_stations', call: () => owner.put('/api/kds/stations', { stations: [] }) },
      { key: 'kitchen_screen_and_stations', call: () => owner.put(`/api/kds/categories/${NO_ID}/station`, { station: null }) },
      { key: 'qr_menu_and_ordering', call: () => owner.get('/api/tables/qr-sheet.pdf') },
      { key: 'qr_menu_and_ordering', call: () => owner.get(`/api/tables/${table.id}/qr.svg`) },
      { key: 'qr_menu_and_ordering', call: () => guest.get(`/api/public/tables/${table.code}/menu`), message: 'QR ordering is not available at this restaurant. Please ask the staff.' },
      { key: 'qr_menu_and_ordering', call: () => guest.post(`/api/public/tables/${table.code}/orders`, { items: [] }), message: 'QR ordering is not available at this restaurant. Please ask the staff.' },
      { key: 'printed_bill', call: () => owner.post(`/api/bills/${NO_ID}/reprint`, {}) },
      { key: 'printed_kitchen_ticket', call: () => owner.post(`/api/kitchen-tickets/${NO_ID}/reprint`, {}) },
      { key: 'network_printer', call: () => owner.put('/api/settings/printer', { mode: 'network', ip: '192.168.1.50', port: 9100 }) },
      { key: 'cash_shifts', call: () => owner.post('/api/shifts/open', { openingCash: 100000 }) },
      { key: 'daily_sales_summary', call: () => owner.get('/api/reports/daily') },
      { key: 'daily_sales_summary', call: () => owner.get('/api/reports/summary') },
      { key: 'full_reports', call: () => owner.get('/api/owner/reports') },
      { key: 'full_reports', call: () => owner.get('/api/owner/reports/compare') },
      { key: 'staff_roles', call: () => owner.post('/api/staff', { name: 'Ravi', role: 'waiter', pin: '2468' }) },
      { key: 'staff_roles', call: () => owner.post('/api/staff/bulk', { lines: 'Ravi - waiter' }) },
      { key: 'staff_roles', call: () => owner.patch(`/api/staff/${NO_ID}`, { role: 'waiter' }) },
      { key: 'multiple_outlets', call: () => owner.post('/api/pos/switch-outlet', { outletId: NO_ID, pin: '8642' }) },
      { key: 'multiple_outlets', call: () => owner.post('/api/owner/menu/copy', { fromOutletId: NO_ID }) },
      { key: 'multiple_outlets', call: () => owner.post('/api/owner/menu/share', { itemIds: [] }) },
      { key: 'offline_windows_app', call: () => createClient(s.url).post('/api/hub/register', { email, password: pw, name: 'Billing PC' }) },
    ];
    // Every route guard in the app is covered here.
    for (const k of GUARDED_FEATURES) if (k !== 'email_summary') expect(cases.map((c) => c.key), `${k} has no switch-off test`).toContain(k);

    for (const k of new Set(cases.map((c) => c.key))) await toggle(id, k, false, FEATURES.find((f) => f.key === k)!.level === 'outlet' ? outletId : undefined);
    for (const c of cases) {
      const r = await c.call();
      expect(r.status, `${c.key}: ${r.text}`).toBe(403);
      expect(r.body.error.code, c.key).toBe('feature_off');
      const name = FEATURES.find((f) => f.key === c.key)!.name;
      expect(r.body.error.message, c.key).toEqual(c.message ?? expect.stringContaining(`${name} is not switched on for this`));
    }
    for (const k of new Set(cases.map((c) => c.key))) await toggle(id, k, true, FEATURES.find((f) => f.key === k)!.level === 'outlet' ? outletId : undefined);
    for (const c of cases) {
      const r = await c.call();
      expect(r.body?.error?.code, `${c.key} with the switch on: ${r.text}`).not.toBe('feature_off');
    }
  });

  it('the restaurant-wide switch covers every outlet; an outlet switch beats it', async () => {
    const { id, outletId, owner } = await restaurant();
    await toggle(id, 'kitchen_screen_and_stations', false);
    expect((await owner.get('/api/kds/board')).status).toBe(403);
    await toggle(id, 'kitchen_screen_and_stations', true, outletId);
    expect((await owner.get('/api/kds/board')).status).toBe(200);
    const r = await admin.put(`/api/admin/restaurants/${id}/features/switch`, { featureKey: 'multiple_outlets', enabled: false, outletId });
    expect(r.status).toBe(422);
    expect(r.body.error.fields.outletId).toBe('This feature is switched for the whole restaurant, not per outlet.');
  });

  it('marking an item back in stock and closing a shift still work with their switches off', async () => {
    const { id, outletId, owner } = await restaurant();
    const item = (await owner.get('/api/menu')).body.categories[0].items[0];
    expect((await owner.patch(`/api/menu/items/${item.id}/stock`, { outOfStock: true })).status).toBe(200);
    expect((await owner.post('/api/shifts/open', { openingCash: 100000 })).status).toBe(201);
    await toggle(id, 'out_of_stock_flag', false, outletId);
    await toggle(id, 'cash_shifts', false, outletId);
    const back = await owner.patch(`/api/menu/items/${item.id}/stock`, { outOfStock: false });
    expect(back.status, back.text).toBe(200);
    const close = await owner.post('/api/shifts/close', { countedCash: 100000 });
    expect(close.status, close.text).toBe(200);
    expect((await owner.post('/api/shifts/open', { openingCash: 100000 })).body.error.code).toBe('feature_off');
  });

  it('a level without the feature refuses with plan_feature; Grandfathered keeps every built feature at any level', async () => {
    const { id, owner } = await restaurant();
    resetAdminLimits();
    expect((await admin.patch(`/api/admin/restaurants/${id}/level`, { level: 1, businessType: 'cafe' })).status).toBe(200);
    const board = await owner.get('/api/kds/board');
    expect(board.status).toBe(403);
    expect(board.body.error).toEqual({ code: 'plan_feature', message: 'Kitchen screen and stations is not part of your plan. Ask TableOS support to add it.' });
    expect((await owner.post(`/api/tables/${NO_ID}/move`, { toTableId: NO_ID })).body.error.code).toBe('plan_feature');
    // Level 1 still sells: menu, order and bill routes have no switch.
    expect((await owner.get('/api/menu')).status).toBe(200);
    // Add-ons: the Cafe pack brings QR ordering and the tables it needs.
    resetAdminLimits();
    expect((await admin.post(`/api/admin/restaurants/${id}/addons`, { addonKey: 'cafe', monthlyPaise: 49900 })).status).toBe(201);
    expect((await owner.get('/api/tables/qr-sheet.pdf')).status).toBe(200);
    expect((await owner.post(`/api/tables/${NO_ID}/move`, { toTableId: NO_ID })).body?.error?.code).not.toMatch(/plan_feature|feature_off/);
    // Grandfathered (what migration 062 gives every existing restaurant) brings back everything built.
    await getOwnerPool().query(`INSERT INTO restaurant_addons(restaurant_id, addon_key, approved_by) VALUES ($1, 'grandfathered', 'test')`, [id]);
    expect((await owner.get('/api/kds/board')).status).toBe(200);
    // An override with a reason beats the plan.
    resetAdminLimits();
    const ov = await admin.post(`/api/admin/restaurants/${id}/features/overrides`, { featureKey: 'kitchen_screen_and_stations', enabled: false, reason: 'Kitchen tablet broken' });
    expect(ov.status, ov.text).toBe(201);
    expect((await owner.get('/api/kds/board')).body.error.code).toBe('plan_feature');
    resetAdminLimits();
    expect((await admin.post(`/api/admin/restaurants/${id}/features/overrides`, { featureKey: 'tips', enabled: true })).body.error.fields.reason).toBeTruthy();
    const view = await admin.get(`/api/admin/restaurants/${id}/features`);
    expect(view.body).toMatchObject({ level: 1, levelName: 'Basic', businessType: 'cafe', grandfathered: true });
    expect(view.body.overrides).toEqual([expect.objectContaining({ featureKey: 'kitchen_screen_and_stations', enabled: false, reason: 'Kitchen tablet broken' })]);
    const audit = await getOwnerPool().query(`SELECT action FROM admin_audit_log WHERE target_restaurant_id = $1 AND action LIKE 'feature.%' ORDER BY created_at`, [id]);
    expect(audit.rows.map((x) => x.action)).toEqual(['feature.level_changed', 'feature.addon_added', 'feature.override_set']);
  });

  it('the kill switch pauses a feature everywhere with a plain message; super admins only', async () => {
    const { owner } = await restaurant();
    const support = await adminAs('support@tableos.test', 'demo-support-pass');
    expect((await support.put('/api/admin/features/kitchen_screen_and_stations/kill', { killed: true, reason: 'Board crash' })).status).toBe(403);
    resetAdminLimits();
    expect((await admin.put('/api/admin/features/kitchen_screen_and_stations/kill', { killed: true, reason: 'Board crash' })).status).toBe(200);
    try {
      const r = await owner.get('/api/kds/board');
      expect(r.body.error).toEqual({ code: 'feature_off', message: 'Kitchen screen and stations is paused by TableOS for now. Try again later or ask TableOS support.' });
      expect((await admin.get('/api/admin/features')).body.killSwitches).toEqual([expect.objectContaining({ featureKey: 'kitchen_screen_and_stations', killed: true })]);
    } finally {
      resetAdminLimits();
      expect((await admin.put('/api/admin/features/kitchen_screen_and_stations/kill', { killed: false, reason: 'Fixed' })).status).toBe(200);
    }
    expect((await owner.get('/api/kds/board')).status).toBe(200);
  });

  it('QR ordering cannot be switched off while QR orders wait (409 feature_in_use)', async () => {
    const { id, owner, table } = await restaurant();
    expect((await owner.post('/api/pos/heartbeat', {})).status).toBe(200);
    const item = (await owner.get('/api/menu')).body.categories[0].items.find((i: { variants: unknown[] }) => !i.variants.length);
    const order = await createClient(s.url).post(`/api/public/tables/${table.code}/orders`, { items: [{ menuItemId: item.id, qty: 1 }] });
    expect(order.status, order.text).toBe(201);
    resetAdminLimits();
    const r = await admin.put(`/api/admin/restaurants/${id}/features/switch`, { featureKey: 'qr_menu_and_ordering', enabled: false });
    expect(r.status).toBe(409);
    expect(r.body.error).toEqual({ code: 'feature_in_use', message: '1 QR order is waiting. Accept or reject it first, then switch QR ordering off.' });
    expect((await owner.post(`/api/qr-orders/${order.body.order.id}/reject`, { reason: 'Kitchen closed' })).status).toBe(200);
    await toggle(id, 'qr_menu_and_ordering', false);
  });

  it('a pending QR order can still be accepted after QR ordering is switched off by an override', async () => {
    const { id, owner, table } = await restaurant();
    expect((await owner.post('/api/pos/heartbeat', {})).status).toBe(200);
    const item = (await owner.get('/api/menu')).body.categories[0].items.find((i: { variants: unknown[] }) => !i.variants.length);
    const order = await createClient(s.url).post(`/api/public/tables/${table.code}/orders`, { items: [{ menuItemId: item.id, qty: 1 }] });
    expect(order.status).toBe(201);
    // Expiry of an entitlement does not ask: simulate it straight in the database.
    await getOwnerPool().query(
      `INSERT INTO feature_overrides(restaurant_id, feature_key, enabled, reason, created_by) VALUES ($1, 'qr_menu_and_ordering', false, 'Pack expired', 'test')`,
      [id],
    );
    expect((await createClient(s.url).get(`/api/public/tables/${table.code}/menu`)).status).toBe(403);
    const acc = await owner.post(`/api/qr-orders/${order.body.order.id}/accept`, {});
    expect(acc.status, acc.text).toBe(200);
  });

  it('legacy plans keep their limits, now read through the feature system; an override lifts one', async () => {
    const levels = (await admin.get('/api/admin/plans')).body;
    expect(levels.plans.map((p: { id: string }) => p.id)).toEqual(['starter', 'growth', 'chain']);
    expect(levels.levels.map((p: { name: string; pricePaiseMonth: number }) => [p.name, p.pricePaiseMonth])).toEqual([
      ['Basic', 0], ['Counter', 0], ['Dine-in', 0], ['Smart', 0], ['Automated', 0],
    ]);
    const limits = await getOwnerPool().query(`SELECT plan_id, feature_key, limit_value FROM plan_features WHERE feature_key LIKE 'limit\\_%' ORDER BY plan_id, feature_key`);
    expect(limits.rows.map((x) => `${x.plan_id}.${x.feature_key}=${x.limit_value}`)).toEqual([
      'growth.limit_outlets=3', 'growth.limit_staff=40', 'growth.limit_tills=8', 'starter.limit_outlets=1', 'starter.limit_staff=10', 'starter.limit_tills=2',
    ]);
    const { id, email, pw } = await restaurant('starter');
    const till = async () => {
      const t = createClient(s.url);
      await t.post('/api/auth/sign-in/email', { email, password: pw });
      return t.post('/api/pos/terminals', { name: 'Another till' });
    };
    expect((await till()).status).toBe(201);
    const third = await till();
    expect(third.status).toBe(403);
    expect(third.body.error).toEqual({ code: 'plan_limit', message: 'Your Starter plan allows 2 tills. Ask TableOS support to change your plan.' });
    resetAdminLimits();
    expect((await admin.post(`/api/admin/restaurants/${id}/features/overrides`, { featureKey: 'limit_tills', limitValue: 3, reason: 'Festival week' })).status).toBe(201);
    expect((await till()).status).toBe(201);
    expect((await till()).body.error.message).toBe('Your Starter plan allows 3 tills. Ask TableOS support to change your plan.');
  });

  it('migration 062 gives every existing restaurant Grandfathered', async () => {
    const pool = getOwnerPool();
    await pool.query(`DELETE FROM restaurant_addons WHERE addon_key = 'grandfathered'`);
    const sql = readFileSync(path.join(here, '../db/migrations/pg/062_grandfathered.sql'), 'utf8');
    await pool.query(sql);
    const missing = await pool.query(`SELECT count(*)::int AS n FROM restaurants r WHERE NOT EXISTS (SELECT 1 FROM restaurant_addons a WHERE a.restaurant_id = r.id AND a.addon_key = 'grandfathered')`);
    expect(missing.rows[0].n).toBe(0);
    await pool.query(sql);
    const twice = await pool.query(`SELECT restaurant_id FROM restaurant_addons WHERE addon_key = 'grandfathered' GROUP BY restaurant_id HAVING count(*) > 1`);
    expect(twice.rowCount).toBe(0);
    // A grandfathered restaurant put on Basic still has every built feature.
    const r = (await pool.query(`SELECT id FROM restaurants ORDER BY created_at LIMIT 1`)).rows[0].id as string;
    await pool.query(`UPDATE restaurants SET level_id = 'level_1' WHERE id = $1`, [r]);
    try {
      const f = await featuresFor(pool, { restaurantId: r, outletId: null }, new Date());
      for (const x of FEATURES.filter((y) => y.built)) expect(f[x.key].on, x.key).toBe(true);
    } finally {
      await pool.query(`UPDATE restaurants SET level_id = NULL WHERE id = $1`, [r]);
    }
  });

  it('owners read their own feature rows but cannot write switches or overrides, nor read another restaurant\'s requests', async () => {
    const a = await restaurant();
    const b = await restaurant();
    await getOwnerPool().query(`INSERT INTO feature_requests(restaurant_id, feature_key, requested_by, note) VALUES ($1, 'tips', 'owner', 'please')`, [b.id]);
    await toggle(a.id, 'tables_move_and_merge', false);
    await withTenant({ restaurantId: a.id }, async (db) => {
      expect((await db.query(`SELECT count(*)::int AS n FROM feature_settings`)).rows[0].n).toBe(1);
      expect((await db.query(`SELECT count(*)::int AS n FROM feature_requests`)).rows[0].n).toBe(0);
      await db.query(`INSERT INTO feature_requests(restaurant_id, feature_key, requested_by) VALUES ($1, 'tips', 'owner')`, [a.id]);
    });
    await expect(withTenant({ restaurantId: a.id }, (db) => db.query(`UPDATE feature_settings SET enabled = true`))).rejects.toThrow(/permission denied/);
    await expect(withTenant({ restaurantId: a.id }, (db) =>
      db.query(`INSERT INTO feature_overrides(restaurant_id, feature_key, enabled, reason, created_by) VALUES ($1, 'tips', true, 'mine', 'me')`, [a.id]),
    )).rejects.toThrow(/permission denied/);
    await expect(withTenant({ restaurantId: a.id }, (db) =>
      db.query(`INSERT INTO restaurant_addons(restaurant_id, addon_key, approved_by) VALUES ($1, 'cafe', 'me')`, [a.id]),
    )).rejects.toThrow(/permission denied/);
    await expect(withTenant({ restaurantId: a.id }, (db) => db.query(`SELECT * FROM feature_kill_switches`))).rejects.toThrow(/permission denied/);
    await expect(withTenant({ restaurantId: a.id }, (db) =>
      db.query(`INSERT INTO feature_requests(restaurant_id, feature_key, requested_by) VALUES ($1, 'tips', 'owner')`, [b.id]),
    )).rejects.toThrow(/row-level security/);
  });
});
