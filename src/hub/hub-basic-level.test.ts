import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenHash } from '../api/middleware/pos.ts';
import { createClock } from '../core/clock.ts';
import { signText, signingKey } from '../core/feature-signing.ts';
import { ids } from '../db/seed-data.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../db/sqlite.ts';
import type { EntitlementPayload } from '../shared/entitlements.ts';
import { counterSlotId } from '../shared/counter.ts';
import { FEATURES, resolveFeatures } from '../shared/features.ts';
import { createClient } from '../testing/harness.ts';
import { storeEntitlements } from './entitlements.ts';
import { createHub, type Hub } from './hub.ts';
import { ensureSyncTriggers, setMeta } from './store.ts';

/**
 * A full day at the Basic level on the Windows app with no internet (feature-switches-spec.md section 8, task 0.4):
 * tables, kitchen screen, shifts, printer and QR all off. Orders have numbers instead of tables, the kitchen ticket is on
 * screen only, the bill is shown on screen, cash and UPI are marked paid by hand and the daily sales add up.
 * Needs no PostgreSQL, so it also runs on the windows-latest CI job.
 */
const DEAD = 'http://127.0.0.1:1';
const DAY = 86_400_000;
const T0 = Date.parse('2027-01-12T06:30:00Z'); // 12:00 IST
const TERMINAL = '00000000-0000-4000-8000-000000000001';

function basicSnapshot() {
  const settings = { printed_bill: false };
  const resolved = resolveFeatures({ level: 1, grandfathered: false, addons: [], overrides: {}, settings, killed: {} });
  const payload: EntitlementPayload = {
    v: 1, restaurantId: ids.restaurant('DEMO'), outletId: ids.outlet('DEMO'), terminalId: TERMINAL,
    version: 3, issuedAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 14 * DAY).toISOString(),
    level: 1, businessType: 'dhaba', addons: [], planState: 'active', killed: [],
    features: Object.fromEntries(FEATURES.map((f) => [f.key, { on: resolved[f.key].on, reason: resolved[f.key].reason }])),
    limits: { outlets: null, staff: null, tills: null },
  };
  const text = JSON.stringify(payload);
  return { payload: text, signature: signText(text), publicKey: signingKey().publicKey, keyId: signingKey().keyId };
}

async function preparedDataDir() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tableos-basic-'));
  const db = openSqlite(join(dataDir, 'tableos.db'));
  migrateSqlite(db);
  ensureSyncTriggers(db);
  await seedOutletSqlite(db, 'DEMO');
  db.prepare(`INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash) VALUES (?, ?, ?, 'hub', 'Billing PC', ?)`).run(
    TERMINAL, ids.restaurant('DEMO'), ids.outlet('DEMO'), tokenHash('basic-test'),
  );
  db.prepare('UPDATE outlets SET hub_terminal_id = ? WHERE id = ?').run(TERMINAL, ids.outlet('DEMO'));
  for (const [k, v] of [['server_url', DEAD], ['token', 'basic-test'], ['terminal_id', TERMINAL], ['restaurant_id', ids.restaurant('DEMO')], ['outlet_id', ids.outlet('DEMO')], ['pairing_code', '424242']] as const) {
    setMeta(db, k, v);
  }
  expect(storeEntitlements(db, basicSnapshot(), new Date(T0))).toBe(true);
  db.close();
  return dataDir;
}

describe('Basic level on the Windows app, offline', () => {
  const open: Hub[] = [];
  afterEach(async () => {
    for (const h of open.splice(0)) await h.stop().catch(() => {});
  });

  it('a full day with tables, kitchen screen, shifts, printer and QR off: numbered orders, on-screen tickets and bills, cash and UPI, daily sales', async () => {
    const clock = createClock(T0);
    const h = await createHub({ dataDir: await preparedDataDir(), mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000, clock });
    open.push(h);
    await h.sync(); // fails at once: offline
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    const api = { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k) };
    expect((await api.post('/api/pos/switch-user', { pin: '2222' })).body.staff.name).toBe('Meera');

    // The Features tab shows why each bigger feature is off.
    const f = Object.fromEntries(((await api.get('/api/features')).body.features as { key: string; on: boolean; message?: string }[]).map((x) => [x.key, x]));
    for (const key of ['tables_move_and_merge', 'kitchen_screen_and_stations', 'cash_shifts', 'qr_menu_and_ordering', 'printed_kitchen_ticket']) {
      expect(f[key].on, key).toBe(false);
      expect(f[key].message, key).toMatch(/is not part of your plan|needs/);
    }
    expect(f.printed_bill).toMatchObject({ on: false, message: 'Printed bill is not switched on for this outlet. Ask TableOS support to turn it on.' });
    expect(f.menu_and_order_taking.on).toBe(true);

    // Every bigger feature refuses with the right code.
    expect((await api.post('/api/shifts/open', { openingCash: 0 })).body.error.code).toBe('plan_feature');
    expect((await api.get('/api/kds/board')).body.error.code).toBe('plan_feature');
    const table = (await api.get('/api/tables')).body.tables[0];
    const menu = (await api.get('/api/menu')).body.categories.flatMap((x: { items: unknown[] }) => x.items) as { id: string; name: string }[];
    const item = (name: string) => menu.find((i) => i.name === name)!.id;
    expect((await api.post(`/api/tables/${table.id}/items`, { menuItemId: item('Paneer Tikka'), qty: 1 })).body.error.code).toBe('plan_feature');
    expect((await api.get('/api/tables')).body.tables.every((t: { label: string }) => !t.label.startsWith('~'))).toBe(true);

    // Order 1: cash. Order 2: UPI. Order 3 started by mistake and cancelled.
    const jobsBefore = (await api.get('/api/print-jobs')).body.jobs.length;
    const paid: number[] = [];
    for (const [n, method] of [[1, 'cash'], [2, 'upi']] as const) {
      const o = await api.post('/api/counter-orders');
      expect(o.status, o.text).toBe(201);
      expect(o.body).toMatchObject({ orderNo: n, message: `Order #${n} started.` });
      const slot = o.body.table.id as string;
      expect(slot).toBe(counterSlotId(ids.outlet('DEMO'), 1)); // the same ids as the cloud's; a paid order frees its slot
      expect((await api.post(`/api/tables/${slot}/items`, { menuItemId: item('Paneer Tikka'), qty: 2 })).status).toBe(201);
      expect((await api.post(`/api/tables/${slot}/items`, { menuItemId: item('Fresh Lime Soda'), qty: 1 })).status).toBe(201);
      const sent = await api.post(`/api/tables/${slot}/send`);
      expect(sent.status, sent.text).toBe(200);
      const ticket = (await api.get(`/api/kitchen-tickets/${sent.body.ticket.id}`)).body.ticket;
      expect(ticket.table).toBe(`#${n}`);
      const bill = await api.post(`/api/tables/${slot}/bill`, {});
      expect(bill.status, bill.text).toBe(201);
      expect(bill.body.bill).toMatchObject({ table: `#${n}`, total: 63100 });
      const pay = await api.post(`/api/bills/${bill.body.bill.id}/payments`, method === 'cash' ? { method, received: 70000 } : { method, reference: 'UPI123456' });
      expect(pay.status, pay.text).toBe(201);
      paid.push(bill.body.bill.total);
      clock.set(clock.now().getTime() + 20 * 60_000);
    }
    const oops = await api.post('/api/counter-orders');
    expect(oops.body.orderNo).toBe(3);
    expect((await api.post(`/api/counter-orders/${oops.body.table.id}/cancel`)).body.message).toBe('Order #3 cancelled.');
    // Nothing printed: kitchen tickets and bills stay on screen.
    expect((await api.get('/api/print-jobs')).body.jobs.length).toBe(jobsBefore);

    const list = (await api.get('/api/counter-orders')).body;
    expect(list.live).toEqual([]);
    expect(list.paid.map((o: { orderNo: number }) => o.orderNo)).toEqual([2, 1]);
    const next = await api.post('/api/counter-orders');
    expect(next.body.orderNo).toBe(4); // numbers are never reused within the day

    const day = (await api.get('/api/reports/daily')).body;
    expect(day.totals).toMatchObject({ bills: 2, total: paid[0] + paid[1] });
    expect(day.paymentMix).toMatchObject({ cash: paid[0], upi: paid[1], card: 0 });
  });
});
