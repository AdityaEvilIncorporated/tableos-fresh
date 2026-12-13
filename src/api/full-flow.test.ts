import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';

/**
 * The whole day of a new restaurant through the API, in the order it happens:
 * control center → owner setup → menu and tables → shift open → QR order → kitchen ticket →
 * GST bill → cash payment → receipt → shift close → reports and the owner's day summary.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;
type Job = { id: string; type: string; refId: string; status: string; error: string | null; preview: { lines: string[] } };

describe.skipIf(!hasDb)('full flow: QR order to owner report on a new restaurant', () => {
  let s: TestServer;
  let owner: Api, cashier: Api, waiter: Api;
  let email: string, code: string;
  let thali: string, soda: string;
  let table: { id: string; code: string; label: string };
  let qrOrderId: string;
  let ticket: { id: string; number: number };
  let bill: { id: string; invoice: string; total: number };
  const D = '2026-09-16'; // a Wednesday; nothing else bills this restaurant
  const at = (hhmm: string) => `${D}T${hhmm}:00Z`; // UTC; IST is +05:30
  const clock = (iso: string | null) => owner.post('/api/test/clock', { now: iso });
  const jobs = async (api: Api) => (await api.get('/api/print-jobs')).body.jobs as Job[];

  async function till(pin: string) {
    const c = createClient(s.url);
    expect((await c.post('/api/auth/sign-in/email', { email, password: 'flow-owner-pass-1' })).status).toBe(200);
    expect((await c.post('/api/pos/terminals', { name: `Till ${pin}` })).status).toBe(201);
    const sw = await c.post('/api/pos/switch-user', { pin });
    expect(sw.status, sw.text).toBe(200);
    return c;
  }

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
  }, 60_000);

  afterAll(async () => {
    if (owner) await clock(null);
    await s?.close();
  });

  it('the admin creates the restaurant and the owner sets it up', async () => {
    const admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    code = rnd(4);
    email = `flow-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Flow ${code} Bhojanalaya`, address: '1 Station Road, Jaipur 302001',
      gstin: `08${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`, fssai: rnd(14, '0123456789'),
      ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    const token = String(created.body.inviteLink).split('/invite/')[1];
    const acc = await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'flow-owner-pass-1', confirmPassword: 'flow-owner-pass-1', pin: '7001' });
    expect(acc.status, acc.text).toBe(201);

    owner = await till('7001');
    for (const [name, role, pin] of [['Kiran', 'cashier', '7002'], ['Sonu', 'waiter', '7003']]) {
      const r = await owner.post('/api/staff', { name, role, pin });
      expect(r.status, r.text).toBe(201);
    }
    const mains = (await owner.post('/api/categories', { name: 'Mains' })).body.category.id;
    const drinks = (await owner.post('/api/categories', { name: 'Drinks' })).body.category.id;
    const t1 = await owner.post('/api/menu/items', { categoryId: mains, name: 'Thali', pricePaise: 20000, gstRate: 5 });
    expect(t1.status, t1.text).toBe(201);
    thali = t1.body.item.id;
    const s1 = await owner.post('/api/menu/items', { categoryId: drinks, name: 'Lime Soda', pricePaise: 9000, gstRate: 18 });
    expect(s1.status, s1.text).toBe(201);
    soda = s1.body.item.id;
    const t = await owner.post('/api/tables', { label: 'F1', seats: 4 });
    expect(t.status, t.text).toBe(201);
    table = t.body.table;
    expect(table.code).toBe(`${code}-F1`);
    cashier = await till('7002');
    waiter = await till('7003');
  });

  it('the cashier opens the shift', async () => {
    await clock(at('04:30')); // 10:00 IST
    const open = await cashier.post('/api/shifts/open', { openingCash: 200000 });
    expect(open.status, open.text).toBe(201);
  });

  it('a guest orders from the table QR code', async () => {
    expect((await cashier.post('/api/pos/heartbeat', {})).status).toBe(200);
    const guest = createClient(s.url);
    const menu = await guest.get(`/api/public/tables/${table.code}/menu`);
    expect(menu.status, menu.text).toBe(200);
    expect(menu.body).toMatchObject({ available: true, table: { code: table.code, label: 'F1' } });
    const r = await guest.post(`/api/public/tables/${table.code}/orders`, {
      items: [{ menuItemId: thali, qty: 2, note: 'one without onion' }, { menuItemId: soda, qty: 1 }],
    });
    expect(r.status, r.text).toBe(201);
    qrOrderId = r.body.order.id;
    expect((await guest.get(`/api/public/orders/${qrOrderId}`)).body.message).toBe('Order sent. Waiting for staff to accept.');
  });

  it('the waiter accepts it and a kitchen ticket prints', async () => {
    const waiting = await waiter.get('/api/qr-orders');
    expect(waiting.body.waiting).toBe(1);
    const acc = await waiter.post(`/api/qr-orders/${qrOrderId}/accept`, {});
    expect(acc.status, acc.text).toBe(200);
    ticket = acc.body.ticket;
    expect(ticket.number).toBe(1); // first KOT of the business date
    expect((await createClient(s.url).get(`/api/public/orders/${qrOrderId}`)).body.message).toBe('Your order was accepted and sent to the kitchen.');

    const kot = (await jobs(waiter)).find((j) => j.refId === ticket.id)!;
    expect(kot).toMatchObject({ type: 'kot', status: 'printed', error: null });
    const text = kot.preview.lines.join('\n');
    expect(text).toContain(`KOT #1   Table F1`);
    expect(text).toContain('2 x Thali');
    expect(text).toContain('Note: one without onion');
    expect(text).toContain('1 x Lime Soda');
    const tables = (await waiter.get('/api/tables')).body.tables as { id: string; status: string }[];
    expect(tables.find((x) => x.id === table.id)!.status).toMatch(/occupied/i);
  });

  it('the cashier issues a GST bill with CGST and SGST per rate', async () => {
    await clock(at('05:15'));
    const r = await cashier.post(`/api/tables/${table.id}/bill`, {});
    expect(r.status, r.text).toBe(201);
    bill = r.body.bill;
    expect(bill.invoice).toMatch(new RegExp(`^${code}/\\d{4}/000001$`));
    const full = (await cashier.get(`/api/bills/${bill.id}`)).body.bill;
    // 2 x 200.00 at 5 % and 1 x 90.00 at 18 %: 490.00 + 10.00 + 10.00 + 8.10 + 8.10 = 526.20, rounded to 526.00.
    expect(full).toMatchObject({ status: 'unpaid', subtotal: 49000, taxable: 49000, cgst: 1810, sgst: 1810, roundOff: -20, total: 52600, balance: 52600 });
    expect(full.taxes).toEqual([
      { rate: 5, taxable: 40000, cgst: 1000, sgst: 1000 },
      { rate: 18, taxable: 9000, cgst: 810, sgst: 810 },
    ]);
    expect(full.restaurant.gstin).toMatch(/^08/);
    const tables = (await cashier.get('/api/tables')).body.tables as { id: string; status: string }[];
    expect(tables.find((x) => x.id === table.id)!.status).toMatch(/billed/i);

    const printed = (await jobs(cashier)).find((j) => j.type === 'bill' && j.refId === bill.id)!;
    expect(printed.status).toBe('printed');
    const lines = printed.preview.lines.join('\n');
    expect(lines).toContain('TAX INVOICE');
    expect(lines).toContain(bill.invoice);
    expect(lines).toContain(full.restaurant.gstin);
    expect(lines).toMatch(/CGST 2\.5%/);
    expect(lines).toMatch(/SGST 9%/);
    expect(printed.preview.lines.find((l) => l.includes('TOTAL'))).toContain('Rs. 526.00');
  });

  it('the guest pays cash, gets change and a receipt; the table is free', async () => {
    const pay = await cashier.post(`/api/bills/${bill.id}/payments`, { method: 'cash', received: 60000 });
    expect(pay.status, pay.text).toBe(201);
    const after = (await cashier.get(`/api/bills/${bill.id}`)).body.bill;
    expect(after).toMatchObject({ status: 'paid', paid: 52600, balance: 0 });
    expect(after.payments).toMatchObject([{ method: 'cash', amount: 52600, by: 'Kiran' }]);
    expect(JSON.stringify(pay.body)).toMatch(/7400/); // ₹600 received, ₹74 change

    const receipt = await cashier.post(`/api/bills/${bill.id}/reprint`, {});
    expect(receipt.status, receipt.text).toBe(201);
    const text = (receipt.body.job as Job).preview.lines.join('\n');
    expect(text).toContain('TAX INVOICE');
    expect(text).toMatch(/Paid by Cash\s+Rs\. 526\.00|Paid by Cash.*526\.00/);
    const raw = await fetch(`${s.url}/api/print-jobs/${receipt.body.job.id}/escpos`, { headers: { cookie: [...cashier.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    expect([...new Uint8Array(await raw.arrayBuffer()).subarray(0, 2)]).toEqual([0x1b, 0x40]);

    const tables = (await cashier.get('/api/tables')).body.tables as { id: string; status: string }[];
    expect(tables.find((x) => x.id === table.id)!.status).toMatch(/free/i);
  });

  it('the cashier closes the shift with the drawer matching', async () => {
    await clock(at('16:00')); // 21:30 IST
    const cur = (await cashier.get('/api/shifts/current')).body.shift;
    expect(cur).toMatchObject({ opening: 200000, cashPayments: 52600, cashRefunds: 0, expected: 252600 });
    const close = await cashier.post('/api/shifts/close', { countedCash: 252600 });
    expect(close.status, close.text).toBe(200);
    expect(close.body).toMatchObject({ message: 'Shift closed', shift: { status: 'closed', expected: 252600, counted: 252600, difference: 0 } });
    expect((await cashier.get('/api/shifts/current')).body.shift).toBeNull();
  });

  it('the owner reads the day in reports and the day summary', async () => {
    const r = await owner.get(`/api/reports/daily?from=${D}&to=${D}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.days).toEqual([expect.objectContaining({ date: D, bills: 1, subtotal: 49000, total: 52600, refunds: 0, net: 52600 })]);
    expect(r.body.paymentMix).toEqual({ cash: 52600, card: 0, upi: 0 });
    expect(r.body.topItems).toEqual([
      { name: 'Thali', quantity: 2, amount: 40000 },
      { name: 'Lime Soda', quantity: 1, amount: 9000 },
    ]);
    expect(r.body.taxTotals).toEqual([
      { rate: 5, taxable: 40000, cgst: 1000, sgst: 1000 },
      { rate: 18, taxable: 9000, cgst: 810, sgst: 810 },
    ]);

    const sum = await owner.get(`/api/reports/summary?date=${D}`);
    expect(sum.status, sum.text).toBe(200);
    expect(sum.body).toMatchObject({
      date: D, weekday: 'Wednesday',
      sales: { bills: 1, net: 52600, averageBill: 52600 },
      paymentMix: { cash: 52600, card: 0, upi: 0 },
      unpaid: { count: 0, amount: 0 },
      qrOrders: { accepted: 1, rejected: 0, pending: 0 },
      cashDifference: 0,
    });
    expect(sum.body.shifts).toMatchObject([{ openedBy: 'Kiran', closedBy: 'Kiran', open: false, difference: 0 }]);
    expect(sum.body.highlights[0]).toMatch(/^Net sales ₹526\.00 from 1 bill/);
    expect(sum.body.highlights).toContain('Top seller: Thali (2 sold).');

    const log = (await owner.get(`/api/activity?from=${D}&to=${D}`)).body.entries as { action: string }[];
    const actions = new Set(log.map((e) => e.action));
    for (const a of ['shift.opened', 'qr.accepted', 'bill.issued', 'payment.recorded', 'shift.closed']) expect(actions, a).toContain(a);
  });

  it('cashiers and waiters cannot read the owner report', async () => {
    expect((await cashier.get(`/api/reports/summary?date=${D}`)).status).toBe(403);
    expect((await waiter.get(`/api/reports/daily?from=${D}&to=${D}`)).status).toBe(403);
  });
});
