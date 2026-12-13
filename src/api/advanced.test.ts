import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS, PERMISSION_LABEL, ROLE_PERMISSIONS } from '../core/permissions.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { flushOutbox } from '../server/mailer.ts';
import { highlights } from '../services/summary.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;

describe('role permissions', () => {
  it('match the spec table and every permission has a plain label', () => {
    expect(ROLE_PERMISSIONS.waiter).toEqual(['orders.take', 'stock.mark', 'qr.decide']);
    expect(ROLE_PERMISSIONS.cashier).toEqual([...ROLE_PERMISSIONS.waiter, 'bill.issue', 'payment.record', 'shift.manage']);
    expect(ROLE_PERMISSIONS.manager).toEqual([...ROLE_PERMISSIONS.cashier, 'discount.apply', 'bill.void', 'bill.refund', 'approval.give', 'reports.view', 'kds.use']);
    expect(ROLE_PERMISSIONS.kitchen).toEqual(['kds.use']);
    expect(ROLE_PERMISSIONS.owner).toEqual([...ROLE_PERMISSIONS.manager, 'menu.manage', 'tables.manage', 'staff.manage', 'printer.manage']);
    for (const p of PERMISSIONS) expect(PERMISSION_LABEL[p], p).toMatch(/^[A-Z]/);
  });
});

describe('day summary sentences', () => {
  const base = {
    date: '2026-12-12', weekday: 'Saturday',
    sales: { bills: 4, gross: 100000, net: 100000, discounts: 0, refunds: 0, tax: 4762, averageBill: 25000 },
    lastWeek: { date: '2026-12-05', net: 80000, changePercent: 25 },
    paymentMix: { cash: 100000, card: 0, upi: 0 },
    topItems: [{ name: 'Paneer Tikka', quantity: 6, amount: 150000 }],
    voids: { count: 0, amount: 0 }, unpaid: { count: 0, amount: 0 }, cancelledItems: 0,
    shifts: [], cashDifference: 0, qrOrders: { accepted: 0, rejected: 0, pending: 0 }, refusedActions: 0, outOfStock: [],
  };
  it('compares with the same weekday last week', () => {
    expect(highlights(base)).toEqual([
      'Net sales ₹1,000.00 from 4 bills, up 25% on last Saturday. Average bill ₹250.00.',
      'Top seller: Paneer Tikka (6 sold).',
    ]);
  });
  it('calls out leaks and loose ends', () => {
    const h = highlights({
      ...base,
      lastWeek: { ...base.lastWeek, changePercent: -12.5 },
      sales: { ...base.sales, discounts: 5000, refunds: 2000 },
      voids: { count: 1, amount: 26300 }, unpaid: { count: 2, amount: 50000 }, cancelledItems: 3,
      shifts: [{ openedBy: 'Arjun', closedBy: 'Arjun', open: false, counted: 1000, expected: 1500, difference: -500 }],
      qrOrders: { accepted: 1, rejected: 1, pending: 0 }, refusedActions: 2,
      outOfStock: [{ id: 'x', name: 'Gulab Jamun', category: 'Desserts', since: null, markedBy: null }],
    });
    expect(h).toContain('Net sales ₹1,000.00 from 4 bills, down 12.5% on last Saturday. Average bill ₹250.00.');
    expect(h).toContain('Discounts given: ₹50.00.');
    expect(h).toContain('1 bill voided (₹263.00).');
    expect(h).toContain('3 items cancelled after being sent to the kitchen.');
    expect(h).toContain('2 bills are still unpaid (₹500.00 due).');
    expect(h).toContain('Cash short by ₹5.00 at the shift closed by Arjun.');
    expect(h).toContain('1 QR order was rejected.');
    expect(h).toContain('Out of stock now: Gulab Jamun.');
  });
  it('says so when nothing was billed', () => {
    expect(highlights({ ...base, sales: { ...base.sales, bills: 0, net: 0 }, topItems: [] })).toEqual(['No bills were issued.']);
  });
});

describe.skipIf(!hasDb)('advanced features on a fresh restaurant', () => {
  let s: TestServer;
  let owner: Api, manager: Api, cashier: Api, waiter: Api;
  let itemId: string, dessertId: string;
  let email: string;
  const D = '2026-09-15'; // a Tuesday; nothing else bills this restaurant
  const at = (d: string, hhmm = '06:30') => `${d}T${hhmm}:00Z`;

  async function staffClient(pin: string) {
    const c = createClient(s.url);
    // Each till is registered by the owner, then a staff PIN is entered on it.
    expect((await c.post('/api/auth/sign-in/email', { email, password: 'adv-owner-pass-1' })).status).toBe(200);
    expect((await c.post('/api/pos/terminals', { name: `Till ${pin}` })).status).toBe(201);
    const sw = await c.post('/api/pos/switch-user', { pin });
    expect(sw.status, sw.text).toBe(200);
    return c;
  }

  async function table(label = `A${rnd(4)}`) {
    const t = await owner.post('/api/tables', { label });
    expect(t.status, t.text).toBe(201);
    return t.body.table.id as string;
  }
  async function billed(api: Api, qty = 1, extra: Record<string, unknown> = {}) {
    const t = await table();
    expect((await api.post(`/api/tables/${t}/items`, { menuItemId: itemId, qty })).status).toBe(201);
    const b = await api.post(`/api/tables/${t}/bill`, extra);
    expect(b.status, b.text).toBe(201);
    return b.body.bill as { id: string; invoice: string; total: number };
  }
  const clock = (iso: string | null) => owner.post('/api/test/clock', { now: iso });

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    const admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const code = rnd(4);
    email = `adv-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Advanced ${code} Kitchen`, address: '9 Test Lane, Pune 411001',
      gstin: `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`, fssai: rnd(14, '0123456789'),
      ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    const token = String(created.body.inviteLink).split('/invite/')[1];
    const acc = await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'adv-owner-pass-1', confirmPassword: 'adv-owner-pass-1', pin: '4321' });
    expect(acc.status, acc.text).toBe(201);

    owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'adv-owner-pass-1' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Owner till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '4321' })).status).toBe(200);
    for (const [name, role, pin] of [['Meena', 'manager', '5001'], ['Amit', 'cashier', '5002'], ['Ramu', 'waiter', '5003']]) {
      const r = await owner.post('/api/staff', { name, role, pin });
      expect(r.status, r.text).toBe(201);
    }
    const cat = await owner.post('/api/categories', { name: 'Mains' });
    expect(cat.status, cat.text).toBe(201);
    const it1 = await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Thali', pricePaise: 20000, gstRate: 5 });
    expect(it1.status, it1.text).toBe(201);
    itemId = it1.body.item.id;
    const it2 = await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Kheer', pricePaise: 8000, gstRate: 5 });
    dessertId = it2.body.item.id;
    manager = await staffClient('5001');
    cashier = await staffClient('5002');
    waiter = await staffClient('5003');
  }, 60_000);

  afterAll(async () => {
    await clock(null);
    await s.close();
  });

  it('activity log records money, stock, staff and menu changes with who did them; never PINs', async () => {
    await clock(at(D));
    const b = await billed(cashier, 2, { discount: { type: 'percent', value: 10 }, approverPin: '5001' });
    expect((await cashier.post(`/api/bills/${b.id}/void`, { reason: 'Wrong table', approverPin: '5001' })).status).toBe(200);
    const paid = await billed(cashier);
    expect((await cashier.post(`/api/bills/${paid.id}/payments`, { method: 'upi', reference: 'U77' })).status).toBe(201);
    expect((await manager.post(`/api/bills/${paid.id}/refund`, { amount: 1000, method: 'upi', reason: 'Cold food' })).status).toBe(201);
    expect((await waiter.patch(`/api/menu/items/${dessertId}/stock`, { outOfStock: true })).status).toBe(200);

    const r = await owner.get(`/api/activity?from=${D}&to=${D}`);
    expect(r.status, r.text).toBe(200);
    const entries = r.body.entries as { action: string; summary: string; staff: { name: string } | null; details: Record<string, unknown> }[];
    const find = (a: string) => entries.find((e) => e.action === a)!;
    const issued = entries.find((e) => e.action === 'bill.issued' && e.summary.startsWith(`Bill ${b.invoice} `))!;
    expect(issued.summary).toBe(`Bill ${b.invoice} issued for ${'₹378.00'} with a discount of ₹40.00.`);
    expect(issued).toMatchObject({ staff: { name: 'Amit' }, details: { discount: { type: 'percent', value: 10 } } });
    expect(find('bill.voided')).toMatchObject({ summary: `Bill ${b.invoice} voided. Reason: Wrong table.`, details: { reason: 'Wrong table' } });
    expect(find('payment.recorded').summary).toBe(`Payment for bill ${paid.invoice} recorded (UPI).`);
    expect(find('bill.refunded')).toMatchObject({ summary: `Refund of ₹10.00 recorded on bill ${paid.invoice}. Reason: Cold food.`, staff: { name: 'Meena' } });
    expect(find('stock.out')).toMatchObject({ summary: 'Kheer marked out of stock.', staff: { name: 'Ramu' } });
    // Random ids can contain the digits 5001, so they are left out of the PIN check.
    const withoutIds = entries.map(({ id: _id, entityId: _entityId, ...rest }: Record<string, unknown>) => rest);
    expect(JSON.stringify(withoutIds)).not.toMatch(/5001|approverPin/);
    // Newest first.
    expect(entries[0].action).toBe('stock.out');

    const onlyBills = (await owner.get(`/api/activity?from=${D}&to=${D}&action=bill.`)).body.entries as { action: string }[];
    expect(new Set(onlyBills.map((e) => e.action))).toEqual(new Set(['bill.issued', 'bill.voided', 'bill.refunded']));
    expect((await owner.get('/api/activity?action=DROP%20TABLE')).status).toBe(422);

    // Staff changes made today (real clock) are listed, with the PIN change named but never stored.
    await clock(null);
    const list = (await owner.get('/api/staff')).body.staff as { id: string; name: string }[];
    const ramu = list.find((x) => x.name === 'Ramu')!;
    expect((await owner.patch(`/api/staff/${ramu.id}`, { pin: '5013' })).status).toBe(200);
    const today = (await owner.get('/api/activity?action=staff.')).body.entries as { summary: string; details: object }[];
    expect(today.map((e) => e.summary)).toContain('Ramu: PIN.');
    expect(JSON.stringify(today)).not.toContain('5013');
    expect((await owner.patch(`/api/staff/${ramu.id}`, { pin: '5003' })).status).toBe(200);
  });

  it('refused actions are logged, and only owners and managers can read the log', async () => {
    await clock(null);
    const refused = await waiter.get('/api/reports/daily');
    expect(refused.status).toBe(403);
    expect((await waiter.get('/api/activity')).status).toBe(403);
    expect((await cashier.get('/api/activity')).status).toBe(403);
    const r = await manager.get('/api/activity?action=access.');
    expect(r.status).toBe(200);
    expect(r.body.entries.map((e: { summary: string }) => e.summary)).toContain('Refused: Cashiers cannot open reports. Ask a manager or owner.');
    expect(r.body.entries.map((e: { summary: string }) => e.summary)).toContain('Refused: Waiters cannot open reports. Ask a manager or owner.');
  });

  it('the activity log cannot be changed or removed by the app role', async () => {
    const db = getOwnerPool();
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE tableos_app');
      await expect(c.query(`DELETE FROM audit_log`)).rejects.toThrow(/permission denied/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('out-of-stock alerts list items with who marked them, for every role', async () => {
    await clock(null);
    expect((await waiter.patch(`/api/menu/items/${dessertId}/stock`, { outOfStock: true })).status).toBe(200);
    const a = await waiter.get('/api/stock/alerts');
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ count: 1, message: '1 item is out of stock: Kheer.', items: [{ name: 'Kheer', category: 'Mains', markedBy: 'Ramu' }] });
    expect(a.body.items[0].since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((await cashier.patch(`/api/menu/items/${dessertId}/stock`, { outOfStock: false })).status).toBe(200);
    expect((await cashier.get('/api/stock/alerts')).body).toMatchObject({ count: 0, items: [], message: 'Everything on the menu is in stock.' });
  });

  it('day summary compares with last week and lists leaks; the owner gets it by email when a shift closes', async () => {
    const LAST = '2026-09-08';
    await clock(at(LAST));
    const old = await billed(cashier);
    await cashier.post(`/api/bills/${old.id}/payments`, { method: 'cash' });

    const DAY = '2026-09-15';
    await clock(at(DAY, '04:00'));
    await cashier.post('/api/shifts/close', { countedCash: 0 });
    expect((await cashier.post('/api/shifts/open', { openingCash: 100000 })).status).toBe(201);
    await clock(at(DAY));
    const two = await billed(cashier, 2);
    await cashier.post(`/api/bills/${two.id}/payments`, { method: 'cash' });
    await billed(cashier); // left unpaid

    const prevSmtp = process.env.SMTP_URL;
    process.env.SMTP_URL = 'smtp://127.0.0.1:1';
    try {
      const close = await cashier.post('/api/shifts/close', { countedCash: 100000 + two.total - 500 });
      expect(close.status, close.text).toBe(200);
    } finally {
      if (prevSmtp === undefined) delete process.env.SMTP_URL;
      else process.env.SMTP_URL = prevSmtp;
    }

    const r = await owner.get(`/api/reports/summary?date=${DAY}`);
    expect(r.status, r.text).toBe(200);
    const sm = r.body;
    expect(sm.weekday).toBe('Tuesday');
    expect(sm.lastWeek).toMatchObject({ date: LAST, net: old.total });
    expect(sm.unpaid.count).toBe(1);
    expect(sm.voids.count).toBe(1);
    expect(sm.shifts[0]).toMatchObject({ open: false, difference: -500, closedBy: 'Amit' });
    expect(sm.highlights).toContain('Cash short by ₹5.00 at the shift closed by Amit.');
    expect(sm.highlights.join(' ')).toMatch(/on last Tuesday/);
    expect((await waiter.get(`/api/reports/summary?date=${DAY}`)).status).toBe(403);
    expect((await owner.get('/api/reports/summary?date=2026-02-30')).status).toBe(422);

    const mail = await getOwnerPool().query(`SELECT subject, body FROM email_outbox WHERE to_email = $1 ORDER BY created_at DESC`, [email]);
    const summary = mail.rows.find((m) => String(m.subject).endsWith(`day summary for ${DAY}`));
    expect(summary, 'summary email queued').toBeTruthy();
    expect(summary.body).toContain('Cash short by ₹5.00 at the shift closed by Amit.');
    expect(summary.body).toContain('Open Reports in the TableOS browser POS');
  });

  it('a change sent twice with the same Idempotency-Key is applied once', async () => {
    await clock(null);
    const t = await table();
    const key = `retry-${rnd(20, 'abcdef0123456789')}`;
    const first = await waiter.post(`/api/tables/${t}/items`, { menuItemId: itemId, qty: 1 }, { 'idempotency-key': key });
    expect(first.status, first.text).toBe(201);
    const again = await waiter.post(`/api/tables/${t}/items`, { menuItemId: itemId, qty: 1 }, { 'idempotency-key': key });
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.body).toEqual(first.body);
    const order = (await waiter.get(`/api/tables/${t}/order`)).body;
    const lines = (order.items ?? order.lines ?? order.order?.items) as { qty: number }[];
    expect(lines.reduce((n, l) => n + l.qty, 0)).toBe(1);

    // Another till with the same key is a different request.
    const other = await cashier.post(`/api/tables/${t}/items`, { menuItemId: itemId, qty: 1 }, { 'idempotency-key': key });
    expect(other.headers.get('idempotent-replayed')).toBeNull();
    // A refusal is replayed too, so a retry never turns into a different outcome.
    const k2 = `retry-${rnd(20, 'abcdef0123456789')}`;
    const no = await waiter.post(`/api/tables/${t}/bill`, {}, { 'idempotency-key': k2 });
    expect(no.status).toBe(403);
    expect((await waiter.post(`/api/tables/${t}/bill`, {}, { 'idempotency-key': k2 })).headers.get('idempotent-replayed')).toBe('true');
    expect((await waiter.post(`/api/tables/${t}/items`, { menuItemId: itemId }, { 'idempotency-key': 'short' })).status).toBe(400);
  });

  it('outbox sender marks mail sent, and gives up after 3 failed tries', async () => {
    const db = getOwnerPool();
    const to = `outbox-${rnd(6).toLowerCase()}@example.test`;
    await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, 'ok', 'b'), ($1, 'bad', 'b')`, [to]);
    const sent: string[] = [];
    const send = async (m: { to: string; subject: string }) => {
      if (m.to !== to) throw new Error('not this test'); // other tests' mail stays unsent
      if (m.subject === 'bad') throw new Error('Mailbox unavailable');
      sent.push(m.subject);
    };
    for (let i = 0; i < 4; i++) {
      await flushOutbox(send);
      await db.query(`UPDATE email_outbox SET next_try_at = NULL WHERE to_email = $1`, [to]); // skip the 5-minute wait
    }
    expect(sent).toEqual(['ok']);
    const rows = (await db.query(`SELECT subject, sent_at, attempts, error FROM email_outbox WHERE to_email = $1 ORDER BY subject`, [to])).rows;
    expect(rows[0]).toMatchObject({ subject: 'bad', sent_at: null, attempts: 3, error: 'Mailbox unavailable' });
    expect(rows[1].sent_at).not.toBeNull();
    expect(rows[1].attempts).toBe(1);
  });
});
