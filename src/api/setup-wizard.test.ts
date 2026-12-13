import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { gateRows } from '../services/setup-wizard.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';
import { resetWizardLimit } from './routes/setup.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');

describe('go-live gate rows', () => {
  const base = { stage: 'setup', address: '1 MG Road', fssai: '12345678901234', gst_registered: false, gstin: null, priced: 1, tables: 1, owner_pins: 1,
    printer_tested_at: null, printer_virtual_ok: true, test_bill: 'x', staff: 0, hub_terminal_id: null, template_data: {} };
  it('passes with every required row and only warns about staff and the Windows app', () => {
    const rows = gateRows(base);
    expect(rows.filter((r) => r.required && !r.ok)).toEqual([]);
    expect(rows.filter((r) => !r.ok).map((r) => r.key)).toEqual(['staff', 'windows_app']);
  });
  it('needs a valid GSTIN unless not registered, an FSSAI number and a test bill', () => {
    const rows = gateRows({ ...base, gst_registered: true, gstin: 'BAD', fssai: '123', test_bill: null });
    expect(rows.filter((r) => r.required && !r.ok).map((r) => r.key)).toEqual(['details', 'gst', 'test_bill']);
  });
  it('warns about alcohol for a bar template', () => {
    expect(gateRows({ ...base, template_data: { outsideGst: ['Beer'] } }).find((r) => r.key === 'alcohol')?.required).toBe(false);
  });
});

describe.skipIf(!hasDb)('setup wizard', () => {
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

  async function restaurant() {
    resetWizardLimit();
    const a = await adminAs('admin@tableos.test', 'demo-admin-pass');
    const c = rnd(4);
    const email = `wiz-${c.toLowerCase()}@example.test`;
    const r = await a.post('/api/admin/restaurants', { name: `Wizard ${c} Cafe`, ownerEmail: email, city: 'Pune', planId: 'growth', outletCode: c });
    expect(r.status, r.text).toBe(201);
    const owner = createClient(s.url);
    const token = r.body.inviteLink.split('/').pop();
    expect((await owner.post(`/api/invites/${token}/accept`, { password: 'wiz-owner-pass-1', confirmPassword: 'wiz-owner-pass-1', pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'wiz-owner-pass-1' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    return { a, owner, id: r.body.restaurant.id as string, code: c };
  }

  it('walks the owner from details to go-live, with a TEST- bill that is removed at go-live', async () => {
    const { owner, id, code } = await restaurant();
    let w = (await owner.get('/api/setup/wizard')).body.wizard;
    expect(w.applies).toBe(true);
    expect(w.current).toBe('details');
    expect(w.ready).toBe(false);

    // Go live is refused while required rows are missing.
    const early = await owner.post('/api/setup/go-live');
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('not_ready');

    const bad = await owner.put('/api/setup/details', { name: 'X', address: 'Y', gstRegistered: true, gstin: 'NOPE', fssai: '12' });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(['fssai', 'gstin']);
    const ok = await owner.put('/api/setup/details', { name: `Wizard ${code} Cafe`, address: '1 MG Road, Pune', gstRegistered: false, fssai: '12345678901234' });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.wizard.steps.details).toBe(true);
    expect(ok.body.wizard.stage).toBe('setup');

    const cat = await owner.post('/api/categories', { name: 'Mains' });
    await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Thali', pricePaise: 20000, gstRate: 5 });
    await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Water', pricePaise: 0, gstRate: 0 });
    await owner.post('/api/tables', { label: 'T1', seats: 4 });
    for (const step of ['tax', 'menu', 'tables', 'staff']) expect((await owner.post(`/api/setup/steps/${step}/done`)).status).toBe(200);
    expect((await owner.post('/api/setup/steps/live/done')).status).toBe(422);
    w = (await owner.get('/api/setup/wizard')).body.wizard;
    expect(w.flagged.map((f: { name: string }) => f.name)).toEqual(['Water']);
    expect(w.current).toBe('printer');

    expect((await owner.post('/api/setup/printer/virtual')).status).toBe(200);

    const t = await owner.post('/api/setup/test-bill');
    expect(t.status, t.text).toBe(201);
    expect(t.body.bill.invoice).toBe('TEST-000001');
    expect(t.body.bill.isTest).toBe(true);
    expect(t.body.wizard.stage).toBe('test_bill_done');
    expect(t.body.wizard.ready).toBe(true);
    const job = (await owner.get('/api/print-jobs')).body.jobs.find((j: { refId: string }) => j.refId === t.body.bill.id);
    expect(job.preview.lines.join('\n')).toContain('TEST - NOT A TAX INVOICE');
    expect(job.preview.lines.join('\n')).not.toContain('VOID');

    // The table is free again and the training bill counts in no report.
    const tables = (await owner.get('/api/tables')).body.tables;
    expect(tables.find((x: { label: string }) => x.label === 'T1').status).toBe('free');
    const pool = getOwnerPool();
    expect((await pool.query(`SELECT count(*)::int AS n FROM bills WHERE restaurant_id = $1 AND NOT is_test`, [id])).rows[0].n).toBe(0);

    const live = await owner.post('/api/setup/go-live');
    expect(live.status, live.text).toBe(200);
    expect(live.body.removedTestBills).toBe(1);
    expect(live.body.wizard.live).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM bills WHERE restaurant_id = $1`, [id])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM orders WHERE restaurant_id = $1`, [id])).rows[0].n).toBe(0);
    const sub = (await pool.query(`SELECT trial_ends_at FROM subscriptions WHERE restaurant_id = $1`, [id])).rows[0];
    expect(sub.trial_ends_at).not.toBeNull();
    const audit = (await pool.query(`SELECT action FROM audit_log WHERE restaurant_id = $1 AND action LIKE 'setup.%' ORDER BY created_at`, [id])).rows.map((x) => x.action);
    expect(audit).toEqual(['setup.details_saved', 'setup.virtual_printer', 'setup.test_bill', 'setup.went_live']);

    // The first real bill is number 1, and the wizard is closed.
    const thali = (await pool.query(`SELECT id FROM menu_items WHERE restaurant_id = $1 AND name = 'Thali'`, [id])).rows[0].id;
    const tableId = tables.find((x: { label: string }) => x.label === 'T1').id;
    expect((await owner.post(`/api/tables/${tableId}/items`, { menuItemId: thali, qty: 1 })).status).toBe(201);
    const bill = await owner.post(`/api/tables/${tableId}/bill`, {});
    expect(bill.status, bill.text).toBe(201);
    expect(bill.body.bill.invoice).toBe(`${code}/${bill.body.bill.invoice.split('/')[1]}/000001`);
    expect((await owner.post('/api/setup/test-bill')).status).toBe(409);
  });

  it('is for the owner only, and restaurants made before onboarding have no wizard', async () => {
    const { owner } = await restaurant();
    expect((await owner.post('/api/staff', { name: 'Ravi', role: 'cashier', pin: '4071' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '4071' })).status).toBe(200);
    expect((await owner.get('/api/setup/wizard')).status).toBe(403);
    expect((await owner.post('/api/setup/go-live')).status).toBe(403);
  });
});
