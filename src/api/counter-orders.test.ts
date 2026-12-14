import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { COUNTER_FULL } from '../services/counter.ts';
import { COUNTER_SLOTS } from '../shared/counter.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

/**
 * Orders without a table (0.4): numbered per outlet and day, printed and billed as "Order #N", never moved or merged,
 * and at a level without tables, KOT and bill printing, the table order path is closed while counter orders work.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;
type Job = { id: string; type: string; refId: string; preview: { lines: string[] } };

describe.skipIf(!hasDb)('orders without a table', () => {
  let s: TestServer;
  let admin: Api;
  let id: string;
  let api: Api;
  let coffee: string;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    resetAdminLimits();
    admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);

    const code = rnd(4);
    const email = `counter-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Counter ${code} Cafe`, address: '9 FC Road, Pune 411004', gstin: `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`,
      fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    id = created.body.restaurant.id;
    const token = String(created.body.inviteLink).split('/invite/')[1];
    expect((await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'counter-pass-1', confirmPassword: 'counter-pass-1', pin: '4141' })).status).toBe(201);
    api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password: 'counter-pass-1' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin: '4141' })).status).toBe(200);
    const cat = (await api.post('/api/categories', { name: 'Hot' })).body.category.id;
    coffee = (await api.post('/api/menu/items', { categoryId: cat, name: 'Filter Coffee', pricePaise: 6000, gstRate: 5 })).body.item.id;
    expect((await api.post('/api/shifts/open', { openingCash: 50000 })).status).toBe(201);
  }, 60_000);
  afterAll(() => s?.close());

  const jobs = async () => (await api.get('/api/print-jobs')).body.jobs as Job[];

  it('numbers orders per outlet, prints KOT and bill as "Order #N", and keeps them off the table list', async () => {
    const a = await api.post('/api/counter-orders');
    expect(a.status, a.text).toBe(201);
    expect([a.body.orderNo, a.body.message, a.body.table.label, a.body.table.kind]).toEqual([1, 'Order #1 started.', '#1', 'counter']);
    const b = await api.post('/api/counter-orders');
    expect(b.body.orderNo).toBe(2);

    expect((await api.post(`/api/tables/${a.body.table.id}/items`, { menuItemId: coffee, qty: 2 })).status).toBe(201);
    expect((await api.post(`/api/tables/${a.body.table.id}/send`)).status).toBe(200);
    const kot = (await jobs()).find((j) => j.type === 'kot')!;
    expect(kot.preview.lines.join('\n')).toContain('ORDER #1');
    expect(kot.preview.lines.join('\n')).not.toContain('TABLE');

    const billed = await api.post(`/api/tables/${a.body.table.id}/bill`, {});
    expect(billed.status, billed.text).toBe(201);
    const bill = (await api.get(`/api/bills/${billed.body.bill.id}`)).body.bill;
    expect(bill.table).toBe('#1');
    const printed = (await jobs()).find((j) => j.type === 'bill' && j.refId === bill.id)!;
    expect(printed.preview.lines.join('\n')).toContain('Order #1');
    expect((await api.post(`/api/bills/${bill.id}/payments`, { method: 'cash', tenderedPaise: 20000 })).status).toBe(201);

    const list = (await api.get('/api/counter-orders')).body;
    expect(list.live.map((o: { orderNo: number }) => o.orderNo)).toEqual([2]);
    expect(list.paid.map((o: { orderNo: number }) => o.orderNo)).toEqual([1]);
    const tables = (await api.get('/api/tables')).body.tables as { label: string }[];
    expect(tables.some((t) => t.label.startsWith('~') || t.label.startsWith('#'))).toBe(false);

    // The paid order's slot is reused; its number is not.
    const c = await api.post('/api/counter-orders');
    expect([c.body.orderNo, c.body.table.id]).toEqual([3, a.body.table.id]);
    expect((await api.post(`/api/counter-orders/${c.body.table.id}/cancel`)).body.message).toBe('Order #3 cancelled.');
    expect((await api.post(`/api/counter-orders/${b.body.table.id}/cancel`)).status).toBe(200);
  });

  it('never moves or merges an order without a table', async () => {
    const t = (await api.post('/api/tables', { label: `T${rnd(3)}` })).body.table;
    const o = await api.post('/api/counter-orders');
    await api.post(`/api/tables/${o.body.table.id}/items`, { menuItemId: coffee });
    await api.post(`/api/tables/${t.id}/items`, { menuItemId: coffee });
    const move = await api.post(`/api/tables/${o.body.table.id}/move`, { toTableId: t.id });
    expect([move.status, move.body.error.code]).toEqual([409, 'counter_order']);
    const merge = await api.post(`/api/tables/${t.id}/merge`, { intoTableId: o.body.table.id });
    expect([merge.status, merge.body.error.code]).toEqual([409, 'counter_order']);
    for (const x of [o.body.table.id, t.id]) {
      const b = (await api.post(`/api/tables/${x}/bill`, {})).body.bill;
      await api.post(`/api/bills/${b.id}/payments`, { method: 'upi' });
    }
  });

  it(`refuses one more order when every slot is open with a plain message`, async () => {
    const open: string[] = [];
    for (let i = 0; i < COUNTER_SLOTS; i++) {
      const r = await api.post('/api/counter-orders');
      expect(r.status, r.text).toBe(201);
      open.push(r.body.table.id);
    }
    const full = await api.post('/api/counter-orders');
    expect([full.status, full.body.error.code, full.body.error.message]).toEqual([409, 'counter_full', COUNTER_FULL]);
    for (const x of open) await api.post(`/api/counter-orders/${x}/cancel`);
  }, 60_000);

  it('at level 1 with the printer off, table orders and printing are off while orders without a table bill as usual', async () => {
    resetAdminLimits();
    const lv = await admin.patch(`/api/admin/restaurants/${id}/level`, { level: 1, businessType: null });
    expect(lv.status, lv.text).toBe(200);
    // The printed bill is part of level 1 but this counter switches it off (screen bills only).
    const sw = await admin.put(`/api/admin/restaurants/${id}/features/switch`, { featureKey: 'printed_bill', enabled: false });
    expect(sw.status, sw.text).toBe(200);
    const before = (await jobs()).length;
    const t = (await api.post('/api/tables', { label: `L${rnd(3)}` }));
    if (t.status === 201) {
      const refused = await api.post(`/api/tables/${t.body.table.id}/items`, { menuItemId: coffee });
      expect([refused.status, refused.body.error.code]).toEqual([403, 'plan_feature']);
    }
    const o = await api.post('/api/counter-orders');
    expect(o.status, o.text).toBe(201);
    expect((await api.post(`/api/tables/${o.body.table.id}/items`, { menuItemId: coffee })).status).toBe(201);
    expect((await api.post(`/api/tables/${o.body.table.id}/send`)).status).toBe(200);
    const b = await api.post(`/api/tables/${o.body.table.id}/bill`, {});
    expect(b.status, b.text).toBe(201);
    expect((await api.post(`/api/bills/${b.body.bill.id}/payments`, { method: 'upi' })).status).toBe(201);
    expect((await jobs()).slice(0, (await jobs()).length - before).map((j) => j.type)).toEqual([]);
    const row = (await getOwnerPool().query(`SELECT order_no FROM orders o JOIN bills b ON b.order_id = o.id WHERE b.id = $1`, [b.body.bill.id])).rows[0];
    expect(row.order_no).toBe(o.body.orderNo);
  });
});
