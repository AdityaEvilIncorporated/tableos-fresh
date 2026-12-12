import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();
type Api = ReturnType<typeof createClient>;

describe.skipIf(!hasDb)('billing and payments', () => {
  let s: TestServer;
  let owner: Api;
  let menu: { categories: { items: { id: string; name: string; variants: { id: string; name: string }[] }[] }[] };
  const item = (name: string) => menu.categories.flatMap((c) => c.items).find((i) => i.name === name)!;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    owner = await till('9999');
    menu = (await owner.get('/api/menu')).body;
  }, 30_000);
  afterAll(() => s.close());

  async function till(pin: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Test till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    return api;
  }
  async function tableWith(api: Api, items: [string, number][]) {
    const t = (await owner.post('/api/tables', { label: `B${tag()}` })).body.table;
    for (const [name, qty] of items) {
      const it = item(name);
      expect((await api.post(`/api/tables/${t.id}/items`, { menuItemId: it.id, qty, variantId: it.variants[0]?.id })).status).toBe(201);
    }
    return t as { id: string; label: string };
  }

  it('preview matches the issued bill, sends unsent items first, and prints GST per rate', async () => {
    const t = await tableWith(owner, [['Paneer Tikka', 1], ['Fresh Lime Soda', 2]]);
    const p = await owner.post(`/api/tables/${t.id}/bill/preview`, { discount: { type: 'amount', value: 1000 } });
    expect(p.status, p.text).toBe(200);
    const b = await owner.post(`/api/tables/${t.id}/bill`, { discount: { type: 'amount', value: 1000 } });
    expect(b.status, b.text).toBe(201);
    expect(b.body.ticket.lines.map((l: { name: string }) => l.name)).toEqual(['Paneer Tikka', 'Fresh Lime Soda']);
    const bill = b.body.bill;
    expect([bill.subtotal, bill.discount, bill.total]).toEqual([p.body.subtotal, p.body.discount, p.body.total]);
    expect(bill.taxes.map((x: { rate: number }) => x.rate)).toEqual([5, 18]);
    expect(bill.subtotal).toBe(25000 + 18000);
    const again = await owner.post(`/api/tables/${t.id}/bill`, {});
    expect(again.status).toBe(409);
    const tooMuch = await owner.post(`/api/tables/${(await tableWith(owner, [['Paneer Tikka', 1]])).id}/bill`, { discount: { type: 'amount', value: 25001 } });
    expect(tooMuch.status).toBe(422);
    expect((await owner.post(`/api/tables/${t.id}/bill`, { discount: { type: 'percent', value: 101 } })).status).toBe(409);
  });

  it('cash change, payment validation and closing the order', async () => {
    const t = await tableWith(owner, [['Paneer Tikka', 1]]);
    const bill = (await owner.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect((await owner.post(`/api/bills/${bill.id}/payments`, { method: 'cheque' })).status).toBe(422);
    expect((await owner.post(`/api/bills/${bill.id}/payments`, { method: 'cash', amount: 0 })).status).toBe(422);
    const r = await owner.post(`/api/bills/${bill.id}/payments`, { method: 'cash', received: 30000 });
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ message: 'Payment recorded', change: 3700, bill: { status: 'paid', paid: 26300, balance: 0 } });
    expect((await owner.get(`/api/tables/${t.id}/order`)).body.status).toBe('free');
    expect((await owner.post(`/api/bills/${bill.id}/payments`, { method: 'cash' })).status).toBe(409);
    expect((await owner.post(`/api/bills/${bill.id}/void`, { reason: 'x' })).body.error.message).toBe('This bill is paid. Record a refund instead.');
    const full = await owner.post(`/api/bills/${bill.id}/refund`, { amount: 26300, method: 'cash', reason: 'Spilled' });
    expect(full.body.bill.status).toBe('refunded');
  });

  it('cashier void needs a manager PIN; waiter cannot bill; approvals list who did what', async () => {
    const cashier = await till('1111');
    const waiter = await till('3333');
    const t = await tableWith(waiter, [['Veg Biryani', 1]]);
    const denied = await waiter.post(`/api/tables/${t.id}/bill`, {});
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe('Waiters cannot issue bills. Ask a manager or owner.');
    const bill = (await cashier.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    const noPin = await cashier.post(`/api/bills/${bill.id}/void`, { reason: 'Wrong table' });
    expect(noPin.status).toBe(403);
    expect(noPin.body.error.message).toBe('A manager or owner must approve this void. Enter their PIN.');
    const v = await cashier.post(`/api/bills/${bill.id}/void`, { reason: 'Wrong table', approverPin: '9999' });
    expect(v.status, v.text).toBe(200);
    expect((await owner.get(`/api/tables/${t.id}/order`)).body.status).toBe('occupied');

    // A waiter's cancelled sent item is logged with no approver.
    const t2 = await tableWith(waiter, [['Paneer Tikka', 1]]);
    const sent = await waiter.post(`/api/tables/${t2.id}/send`);
    await waiter.post(`/api/order-items/${sent.body.order.items[0].id}/cancel`, { reason: 'Guest left' });
    const log = (await owner.get('/api/approvals')).body.approvals;
    expect(log.find((a: { reason: string }) => a.reason === 'Guest left')).toMatchObject({ action: 'cancel_item', ref: 'Paneer Tikka', requestedBy: 'Ravi', approvedBy: null });
    expect(log.find((a: { action: string; ref: string }) => a.action === 'void' && a.ref === bill.invoice)).toMatchObject({ requestedBy: 'Arjun', approvedBy: 'Priya', amountPaise: bill.total });
  });
});
