import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();
type Api = ReturnType<typeof createClient>;

// Uses Second Cafe so other test files' payments on Demo Dhaba never land in these shifts.
describe.skipIf(!hasDb)('shifts and reports', () => {
  let s: TestServer;
  let cafe: Api;
  let coffee: string;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    cafe = createClient(s.url);
    expect((await cafe.post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' })).status).toBe(200);
    expect((await cafe.post('/api/pos/terminals', { name: 'Shift till' })).status).toBe(201);
    expect((await cafe.post('/api/pos/switch-user', { pin: '8888' })).status).toBe(200);
    coffee = (await cafe.get('/api/menu')).body.categories[0].items[0].id;
  }, 30_000);
  afterAll(async () => {
    await cafe.post('/api/test/clock', { now: null });
    await cafe.post('/api/shifts/close', { countedCash: 0 });
    await s.close();
  });

  async function bill(qty = 1) {
    const t = (await cafe.post('/api/tables', { label: `S${tag()}` })).body.table;
    expect((await cafe.post(`/api/tables/${t.id}/items`, { menuItemId: coffee, qty })).status).toBe(201);
    const b = await cafe.post(`/api/tables/${t.id}/bill`, {});
    expect(b.status, b.text).toBe(201);
    return b.body.bill as { id: string; total: number };
  }

  it('one open shift; expected = opening + cash in − cash out; close records the difference', async () => {
    await cafe.post('/api/shifts/close', { countedCash: 0 });
    expect((await cafe.post('/api/shifts/close', { countedCash: 0 })).body.error.message).toBe('No shift is open. Open a shift first.');
    expect((await cafe.post('/api/shifts/open', { openingCash: -1 })).status).toBe(422);
    await cafe.post('/api/test/clock', { now: '2026-11-02T04:30:00Z' });
    const open = await cafe.post('/api/shifts/open', { openingCash: 100000 });
    expect(open.status, open.text).toBe(201);
    const again = await cafe.post('/api/shifts/open', { openingCash: 0 });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('A shift is already open (opened by Kabir at 10:00). Close it first.');

    const a = await bill(); // 150 + 5 % = 157.50 → 158
    expect(a.total).toBe(15800);
    await cafe.post(`/api/bills/${a.id}/payments`, { method: 'cash' });
    const b = await bill();
    await cafe.post(`/api/bills/${b.id}/payments`, { method: 'card', amount: 15800 });
    expect((await cafe.post(`/api/bills/${a.id}/refund`, { amount: 800, method: 'cash', reason: 'Cold' })).status).toBe(201);

    const cur = (await cafe.get('/api/shifts/current')).body.shift;
    expect(cur).toMatchObject({ opening: 100000, cashPayments: 15800, cashRefunds: 800, cardPayments: 15800, expected: 115000 });
    const close = await cafe.post('/api/shifts/close', { countedCash: 114900 });
    expect(close.status, close.text).toBe(200);
    expect(close.body).toMatchObject({ message: 'Shift closed', shift: { status: 'closed', expected: 115000, counted: 114900, difference: -100 } });
    expect((await cafe.get('/api/shifts/current')).body.shift).toBeNull();
  });

  it('reports group by business date, exclude voids and count refunds on their own date', async () => {
    const D1 = '2026-11-10';
    const D2 = '2026-11-11';
    await cafe.post('/api/test/clock', { now: `${D1}T19:00:00Z` }); // 00:30 IST on the 11th
    const late = await bill(2);
    await cafe.post('/api/test/clock', { now: `${D1}T06:30:00Z` });
    const a = await bill();
    await cafe.post(`/api/bills/${a.id}/payments`, { method: 'upi', reference: 'U1' });
    const v = await bill(3);
    expect((await cafe.post(`/api/bills/${v.id}/void`, { reason: 'Wrong table' })).status).toBe(200);
    await cafe.post('/api/test/clock', { now: `${D2}T08:00:00Z` });
    await cafe.post(`/api/bills/${a.id}/refund`, { amount: 15800, method: 'upi', reason: 'Complaint' });

    const r = await cafe.get(`/api/reports/daily?from=${D1}&to=${D2}`);
    expect(r.status, r.text).toBe(200);
    const [d1, d2] = r.body.days;
    expect(d1).toMatchObject({ date: D1, bills: 1, subtotal: 15000, cgst: 375, sgst: 375, roundOff: 50, total: 15800, refunds: 0, net: 15800 });
    expect(d2).toMatchObject({ date: D2, bills: 1, total: late.total, refunds: 15800, net: late.total - 15800 });
    expect(r.body.paymentMix).toEqual({ cash: 0, card: 0, upi: 0 });
    expect(r.body.topItems).toEqual([{ name: 'Cold Coffee', quantity: 3, amount: 45000 }]);
    expect(r.body.taxTotals).toEqual([{ rate: 5, taxable: 45000, cgst: 1125, sgst: 1125 }]);
    expect(r.body.totals.net).toBe(late.total);
  });

  it('validates the range', async () => {
    expect((await cafe.get('/api/reports/daily?from=2026-11-12&to=2026-11-10')).status).toBe(422);
    expect((await cafe.get('/api/reports/daily?from=2026-02-30')).status).toBe(422);
    expect((await cafe.get('/api/reports/daily?from=2020-01-01&to=2026-01-01')).status).toBe(422);
    const one = await cafe.get('/api/reports/daily?from=2026-11-10');
    expect(one.body.days).toHaveLength(1);
  });
});
