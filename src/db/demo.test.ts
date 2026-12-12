import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from '../api/routes/auth.ts';
import { SAMPLE } from './demo-data.ts';
import { seedDemo, type DemoResult } from './demo.ts';
import { closePools, getOwnerPool } from './pg.ts';
import { ADMIN_TOTP_BASE32, ids } from './seed-data.ts';
import { seed } from './seed.ts';
import { base32Decode, totp } from '../core/totp.ts';

/** The sample restaurant for demos (docs/DEMO.md): loads once, then signs in and shows a week of trade. */
const url = process.env.DATABASE_URL;
const outletId = ids.outlet('SRK');

describe.skipIf(!url)('sample restaurant (npm run db:demo)', () => {
  let first: DemoResult;
  let s: TestServer;

  beforeAll(async () => {
    await seed(url);
    first = await seedDemo(url);
    s = await startTestServer();
    resetSignInLimits();
  }, 120_000);
  afterAll(async () => {
    await s?.close();
    await closePools();
  });

  it('is safe to run again: nothing changes the second time', async () => {
    const db = getOwnerPool();
    const count = async () =>
      (await db.query(
        `SELECT (SELECT count(*) FROM bills WHERE outlet_id = $1) AS bills, (SELECT count(*) FROM payments WHERE outlet_id = $1) AS payments,
                (SELECT count(*) FROM shifts WHERE outlet_id = $1) AS shifts, (SELECT count(*) FROM staff WHERE outlet_id = $1) AS staff,
                (SELECT count(*) FROM menu_items WHERE outlet_id = $1) AS items`,
        [outletId],
      )).rows[0];
    const before = await count();
    const again = await seedDemo(url);
    expect(again.created).toBe(false);
    expect(await count()).toEqual(before);
    expect(Number(before.items)).toBe(SAMPLE.items.length);
    expect(Number(before.staff)).toBe(SAMPLE.staff.length + 1);
  }, 60_000);

  it('has a closed shift with bills on each of the seven days, one void, one refund, one cancelled item and one short count', async () => {
    const db = getOwnerPool();
    const shifts = await db.query(`SELECT business_date, closed_at IS NOT NULL AS closed, difference_paise FROM shifts WHERE outlet_id = $1 ORDER BY opened_at`, [outletId]);
    expect(shifts.rows).toHaveLength(7);
    expect(shifts.rows.every((x) => x.closed)).toBe(true);
    expect(shifts.rows.map((x) => Number(x.difference_paise)).sort((a, b) => a - b)).toEqual([-5000, 0, 0, 0, 0, 0, 0]);
    const perDay = await db.query(
      `SELECT business_date, count(*)::int AS n FROM bills WHERE outlet_id = $1 AND status <> 'void' AND business_date = ANY($2::text[]) GROUP BY 1`,
      [outletId, shifts.rows.map((x) => x.business_date)],
    );
    expect(perDay.rows).toHaveLength(7);
    expect(perDay.rows.every((x) => x.n >= 10)).toBe(true);
    const odd = await db.query(
      `SELECT (SELECT count(*) FROM bills WHERE outlet_id = $1 AND status = 'void')::int AS voids,
              (SELECT count(*) FROM refunds WHERE outlet_id = $1)::int AS refunds,
              (SELECT count(*) FROM order_items WHERE outlet_id = $1 AND status = 'cancelled')::int AS cancelled,
              (SELECT count(*) FROM bills WHERE outlet_id = $1 AND discount_paise > 0)::int AS discounts,
              (SELECT count(DISTINCT method)::int FROM payments WHERE outlet_id = $1) AS methods`,
      [outletId],
    );
    expect(odd.rows[0]).toMatchObject({ voids: 1, refunds: 1, cancelled: 1, methods: 3 });
    expect(odd.rows[0].discounts).toBeGreaterThan(0);
  });

  it('signs in as the owner and shows live tables, reports, the day summary and the activity log', async () => {
    const owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email: SAMPLE.owner!.email, password: SAMPLE.owner!.password })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Demo till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: SAMPLE.owner!.pin })).status).toBe(200);

    const tables = (await owner.get('/api/tables')).body.tables as { label: string; status: string }[];
    expect(tables).toHaveLength(SAMPLE.tables.length);
    expect(tables.filter((t) => t.status !== 'free').map((t) => `${t.label}:${t.status}`).sort()).toEqual(['F1:billed', 'T3:occupied']);

    const [from, to] = [first.days[0], first.days[first.days.length - 1]];
    const r = await owner.get(`/api/reports/daily?from=${from}&to=${to}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.days.filter((d: { bills: number }) => d.bills > 0)).toHaveLength(7);
    expect(r.body.paymentMix.cash).toBeGreaterThan(0);
    expect(r.body.paymentMix.card).toBeGreaterThan(0);
    expect(r.body.paymentMix.upi).toBeGreaterThan(0);
    expect(r.body.topItems.length).toBeGreaterThan(5);
    expect(r.body.taxTotals.map((t: { rate: number }) => t.rate)).toEqual([5, 18]);

    const sum = await owner.get(`/api/reports/summary?date=${to}`);
    expect(sum.status, sum.text).toBe(200);
    expect(JSON.stringify(sum.body)).toMatch(/Rasmalai/);

    const act = await owner.get(`/api/activity?from=${from}&to=${to}`);
    expect(act.status, act.text).toBe(200);
    const actions = new Set((act.body.entries as { action: string }[]).map((e) => e.action));
    for (const a of ['shift.opened', 'shift.closed', 'bill.issued', 'payment.recorded', 'bill.voided', 'bill.refunded', 'item.cancelled']) expect(actions).toContain(a);
  }, 60_000);

  it('shows every setup checklist row as Done in the control center', async () => {
    const admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const r = await admin.get(`/api/admin/restaurants/${ids.restaurant('SRK')}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.checklist.map((c: { key: string; status: string }) => `${c.key}:${c.status}`)).toEqual([
      'menu:Done', 'tables:Done', 'staff:Done', 'printer:Done', 'first_bill:Done',
    ]);
  });

  it('lets each sample staff member sign in with their PIN', async () => {
    for (const m of SAMPLE.staff) {
      const c = createClient(s.url);
      await c.post('/api/auth/sign-in/email', { email: SAMPLE.owner!.email, password: SAMPLE.owner!.password });
      await c.post('/api/pos/terminals', { name: `Till ${m.name}` });
      const sw = await c.post('/api/pos/switch-user', { pin: m.pin });
      expect(sw.status, `${m.name}: ${sw.text}`).toBe(200);
    }
  }, 60_000);
});
