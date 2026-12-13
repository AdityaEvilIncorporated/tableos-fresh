import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { bannerFor, effectiveStatus, recordUsage, startTrial, type SubRow } from '../services/plans.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const DAY = 86400_000;
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');

describe('plan state over time', () => {
  const start = new Date('2026-12-01T06:00:00Z');
  const trial: SubRow = { plan_id: 'starter', status: 'trial', trial_ends_at: new Date(start.getTime() + 14 * DAY), current_period_end: null, grace_days: 7 };
  const at = (d: number) => new Date(start.getTime() + d * DAY);
  it('trial, grace, then read only; a trial without an end has not started', () => {
    expect(effectiveStatus({ ...trial, trial_ends_at: null }, at(100)).status).toBe('trial');
    expect(effectiveStatus(trial, at(1)).status).toBe('trial');
    expect(effectiveStatus(trial, at(14.01)).status).toBe('grace');
    expect(effectiveStatus(trial, at(20.9)).status).toBe('grace');
    expect(effectiveStatus(trial, at(21)).status).toBe('read_only');
    expect(effectiveStatus({ ...trial, status: 'active', current_period_end: at(30) }, at(25)).status).toBe('active');
    expect(effectiveStatus({ ...trial, status: 'cancelled' }, at(1)).status).toBe('read_only');
  });
  it('banners: trial ending within 7 days, grace days left, read only', () => {
    expect(bannerFor('Starter', trial, at(2))).toBeNull();
    expect(bannerFor('Starter', trial, at(10))?.text).toMatch(/^Your free trial ends in 4 days \(15 Dec 2026\)\. Ask TableOS support to choose a plan\.$/);
    expect(bannerFor('Starter', trial, at(16))?.text).toBe('Your Starter plan has expired. 5 days left before TableOS becomes read only. Ask TableOS support to renew.');
    expect(bannerFor('Starter', trial, at(22))).toMatchObject({ kind: 'error', text: expect.stringContaining('read only') });
  });
});

describe.skipIf(!hasDb)('plans and subscriptions', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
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
  const superAdmin = () => adminAs('admin@tableos.test', 'demo-admin-pass');
  const support = () => adminAs('support@tableos.test', 'demo-support-pass');

  /** A fresh Starter restaurant with its owner on one till. */
  async function restaurant() {
    const a = await superAdmin();
    const c = rnd(4);
    const email = `plan-${c.toLowerCase()}@example.test`;
    const r = await a.post('/api/admin/restaurants', { name: `Plan ${c} Diner`, ownerEmail: email, city: 'Indore', planId: 'starter', templateKey: 'qsr' });
    expect(r.status, r.text).toBe(201);
    const owner = createClient(s.url);
    const token = r.body.inviteLink.split('/').pop();
    const pw = 'plan-owner-pass-1';
    expect((await owner.post(`/api/invites/${token}/accept`, { password: pw, confirmPassword: pw, pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: pw })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    return { a, owner, id: r.body.restaurant.id as string, email, pw };
  }

  it('limits tills to the plan, with a plain message; a bigger plan lifts it; changes are audited', async () => {
    const { a, id, email, pw } = await restaurant();
    const till = async () => {
      const t = createClient(s.url);
      await t.post('/api/auth/sign-in/email', { email, password: pw });
      return t.post('/api/pos/terminals', { name: 'Another till' });
    };
    expect((await till()).status).toBe(201);
    const third = await till();
    expect(third.status).toBe(403);
    expect(third.body.error).toMatchObject({ code: 'plan_limit', message: 'Your Starter plan allows 2 tills. Ask TableOS support to change your plan.' });
    const sup = await support();
    const ch = await sup.post(`/api/admin/restaurants/${id}/plan`, { planId: 'growth' });
    expect(ch.status, ch.text).toBe(200);
    expect((await till()).status).toBe(201);
    const plan = await a.get(`/api/admin/restaurants/${id}/plan`);
    expect(plan.body.subscription.plan.id).toBe('growth');
    expect(plan.body.usage.tills).toBe(3);
    const log = await a.get(`/api/admin/audit?action=restaurant.plan_changed&restaurant=${id}`);
    expect(log.body.entries[0]).toMatchObject({ adminEmail: 'support@tableos.test', summary: expect.stringContaining('starter changed to growth') });
  });

  it('Add outlet respects the plan: Starter has 1 outlet, Growth allows more', async () => {
    const { a, id } = await restaurant();
    const second = await a.post(`/api/admin/restaurants/${id}/outlets`, { name: 'Second branch', code: rnd(4) });
    expect(second.status).toBe(403);
    expect(second.body.error).toMatchObject({ code: 'plan_limit', message: 'Your Starter plan allows 1 outlet. Ask TableOS support to change your plan.' });
    expect((await a.post(`/api/admin/restaurants/${id}/plan`, { planId: 'growth' })).status).toBe(200);
    expect((await a.post(`/api/admin/restaurants/${id}/outlets`, { name: 'Second branch', code: rnd(4) })).status).toBe(201);
  });

  it('trial starts at go-live, banners warn, grace, then read only blocks new orders and bills only', async () => {
    const { a, owner, id } = await restaurant();
    expect((await owner.get('/api/plan')).body).toMatchObject({ status: 'trial', banner: null, trialEndsAt: null });
    const live = new Date('2026-12-20T05:00:00Z');
    await startTrial(getOwnerPool(), id, live);
    const at = (d: number) => ({ 'x-tableos-now': new Date(live.getTime() + d * DAY).toISOString() });
    expect((await owner.get('/api/plan', at(1))).body.banner).toBeNull();
    expect((await owner.get('/api/plan', at(10))).body.banner.text).toContain('Your free trial ends in 4 days');
    expect((await owner.get('/api/plan', at(15))).body.banner.text).toContain('6 days left before TableOS becomes read only');
    const tables = (await owner.get('/api/tables')).body.tables;
    const menu = (await owner.get('/api/menu')).body;
    const itemId = menu.categories.flatMap((c: { items: { id: string; variants: unknown[] }[] }) => c.items).find((i: { variants: unknown[] }) => !i.variants?.length).id;
    const add = await owner.request('POST', `/api/tables/${tables[0].id}/items`, { menuItemId: itemId, qty: 1 }, at(15));
    expect(add.status, add.text).toBe(201);
    const ro = await owner.request('POST', `/api/tables/${tables[1].id}/items`, { menuItemId: itemId, qty: 1 }, at(22));
    expect(ro.status).toBe(403);
    expect(ro.body.error.code).toBe('plan_read_only');
    expect(ro.body.error.message).toContain('You can view, reprint and close shifts');
    const bill = await owner.request('POST', `/api/tables/${tables[0].id}/bill`, {}, at(22));
    expect(bill.status).toBe(403);
    expect((await owner.request('GET', '/api/tables', undefined, at(22))).status).toBe(200);

    // Extending the trial lifts read only; then an invoice marked paid makes the plan active.
    expect((await a.request('POST', `/api/admin/restaurants/${id}/plan/extend-trial`, { days: 10 }, at(22))).status).toBe(200);
    expect((await owner.request('POST', `/api/tables/${tables[1].id}/items`, { menuItemId: itemId, qty: 1 }, at(22))).status).toBe(201);
  });

  it('invoices and Mark paid: payment recorded apart, plan active to the period end; support cannot mark paid', async () => {
    const { a, owner, id } = await restaurant();
    const inv = await a.post(`/api/admin/restaurants/${id}/invoices`, { months: 2 });
    expect(inv.status, inv.text).toBe(201);
    expect(inv.body.invoice.number).toMatch(/^TOS\/\d{4}\/\d{5}$/);
    expect(inv.body.message).toContain('₹1,998.00');
    expect((await a.post(`/api/admin/restaurants/${id}/invoices`, { months: 1 })).status).toBe(409);
    const sup = await support();
    expect((await sup.post(`/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'upi', reference: 'UTR1' })).status).toBe(403);
    const bad = await a.post(`/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'upi' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields.reference).toBe('Enter the UTR, cheque or transaction number.');
    const ok = await a.post(`/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'upi', reference: 'UTR123456' });
    expect(ok.status, ok.text).toBe(200);
    const plan = await a.get(`/api/admin/restaurants/${id}/plan`);
    expect(plan.body.subscription.status).toBe('active');
    expect(plan.body.invoices[0]).toMatchObject({ status: 'paid', payments: [{ method: 'upi', reference: 'UTR123456', recordedBy: 'admin@tableos.test' }] });
    const pr = await getOwnerPool().query(`SELECT source, amount_paise FROM payment_records WHERE restaurant_id = $1`, [id]);
    expect(pr.rows.map((x) => [x.source, Number(x.amount_paise)])).toEqual([['manual', 199800]]);
    expect((await owner.get('/api/plan')).body).toMatchObject({ status: 'active', banner: null });
    expect((await a.post(`/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'cash' })).status).toBe(409);
  });

  it('plans: super admins edit; others are refused; usage is metered daily', async () => {
    const a = await superAdmin();
    const sup = await support();
    const plans = (await sup.get('/api/admin/plans')).body.plans;
    const starter = plans.find((p: { id: string }) => p.id === 'starter');
    expect(starter).toMatchObject({ maxOutlets: 1, maxStaff: 10, maxTills: 2 });
    expect((await sup.patch('/api/admin/plans/starter', { ...starter })).status).toBe(403);
    const bad = await a.patch('/api/admin/plans/starter', { ...starter, maxTills: 0 });
    expect(bad.body.error.fields.maxTills).toBe('Use a whole number from 1, or leave empty for unlimited.');
    const id = `p_${rnd(5).toLowerCase()}`;
    const made = await a.post('/api/admin/plans', { id, name: 'Pro', maxOutlets: 2, maxStaff: null, maxTills: 4, pricePaiseMonth: 149900, trialDays: 30 });
    expect(made.status, made.text).toBe(201);
    expect(made.body.plan).toMatchObject({ maxStaff: null, trialDays: 30 });
    const n = await recordUsage(getOwnerPool(), new Date());
    expect(n).toBeGreaterThan(0);
    const snap = await getOwnerPool().query(`SELECT count(*)::int AS n FROM usage_snapshots`);
    expect(snap.rows[0].n).toBeGreaterThan(0);
  });
});
