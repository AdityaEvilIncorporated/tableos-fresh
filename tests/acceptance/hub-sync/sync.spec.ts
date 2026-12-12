import { test, expect } from '@playwright/test';
import { startDemoHub, startHub, freshDir } from '../fixtures/hub.ts';
import { hubBill, cloudBills, invOf } from '../fixtures/hubflow.ts';
import { pay, owner, menuItem, adminApi, newApi, newTable, addItem, waiter, findByName, paise } from '../fixtures/api.ts';
import { findRestaurant } from '../fixtures/restaurant.ts';

test('offline bills sync later with the same invoice numbers and totals', async () => {
  const dataDir = freshDir();
  const first = await startDemoHub({ dataDir });
  await first.stop();
  const off = await startHub({ dataDir, serverUrl: 'http://localhost:1', mode: 'existing' });
  let on: any;
  try {
    const a = await hubBill(off), b = await hubBill(off);
    expect(await off.syncStatus()).toMatch(/^Offline\. [1-9]\d* changes will sync when the internet is back\.$/);
    await off.stop();
    on = await startHub({ dataDir, mode: 'existing' });
    await on.sync();
    expect(await on.syncStatus()).toBe('All changes synced');
    const cloud = await cloudBills();
    for (const x of [a, b]) {
      const c = cloud.find((y) => invOf(y) === x.invoice);
      expect(c, x.invoice).toBeTruthy();
      expect(c.total).toBe(x.bill.total);
    }
  } finally { await off.stop().catch(() => {}); await on?.stop(); }
});

test('pushing the same batch twice changes nothing', async () => {
  const h = await startDemoHub();
  try {
    const x = await hubBill(h);
    await pay(h.api, x.bill.id, 'cash', x.bill.total);
    await h.sync();
    const count = async () => {
      const bills = await cloudBills();
      return JSON.stringify(bills.map((b) => [invOf(b), b.total, b.status, (b.payments ?? []).length]));
    };
    const before = await count();
    await h.resendLastBatch();
    await h.resendLastBatch();
    expect(await count()).toBe(before);
  } finally { await h.stop(); }
});

test('price changes and suspension flow from the cloud to the hub', async () => {
  const h = await startDemoHub();
  const o = await owner(); const admin = await adminApi();
  try {
    const item = await menuItem(o, 'Paneer Tikka');
    expect((await o.patch(`/api/menu/items/${item.id}`, { pricePaise: 26000 })).status).toBeLessThan(300);
    try {
      await h.sync();
      expect(paise(findByName((await h.api.get('/api/menu')).body, 'Paneer Tikka'))).toBe(26000);
    } finally { await o.patch(`/api/menu/items/${item.id}`, { pricePaise: 25000 }); }

    await (await import('../fixtures/hub.ts')).hubPin(h, '1111');
    const billed = await hubBill(h);
    const row = await findRestaurant(admin, 'DEMO');
    await admin.post(`/api/admin/restaurants/${row.id}/suspend`);
    try {
      await h.sync();
      const r = await h.api.get('/api/tables');
      const free = (r.body.tables ?? r.body).find((t: any) => t.status === 'free');
      const blocked = await addItem(h.api, free.id, 'Paneer Tikka');
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.message).toBe('This restaurant is suspended. You can finish open bills, but new orders are blocked.');
      const p = await pay(h.api, billed.bill.id, 'cash', billed.bill.total);
      expect(p.text).toContain('Payment recorded');
    } finally { await admin.post(`/api/admin/restaurants/${row.id}/reactivate`); await h.sync(); }
  } finally { await h.stop(); await o.dispose(); await admin.dispose(); }
});

test('QR orders relay to the hub and the decision flows back', async () => {
  const h = await startDemoHub();
  const pub = await newApi();
  try {
    await h.sync();
    const it = await menuItem(h.api, 'Paneer Tikka');
    const placed = await pub.post('/api/public/tables/DEMO-T2/orders', { items: [{ menuItemId: it.id, qty: 1 }] });
    expect(placed.status, placed.text).toBeLessThan(300);
    const id = (placed.body.order ?? placed.body).id;
    const o = await owner();
    try {
      const cloud = await o.post(`/api/qr-orders/${id}/accept`);
      expect(cloud.status).toBe(409);
      expect(cloud.body.error.message).toBe('This outlet uses the TableOS Windows app. Orders and bills are view-only here.');
    } finally { await o.dispose(); }
    await h.sync();
    const q = await h.api.get('/api/qr-orders');
    expect(q.text).toContain(id);
    await (await import('../fixtures/hub.ts')).hubPin(h, '3333');
    const acc = await h.api.post(`/api/qr-orders/${id}/accept`);
    expect(acc.status, acc.text).toBeLessThan(300);
    await h.sync();
    const s = await pub.get(`/api/public/orders/${id}`);
    expect(s.text).toContain('Your order was accepted and sent to the kitchen.');
  } finally { await h.stop(); await pub.dispose(); }
  void newTable; void waiter;
});
