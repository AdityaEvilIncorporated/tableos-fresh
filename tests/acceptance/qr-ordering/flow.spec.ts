import { test, expect } from '@playwright/test';
import { owner, waiter, cashier, newApi, newTable, menuItem, findByName, tableStatus, setClock, adminApi, Api } from '../fixtures/api.ts';
import { findRestaurant } from '../fixtures/restaurant.ts';

const UNAVAILABLE = 'Ordering is unavailable right now. Please ask the staff.';

async function heartbeat(api: Api) {
  const r = await api.post('/api/pos/heartbeat');
  expect(r.status, 'POS heartbeat').toBeLessThan(300);
}

async function placeQr(pub: Api, code: string, itemName: string, staff: Api, qty = 1) {
  const it = await menuItem(staff, itemName);
  return pub.post(`/api/public/tables/${code}/orders`, { items: [{ menuItemId: it.id, qty, note: 'no onion' }] });
}
const idOf = (r: any) => (r.body.order ?? r.body).id as string;
const statusText = async (pub: Api, id: string) => (await pub.get(`/api/public/orders/${id}`)).text;

test('public menu shows restaurant, table and stock; unknown code is 404', async () => {
  const c = await cashier(); const pub = await newApi();
  try {
    await heartbeat(c);
    const r = await pub.get('/api/public/tables/DEMO-T1/menu');
    expect(r.status, r.text).toBe(200);
    expect(r.text).toContain('Demo Dhaba');
    expect(findByName(r.body, 'Gulab Jamun').outOfStock).toBe(true);
    expect(findByName(r.body, 'Paneer Tikka').outOfStock).toBeFalsy();
    const bad = await pub.get('/api/public/tables/NOPE-1/menu');
    expect(bad.status).toBe(404);
    expect(bad.body.error.message).toBe('This table code is not valid. Please ask the staff.');
  } finally { await c.dispose(); await pub.dispose(); }
});

test('place, accept and reject QR orders; sixth waiting order is refused', async () => {
  const o = await owner(); const w = await waiter(); const pub = await newApi();
  try {
    await heartbeat(w);
    const t = await newTable(o);
    const first = await placeQr(pub, t.code, 'Paneer Tikka', w);
    expect(first.status, first.text).toBeLessThan(300);
    expect(first.text).toContain('Order sent. Waiting for staff to accept.');
    const q = await w.get('/api/qr-orders');
    expect(q.text).toContain(idOf(first));
    expect(await tableStatus(w, t.id)).toBe('free'); // nothing reached the kitchen yet

    const ids = [idOf(first)];
    for (let i = 0; i < 4; i++) ids.push(idOf(await placeQr(pub, t.code, 'Butter Naan', w)));
    const sixth = await placeQr(pub, t.code, 'Butter Naan', w);
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.message).toBe('This table already has 5 orders waiting. Please ask the staff.');

    const acc = await w.post(`/api/qr-orders/${ids[0]}/accept`);
    expect(acc.status, acc.text).toBeLessThan(300);
    expect(await tableStatus(w, t.id)).toBe('occupied');
    expect(await statusText(pub, ids[0])).toContain('Your order was accepted and sent to the kitchen.');
    const rej = await w.post(`/api/qr-orders/${ids[1]}/reject`, { reason: 'Kitchen closed' });
    expect(rej.status, rej.text).toBeLessThan(300);
    expect(await statusText(pub, ids[1])).toContain('The staff could not accept your order. Please ask the staff.');
  } finally { await o.dispose(); await w.dispose(); await pub.dispose(); }
});

test('no heartbeat for over 120 s makes ordering unavailable', async () => {
  const o = await owner(); const w = await waiter(); const pub = await newApi();
  try {
    const t = await newTable(o);
    await heartbeat(w);
    try {
      await setClock(o, new Date(Date.now() + 3 * 60_000).toISOString());
      const m = await pub.get(`/api/public/tables/${t.code}/menu`);
      expect(m.text).toContain(UNAVAILABLE);
      const it = await menuItem(w, 'Paneer Tikka');
      const p = await pub.post(`/api/public/tables/${t.code}/orders`, { items: [{ menuItemId: it.id, qty: 1 }] });
      expect(p.status).toBe(409);
      expect(p.body.error.message).toBe(UNAVAILABLE);
    } finally { await setClock(o, null); }
  } finally { await o.dispose(); await w.dispose(); await pub.dispose(); }
});

test('suspended restaurant: new orders blocked, open orders continue, QR unavailable', async () => {
  const o = await owner(); const w = await waiter(); const pub = await newApi(); const admin = await adminApi();
  try {
    const open = await newTable(o), free = await newTable(o);
    const { addItem } = await import('../fixtures/api.ts');
    expect((await addItem(w, open.id, 'Paneer Tikka')).status).toBeLessThan(300);
    await heartbeat(w);
    const row = await findRestaurant(admin, 'DEMO');
    expect((await admin.post(`/api/admin/restaurants/${row.id}/suspend`)).status).toBeLessThan(300);
    try {
      const blocked = await addItem(w, free.id, 'Paneer Tikka');
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.message).toBe('This restaurant is suspended. You can finish open bills, but new orders are blocked.');
      expect((await addItem(w, open.id, 'Veg Biryani')).status).toBeLessThan(300);
      const m = await pub.get(`/api/public/tables/${open.code}/menu`);
      expect(m.text).toContain(UNAVAILABLE);
    } finally {
      await admin.post(`/api/admin/restaurants/${row.id}/reactivate`);
    }
  } finally { await o.dispose(); await w.dispose(); await pub.dispose(); await admin.dispose(); }
});

test('owner downloads a table QR as SVG', async () => {
  const o = await owner();
  try {
    const t = await newTable(o);
    const r = await o.ctx.get(`/api/tables/${t.id}/qr.svg`);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('image/svg+xml');
    expect(await r.text()).toContain('<svg');
    const w = await waiter();
    try { expect((await w.ctx.get(`/api/tables/${t.id}/qr.svg`)).status()).toBe(403); } finally { await w.dispose(); }
  } finally { await o.dispose(); }
});

test('public menu with 200 items stays under 60 KB gzipped', async () => {
  const { gzipSync } = await import('node:zlib');
  const { posApi } = await import('../fixtures/api.ts');
  const cafe = await posApi('8888', 'CAFE'); const pub = await newApi();
  try {
    const rows = ['category,item,variant,price,gst_rate,addons'];
    for (let i = 0; i < 200; i++) rows.push(`Bulk,Bulk Item ${i} special dish,,${100 + i},5,`);
    expect((await cafe.csv('/api/menu/import', rows.join('\n'))).status).toBeLessThan(300);
    await heartbeat(cafe);
    const r = await pub.get('/api/public/tables/CAFE-C1/menu');
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    expect(gzipSync(r.text).length).toBeLessThan(60 * 1024);
  } finally { await cafe.dispose(); await pub.dispose(); }
});
