import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32, ids } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../db/sqlite.ts';
import { createHub } from '../hub/hub.ts';
import { ensureSyncTriggers, setMeta } from '../hub/store.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { tokenHash } from './middleware/pos.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const DAY = 86400_000;
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');

/** Live pricing (owner decision, 13 Dec 2026): src/services/pricing.ts. */
describe.skipIf(!hasDb)('live pricing', () => {
  let s: TestServer;
  let admin: TestClient;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    admin = await signIn('admin@tableos.test', 'demo-admin-pass');
  }, 30_000);
  afterAll(() => s.close());

  async function signIn(email: string, password: string) {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }
  const at = (d: Date) => ({ 'x-tableos-now': d.toISOString() });
  const call = (method: string, p: string, body: unknown, when?: Date) => {
    resetAdminLimits();
    return admin.request(method, p, body, when ? at(when) : {});
  };

  /** A restaurant on its own plan (a fresh plan id, so price changes here touch no other test). */
  async function restaurant(pricePaise: number) {
    const plan = `p_${rnd(6).toLowerCase()}`;
    expect((await call('POST', '/api/admin/plans', { id: plan, name: `Plan ${plan.slice(2)}`, maxOutlets: null, maxStaff: null, maxTills: null, pricePaiseMonth: pricePaise, trialDays: 14 })).status).toBe(201);
    const c = rnd(4);
    const r = await call('POST', '/api/admin/restaurants', { name: `Price ${c} Kitchen`, ownerEmail: `price-${c.toLowerCase()}@example.test`, city: 'Goa', planId: plan, templateKey: 'cafe' });
    expect(r.status, r.text).toBe(201);
    return { id: r.body.restaurant.id as string, plan };
  }

  /** Bill the first month and mark it paid, so a paid period runs from `from`. */
  async function paidMonth(id: string, from: Date) {
    const inv = await call('POST', `/api/admin/restaurants/${id}/invoices`, { months: 1 }, from);
    expect(inv.status, inv.text).toBe(201);
    expect((await call('POST', `/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'upi', reference: 'UTR42' }, from)).status).toBe(200);
    return inv.body.invoice.id as string;
  }

  it('the price list starts at today\'s plan prices and 0 for levels, packs and add-ons; only super admins change it', async () => {
    const list = (await admin.get('/api/admin/prices')).body.items as { key: string; kind: string; current: { monthlyPaise: number } }[];
    const by = Object.fromEntries(list.map((i) => [i.key, i]));
    expect(by.starter.current.monthlyPaise).toBe(99900);
    expect(by.chain.current.monthlyPaise).toBe(599900);
    for (const k of ['level_1', 'level_5', 'cafe', 'outlet', 'bar', 'photo_menu_import', 'whatsapp_messages']) expect(by[k].current.monthlyPaise, k).toBe(0);
    expect(by.level_5.kind).toBe('level');
    expect(by.cafe.kind).toBe('pack');
    expect(by.whatsapp_messages.kind).toBe('usage');
    const sup = await signIn('support@tableos.test', 'demo-support-pass');
    expect((await sup.request('PUT', '/api/admin/prices', { itemKey: 'cafe', monthlyPaise: 1, reason: 'test' })).status).toBe(403);
    const bad = await call('PUT', '/api/admin/prices', { itemKey: 'cafe', monthlyPaise: -1 });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toMatchObject({ monthlyPaise: expect.any(String), reason: expect.any(String) });
  });

  it('a price change from a future date: restaurants starting after it pay it; existing ones keep theirs; history says who and why', async () => {
    const { id, plan } = await restaurant(100000);
    const from = new Date(Date.now() + 10 * DAY);
    const r = await call('PUT', '/api/admin/prices', { itemKey: plan, monthlyPaise: 150000, effectiveFrom: from.toISOString(), reason: 'New year price' });
    expect(r.status, r.text).toBe(200);
    const item = (await admin.get('/api/admin/prices')).body.items.find((i: { key: string }) => i.key === plan);
    expect(item.current.monthlyPaise).toBe(100000);
    expect(item.scheduled).toEqual([expect.objectContaining({ monthlyPaise: 150000, reason: 'New year price' })]);
    expect(item.history[0]).toMatchObject({ monthlyPaise: 150000, by: 'admin@tableos.test', reason: 'New year price' });
    // The existing restaurant's invoice after the date still uses its locked price.
    const prev = await call('GET', `/api/admin/restaurants/${id}/invoices/preview?months=1`, undefined, new Date(from.getTime() + DAY));
    expect(prev.body.totalPaise).toBe(100000);
    // A restaurant that starts the plan after the date pays the new price.
    const c = rnd(4);
    const later = await call('POST', '/api/admin/restaurants', { name: `Later ${c} Cafe`, ownerEmail: `later-${c.toLowerCase()}@example.test`, city: 'Goa', planId: plan, templateKey: 'cafe' }, new Date(from.getTime() + DAY));
    expect(later.status, later.text).toBe(201);
    const p2 = await call('GET', `/api/admin/restaurants/${later.body.restaurant.id}/invoices/preview?months=1`, undefined, new Date(from.getTime() + DAY));
    expect(p2.body.totalPaise).toBe(150000);
    const audit = await getOwnerPool().query(`SELECT summary FROM admin_audit_log WHERE action = 'price.list_changed' AND details->>'itemKey' = $1`, [plan]);
    expect(audit.rows[0].summary).toContain('New year price');
  });

  it('a mid-cycle change moved to existing restaurants starts at their next cycle; issued invoices never change', async () => {
    const start = new Date('2027-01-05T06:00:00Z');
    const { id, plan } = await restaurant(100000);
    const first = await paidMonth(id, start);
    const mid = new Date(start.getTime() + 12 * DAY);
    const r = await call('PUT', '/api/admin/prices', { itemKey: plan, monthlyPaise: 120000, reason: 'Costs went up', applyToExisting: true }, mid);
    expect(r.status, r.text).toBe(200);
    expect(r.body.moved).toBe(1);
    const prices = (await call('GET', `/api/admin/restaurants/${id}/prices`, undefined, mid)).body;
    expect(prices.items.find((x: { itemKey: string }) => x.itemKey === plan)).toMatchObject({ monthlyPaise: 100000 });
    expect(prices.history[0]).toMatchObject({ kind: 'list', monthlyPaise: 120000, effectiveFrom: prices.nextCycle });
    const next = await call('POST', `/api/admin/restaurants/${id}/invoices`, { months: 2 }, mid);
    expect(next.status, next.text).toBe(201);
    expect(next.body.invoice.lines.map((l: { amountPaise: number }) => l.amountPaise)).toEqual([120000, 120000]);
    const plans = (await call('GET', `/api/admin/restaurants/${id}/plan`, undefined, mid)).body;
    const old = plans.invoices.find((i: { id: string }) => i.id === first);
    expect(old).toMatchObject({ amountPaise: 100000, status: 'paid', lines: [expect.objectContaining({ amountPaise: 100000 })] });
  });

  it('a custom price for one restaurant needs a reason and starts at its next cycle by default', async () => {
    const start = new Date('2027-02-01T06:00:00Z');
    const { id, plan } = await restaurant(100000);
    await paidMonth(id, start);
    const mid = new Date(start.getTime() + 5 * DAY);
    expect((await call('POST', `/api/admin/restaurants/${id}/prices`, { itemKey: plan, monthlyPaise: 80000 }, mid)).body.error.fields.reason).toBeTruthy();
    const r = await call('POST', `/api/admin/restaurants/${id}/prices`, { itemKey: plan, monthlyPaise: 80000, reason: 'Launch partner discount' }, mid);
    expect(r.status, r.text).toBe(201);
    const v = (await call('GET', `/api/admin/restaurants/${id}/prices`, undefined, mid)).body;
    expect(r.body.effectiveFrom).toBe(v.nextCycle);
    const pv = (await call('GET', `/api/admin/restaurants/${id}/invoices/preview?months=1`, undefined, mid)).body;
    expect(pv.totalPaise).toBe(80000);
    // A list price change moved to everyone leaves a custom price alone.
    expect((await call('PUT', '/api/admin/prices', { itemKey: plan, monthlyPaise: 130000, reason: 'Everyone else', applyToExisting: true }, mid)).body.moved).toBe(0);
  });

  it('a pack added mid-cycle is charged pro rata on the next invoice; a removal takes effect from the next cycle', async () => {
    const start = new Date('2027-03-01T06:00:00Z');
    const { id } = await restaurant(100000);
    // The bar pack is priced from now for this test, then put back to 0 so other tests see 0.
    expect((await call('PUT', '/api/admin/prices', { itemKey: 'bar', monthlyPaise: 30000, reason: 'Bar pack price' }, start)).status).toBe(200);
    try {
      await paidMonth(id, start);
      const mid = new Date(start.getTime() + 21 * DAY); // 10 days left in a 31-day March
      const add = await call('POST', `/api/admin/restaurants/${id}/addons`, { addonKey: 'bar' }, mid);
      expect(add.status, add.text).toBe(201);
      expect(add.body.proRataPaise).toBe(10000); // 30000 / 30 * 10 days
      const pv = (await call('GET', `/api/admin/restaurants/${id}/invoices/preview?months=1`, undefined, mid)).body;
      expect(pv.lines.map((l: { description: string; amountPaise: number }) => [l.description, l.amountPaise])).toEqual([
        [expect.stringMatching(/^Plan /), 100000],
        ['Alcohol billing pack', 30000],
        ['Alcohol billing pack, pro rata for 10 days', 10000],
      ]);
      const inv = await call('POST', `/api/admin/restaurants/${id}/invoices`, { months: 1 }, mid);
      expect(inv.body.invoice.lines).toHaveLength(3);
      // Pro rata charges are billed once.
      expect((await call('GET', `/api/admin/restaurants/${id}/prices`, undefined, mid)).body.pending).toEqual([]);
      expect((await call('POST', `/api/admin/invoices/${inv.body.invoice.id}/mark-paid`, { method: 'cash' }, mid)).status).toBe(200);
      // Removing the pack: it stays until the paid period ends, and the next invoice no longer has it.
      const end = await call('DELETE', `/api/admin/restaurants/${id}/addons/bar`, undefined, mid);
      expect(end.status, end.text).toBe(200);
      expect(end.body.message).toMatch(/^Ends at the end of the paid period/);
      const feats = (await call('GET', `/api/admin/restaurants/${id}/features`, undefined, mid)).body;
      expect(feats.addons.map((a: { addonKey: string }) => a.addonKey)).toContain('bar');
      const after = (await call('GET', `/api/admin/restaurants/${id}/invoices/preview?months=1`, undefined, mid)).body;
      expect(after.lines.map((l: { description: string }) => l.description)).toEqual([expect.stringMatching(/^Plan /)]);
    } finally {
      await call('PUT', '/api/admin/prices', { itemKey: 'bar', monthlyPaise: 0, reason: 'Back to 0 after the test' });
    }
  });

  it('nothing to invoice at price 0; a level upgrade mid-cycle charges the difference pro rata', async () => {
    const start = new Date('2027-04-01T06:00:00Z');
    const { id, plan } = await restaurant(50000);
    await paidMonth(id, start);
    const mid = new Date(start.getTime() + 20 * DAY);
    // Levels are priced per restaurant here so the list stays at 0 for every other test.
    for (const [lv, p] of [['level_2', 20000], ['level_5', 80000]] as const) {
      expect((await call('POST', `/api/admin/restaurants/${id}/prices`, { itemKey: lv, monthlyPaise: p, reason: 'Test price', effectiveFrom: start.toISOString().slice(0, 10) }, start)).status).toBe(201);
    }
    expect((await call('PATCH', `/api/admin/restaurants/${id}/level`, { level: 2 }, start)).status).toBe(200);
    expect((await call('PATCH', `/api/admin/restaurants/${id}/level`, { level: 5 }, mid)).status).toBe(200);
    const pending = (await call('GET', `/api/admin/restaurants/${id}/prices`, undefined, mid)).body.pending;
    expect(pending).toEqual([
      { description: 'Level Counter (upgrade), pro rata for 30 days', amountPaise: 20000 },
      { description: 'Level Automated (upgrade), pro rata for 10 days', amountPaise: 20000 }, // (80000 - 20000) / 30 * 10
    ]);
    const free = await restaurant(0);
    expect((await call('POST', `/api/admin/restaurants/${free.id}/invoices`, { months: 1 })).body.error).toEqual({ code: 'free_plan', message: 'This plan is free. There is nothing to invoice.' });
    expect(plan).toBeTruthy();
  });

  it('price changes in the cloud never stop the Windows app: offline it keeps billing at menu prices', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tableos-price-'));
    const db = openSqlite(join(dataDir, 'tableos.db'));
    migrateSqlite(db);
    ensureSyncTriggers(db);
    await seedOutletSqlite(db, 'DEMO');
    const terminalId = '00000000-0000-4000-8000-000000000009';
    db.prepare(`INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash) VALUES (?, ?, ?, 'hub', 'Billing PC', ?)`).run(terminalId, ids.restaurant('DEMO'), ids.outlet('DEMO'), tokenHash('price-test'));
    db.prepare('UPDATE outlets SET hub_terminal_id = ? WHERE id = ?').run(terminalId, ids.outlet('DEMO'));
    for (const [k, v] of [['server_url', 'http://127.0.0.1:1'], ['token', 'price-test'], ['terminal_id', terminalId], ['restaurant_id', ids.restaurant('DEMO')], ['outlet_id', ids.outlet('DEMO')], ['pairing_code', '434343']] as const) setMeta(db, k, v);
    db.close();
    const hub = await createHub({ dataDir, mode: 'existing', serverUrl: 'http://127.0.0.1:1', port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    try {
      // While the hub is offline, TableOS changes the restaurant's prices and adds a pack.
      const demo = ids.restaurant('DEMO');
      expect((await call('POST', `/api/admin/restaurants/${demo}/plan`, { planId: 'chain' })).status).toBe(200);
      expect((await call('POST', `/api/admin/restaurants/${demo}/prices`, { itemKey: 'chain', monthlyPaise: 450000, reason: 'Offline test' })).status).toBe(201);
      expect((await call('POST', `/api/admin/restaurants/${demo}/addons`, { addonKey: 'outlet' })).status).toBe(201);
      const pc = createClient(hub.url);
      const k = { 'x-tableos-local-key': hub.localKey };
      expect((await pc.post('/api/pos/switch-user', { pin: '1111' }, k)).status).toBe(200);
      const t = (await pc.get('/api/tables', k)).body.tables.find((x: { label: string }) => x.label === 'T7');
      const item = (await pc.get('/api/menu', k)).body.categories.flatMap((c: { items: unknown[] }) => c.items).find((i: { name: string }) => i.name === 'Paneer Tikka');
      expect((await pc.post(`/api/tables/${t.id}/items`, { menuItemId: item.id }, k)).status).toBe(201);
      const bill = await pc.post(`/api/tables/${t.id}/bill`, {}, k);
      expect(bill.status, bill.text).toBe(201);
      expect((await pc.post(`/api/bills/${bill.body.bill.id}/payments`, { method: 'cash' }, k)).status).toBe(201);
      // The cloud invoice uses the new price; the hub never needed it.
      const pv = (await call('GET', `/api/admin/restaurants/${demo}/invoices/preview?months=1`, undefined)).body;
      expect(pv.lines.some((l: { amountPaise: number }) => l.amountPaise === 450000)).toBe(true);
    } finally {
      await hub.stop();
      await call('DELETE', `/api/admin/restaurants/${ids.restaurant('DEMO')}/addons/outlet?now=1`, undefined);
    }
  });
});
