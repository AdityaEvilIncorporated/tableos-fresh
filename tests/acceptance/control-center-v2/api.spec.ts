import { test, expect } from '@playwright/test';
import { ADMIN_SECRET, adminApi, newApi, totp, type Api } from '../fixtures/api.ts';
import { createRestaurant, findRestaurant, restaurantPayload } from '../fixtures/restaurant.ts';

/** The seeded support admin (docs/seed.md): same authenticator key as the super admin. */
async function supportApi(): Promise<Api> {
  const api = await newApi();
  const r = await api.post('/api/auth/sign-in/email', { email: 'support@tableos.test', password: 'demo-support-pass' });
  expect(r.status, r.text).toBeLessThan(300);
  let v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  if (v.status >= 300) v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
  expect(v.status, v.text).toBeLessThan(300);
  return api;
}

test('dashboard lists every restaurant with live health and totals; search, filter and sort work', async () => {
  const admin = await adminApi();
  try {
    const r = await createRestaurant(admin);
    const all = await admin.get('/api/admin/restaurants');
    expect(all.status).toBe(200);
    expect(all.body.totals).toEqual(expect.objectContaining({ restaurants: all.body.restaurants.length }));
    for (const k of ['liveNow', 'ordersToday', 'salesTodayPaise', 'needAttention']) expect(typeof all.body.totals[k]).toBe('number');
    const row = all.body.restaurants.find((x: any) => x.id === r.id);
    expect(row).toEqual(expect.objectContaining({ health: 'not_live', lastHeartbeatAt: null, ordersToday: 0, salesTodayPaise: 0, printer: 'not_tested', errors24h: 0 }));
    const found = await admin.get(`/api/admin/restaurants?q=${encodeURIComponent(r.payload.outletCode.toLowerCase())}`);
    expect(found.body.restaurants.map((x: any) => x.id)).toEqual([r.id]);
    const suspended = await admin.get('/api/admin/restaurants?status=suspended');
    expect(suspended.body.restaurants.every((x: any) => x.status === 'suspended')).toBe(true);
    const sales = (await admin.get('/api/admin/restaurants?sort=sales&dir=desc')).body.restaurants.map((x: any) => x.salesTodayPaise);
    expect(sales).toEqual([...sales].sort((a: number, b: number) => b - a));
    expect((await admin.get('/api/admin/restaurants?sort=bogus')).status).toBe(422);
  } finally { await admin.dispose(); }
});

test('detail overview: outlets, staff counts, invites, notes and activity', async () => {
  const admin = await adminApi();
  try {
    const demo = await findRestaurant(admin, 'DEMO');
    const o = await admin.get(`/api/admin/restaurants/${demo.id}/overview`);
    expect(o.status).toBe(200);
    expect(o.body.outlets[0]).toEqual(expect.objectContaining({ code: 'DEMO', staff: expect.objectContaining({ owner: 1 }) }));
    expect(Array.isArray(o.body.invites)).toBe(true);
    const n = await admin.post(`/api/admin/restaurants/${demo.id}/notes`, { body: 'Acceptance note' });
    expect(n.status).toBe(201);
    const again = await admin.get(`/api/admin/restaurants/${demo.id}/overview`);
    expect(again.body.notes[0]).toEqual(expect.objectContaining({ body: 'Acceptance note', author: 'admin@tableos.test' }));
    // Other suites move the test clock, so look for the entry rather than its position.
    expect(again.body.activity).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'restaurant.note_added', source: 'admin' })]));
  } finally { await admin.dispose(); }
});

test('bulk suspend and reactivate with a reason, one audit entry per change', async () => {
  const admin = await adminApi();
  try {
    const a = await createRestaurant(admin);
    const b = await createRestaurant(admin);
    expect((await admin.post('/api/admin/restaurants/bulk', { ids: [a.id, b.id], action: 'suspend' })).status).toBe(422);
    const s = await admin.post('/api/admin/restaurants/bulk', { ids: [a.id, b.id], action: 'suspend', reason: 'Acceptance check' });
    expect(s.status, s.text).toBe(200);
    expect(s.body.message).toBe('2 suspended.');
    const again = await admin.post('/api/admin/restaurants/bulk', { ids: [a.id], action: 'suspend', reason: 'Acceptance check' });
    expect(again.body.message).toBe('0 suspended, 1 already suspended.');
    const back = await admin.post('/api/admin/restaurants/bulk', { ids: [a.id, b.id], action: 'reactivate', reason: 'Acceptance done' });
    expect(back.body.message).toBe('2 reactivated.');
    const log = await admin.get(`/api/admin/audit?restaurant=${a.id}`);
    expect(log.body.entries.map((e: any) => e.action)).toEqual(['restaurant.reactivated', 'restaurant.suspended', 'restaurant.created']);
  } finally { await admin.dispose(); }
});

test('support role: reads and views as owner, refused super-admin actions', async () => {
  const admin = await adminApi();
  const support = await supportApi();
  try {
    const demo = await findRestaurant(admin, 'DEMO');
    expect((await support.get('/api/admin/me')).body.role).toBe('support');
    expect((await support.get('/api/admin/restaurants')).status).toBe(200);
    const refused = [
      await support.post(`/api/admin/restaurants/${demo.id}/suspend`),
      await support.post('/api/admin/restaurants', restaurantPayload()),
      await support.get('/api/admin/audit'),
      await support.get('/api/admin/admins'),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Only super admins can do this. Ask a super admin.');
    }
    const start = await support.post(`/api/admin/restaurants/${demo.id}/view-as`, { reason: 'Acceptance check of owner view' });
    expect(start.status, start.text).toBe(201);
    const v = await support.get(`/api/admin/restaurants/${demo.id}/view`);
    expect(v.status).toBe(200);
    expect(v.body.readOnly).toBe(true);
    expect(v.body.outlet.code).toBe('DEMO');
    const log = await admin.get(`/api/admin/audit?action=restaurant.viewed_as_owner&restaurant=${demo.id}`);
    expect(log.body.entries[0]).toEqual(expect.objectContaining({ adminEmail: 'support@tableos.test' }));
  } finally { await admin.dispose(); await support.dispose(); }
});

test('admin accounts: add support admin with a setup link; cannot change yourself', async () => {
  const admin = await adminApi();
  try {
    const email = `acc-${Date.now().toString(36)}@tableos.test`;
    const add = await admin.post('/api/admin/admins', { email, role: 'support' });
    expect(add.status, add.text).toBe(201);
    expect(add.body.setupLink).toMatch(/\/admin\/setup\/[A-Za-z0-9_-]+$/);
    const list = (await admin.get('/api/admin/admins')).body.admins;
    expect(list.find((x: any) => x.email === email)).toEqual(expect.objectContaining({ role: 'support', disabled: false }));
    const me = list.find((x: any) => x.email === 'admin@tableos.test');
    const self = await admin.patch(`/api/admin/admins/${me.id}`, { disabled: true });
    expect(self.status).toBe(409);
    const off = await admin.patch(`/api/admin/admins/${add.body.admin.id}`, { disabled: true });
    expect(off.body.message).toBe('Saved: turned off.');
  } finally { await admin.dispose(); }
});
