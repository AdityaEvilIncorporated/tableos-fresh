import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenHash } from '../api/middleware/pos.ts';
import { createClock, type Clock } from '../core/clock.ts';
import { signText, signingKey } from '../core/feature-signing.ts';
import { ids } from '../db/seed-data.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../db/sqlite.ts';
import { BASIC_BANNER, RENEW_MESSAGE, type EntitlementPayload } from '../shared/entitlements.ts';
import { FEATURES, levelFeatures, resolveFeatures } from '../shared/features.ts';
import { createClient } from '../testing/harness.ts';
import { storeEntitlements } from './entitlements.ts';
import { createHub, type Hub } from './hub.ts';
import { ensureSyncTriggers, getMeta, setMeta } from './store.ts';

/**
 * The Windows app's feature snapshot with no cloud at all (spec section 5): a signed snapshot for the largest setup
 * (Automated level with every pack), honoured offline for 14 days on the cloud's timeline, then Basic with a banner.
 * Needs no PostgreSQL, so it also runs on the windows-latest CI job.
 */
const DEAD = 'http://127.0.0.1:1';
const DAY = 86_400_000;
const T0 = Date.parse('2027-01-10T06:00:00Z');
const MAX = { level: 5, addons: ['cafe', 'outlet', 'bar'], overrides: { offline_windows_app: true, email_summary: true, photo_menu_import: true } };

function signed(over: Partial<EntitlementPayload> = {}, settings: Record<string, boolean> = {}) {
  const resolved = resolveFeatures({ level: MAX.level, grandfathered: false, addons: MAX.addons, overrides: MAX.overrides, settings, killed: {} });
  const payload: EntitlementPayload = {
    v: 1, restaurantId: ids.restaurant('DEMO'), outletId: ids.outlet('DEMO'), terminalId: '00000000-0000-4000-8000-000000000001',
    version: 7, issuedAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 14 * DAY).toISOString(),
    level: 5, businessType: 'fine_dine', addons: MAX.addons, planState: 'active', killed: [],
    features: Object.fromEntries(FEATURES.map((f) => [f.key, { on: resolved[f.key].on, reason: resolved[f.key].reason }])),
    limits: { outlets: null, staff: null, tills: null },
    ...over,
  };
  const text = JSON.stringify(payload);
  return { payload: text, signature: signText(text), publicKey: signingKey().publicKey, keyId: signingKey().keyId };
}

/** A DEMO hub database with a snapshot that arrived at `receivedAt` on this PC's clock. */
async function preparedDataDir(receivedAt: Date, sig = signed()) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tableos-ent-'));
  const db = openSqlite(join(dataDir, 'tableos.db'));
  migrateSqlite(db);
  ensureSyncTriggers(db);
  await seedOutletSqlite(db, 'DEMO');
  const terminalId = '00000000-0000-4000-8000-000000000001';
  db.prepare(`INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash) VALUES (?, ?, ?, 'hub', 'Billing PC', ?)`).run(
    terminalId, ids.restaurant('DEMO'), ids.outlet('DEMO'), tokenHash('offline-test'),
  );
  db.prepare('UPDATE outlets SET hub_terminal_id = ? WHERE id = ?').run(terminalId, ids.outlet('DEMO'));
  for (const [k, v] of [['server_url', DEAD], ['token', 'offline-test'], ['terminal_id', terminalId], ['restaurant_id', ids.restaurant('DEMO')], ['outlet_id', ids.outlet('DEMO')], ['pairing_code', '424242']] as const) {
    setMeta(db, k, v);
  }
  expect(storeEntitlements(db, sig, receivedAt)).toBe(true);
  db.close();
  return dataDir;
}

describe('Windows app feature snapshot, offline', () => {
  const open: Hub[] = [];
  afterEach(async () => {
    for (const h of open.splice(0)) await h.stop().catch(() => {});
  });
  async function start(dataDir: string, clock: Clock) {
    const h = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000, clock });
    open.push(h);
    await h.sync(); // fails at once: the PC is offline
    return h;
  }
  function pc(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k) };
  }
  const features = async (api: ReturnType<typeof pc>) => {
    const r = (await api.get('/api/features')).body;
    return { ...r, on: new Set((r.features as { key: string; on: boolean }[]).filter((f) => f.on).map((f) => f.key)), by: Object.fromEntries((r.features as { key: string }[]).map((f) => [f.key, f])) };
  };

  it('honours the Automated level with every pack for 14 days, even with the PC clock hours wrong, then falls back to Basic', async () => {
    // This PC's clock is 6 hours behind the cloud when the snapshot arrives.
    const clock = createClock(T0 - 6 * 3600_000);
    const h = await start(await preparedDataDir(clock.now()), clock);
    const api = pc(h);
    expect((await api.post('/api/pos/switch-user', { pin: '2222' })).status).toBe(200);

    let f = await features(api);
    expect(f.source).toBe('hub');
    expect(f.snapshot).toMatchObject({ state: 'valid', level: 5, daysLeft: 14 });
    expect(f.banner).toBeNull();
    for (const k of ['tables_move_and_merge', 'kitchen_screen_and_stations', 'discounts_with_pin', 'cash_shifts', 'full_reports', 'multiple_outlets', 'staff_roles', 'network_printer']) expect(f.on.has(k)).toBe(true);
    // Guest QR ordering needs the internet: off while this PC is offline, with the reason.
    expect(f.by.qr_menu_and_ordering).toMatchObject({ on: false, reason: 'needs_internet' });
    expect(f.by.qr_menu_and_ordering.message).toBe('QR menu and ordering needs the internet. It works again when this PC is back online.');

    // A full shift at the top level: shift, order with a note, discount, card payment.
    expect((await api.post('/api/shifts/open', { openingCash: 50000 })).status).toBe(201);
    const items = (await api.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string }[];
    const tikka = items.find((i) => i.name === 'Paneer Tikka')!;
    const tables = (await api.get('/api/tables')).body.tables as { id: string; label: string }[];
    const [t1, t2, t3] = ['T1', 'T2', 'T3'].map((l) => tables.find((t) => t.label === l)!);
    expect((await api.post(`/api/tables/${t1.id}/items`, { menuItemId: tikka.id, note: 'less spicy' })).status).toBe(201);
    const b1 = (await api.post(`/api/tables/${t1.id}/bill`, { discount: { type: 'percent', value: 10 }, approverPin: '2222' })).body.bill;
    expect(b1.discount).toBeGreaterThan(0);
    expect((await api.post(`/api/bills/${b1.id}/payments`, { method: 'card' })).status).toBe(201);

    // 13 days later: still on, with a warning to reconnect.
    clock.set(T0 - 6 * 3600_000 + 13 * DAY);
    f = await features(api);
    expect(f.snapshot).toMatchObject({ state: 'valid', daysLeft: 1 });
    expect(f.banner).toEqual({ kind: 'warning', text: 'This PC has not reached TableOS for a while. Connect it to the internet within 1 day to keep all your features.' });
    // Leave work open across the expiry: an issued bill and an order with a note.
    expect((await api.post(`/api/tables/${t2.id}/items`, { menuItemId: tikka.id })).status).toBe(201);
    const open2 = (await api.post(`/api/tables/${t2.id}/bill`, {})).body.bill;
    expect((await api.post(`/api/tables/${t3.id}/items`, { menuItemId: tikka.id })).status).toBe(201);

    // 14 days and ten minutes after it arrived: Basic, with the banner. The PC clock still shows less than the
    // cloud's expiry time (it runs 6 hours behind), which must not matter.
    clock.set(T0 - 6 * 3600_000 + 14 * DAY + 10 * 60_000);
    f = await features(api);
    expect(f.snapshot).toMatchObject({ state: 'expired', level: 1 });
    expect(f.banner).toEqual({ kind: 'error', text: BASIC_BANNER });
    expect(BASIC_BANNER.startsWith(RENEW_MESSAGE)).toBe(true);
    expect([...f.on].sort()).toEqual(levelFeatures(1).filter((k) => FEATURES.find((x) => x.key === k)!.offline !== 'needs_internet').sort());
    expect(f.by.cash_shifts).toMatchObject({ on: false, reason: 'offline_expired' });
    expect(f.by.cash_shifts.message).toBe('Cash shifts is paused until this PC reconnects to the internet to renew your features.');
    expect((await h.syncStatus())).toMatch(/^Offline/);
    const status = (await api.get('/api/hub/status')).body;
    expect(status.features.banner.text).toBe(BASIC_BANNER);

    // Starting things above Basic is refused with the plain reason...
    const moved = await api.post(`/api/tables/${t3.id}/move`, { toTableId: tables.find((t) => t.label === 'T4')!.id });
    expect(moved.status).toBe(403);
    expect(moved.body.error.code).toBe('feature_off');
    const disc = await api.post(`/api/tables/${t3.id}/bill`, { discount: { type: 'percent', value: 5 }, approverPin: '2222' });
    expect(disc.status).toBe(403);
    // ...but what was open is finished: the open bill is paid (card is Basic), the other table is billed and paid,
    // a refund still works, and the shift closes.
    expect((await api.post(`/api/bills/${open2.id}/payments`, { method: 'card' })).status).toBe(201);
    const b3 = (await api.post(`/api/tables/${t3.id}/bill`, {})).body.bill;
    expect((await api.post(`/api/bills/${b3.id}/payments`, { method: 'cash' })).status).toBe(201);
    expect((await api.post(`/api/bills/${b1.id}/refund`, { amount: 100, method: 'cash', reason: 'Cold food', approverPin: '2222' })).status).toBe(201);
    const close = await api.post('/api/shifts/close', { countedCash: 50000 + b3.total - 100 });
    expect(close.status).toBe(200);
    // A new shift needs Cash shifts, which is above Basic.
    expect((await api.post('/api/shifts/open', { openingCash: 0 })).body.error.code).toBe('feature_off');

    // Winding the PC clock back to when the snapshot arrived does not bring the features back.
    clock.set(T0 - 6 * 3600_000 + DAY);
    f = await features(api);
    expect(f.snapshot.state).toBe('expired');
  });

  it('keeps the clock high-water mark across restarts, and a switched-off Basic feature stays off after expiry', async () => {
    const clock = createClock(T0);
    const dataDir = await preparedDataDir(clock.now(), signed({}, { order_notes: false }));
    let h = await start(dataDir, clock);
    let api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '2222' });
    expect((await features(api)).by.order_notes).toMatchObject({ on: false, reason: 'switched_off' });
    clock.set(T0 + 20 * DAY);
    expect((await features(api)).snapshot.state).toBe('expired');
    await h.stop();
    open.splice(0);
    // The PC is switched off, its clock set back a month, and switched on again.
    clock.set(T0 - 30 * DAY);
    h = await start(dataDir, clock);
    api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '2222' });
    const f = await features(api);
    expect(f.snapshot.state).toBe('expired');
    expect(f.by.order_notes).toMatchObject({ on: false, reason: 'switched_off' });
    expect(f.by.menu_and_order_taking.on).toBe(true);
  });

  it('refuses an edited snapshot or one for another outlet, and falls back to Basic', async () => {
    const clock = createClock(T0);
    const dataDir = await preparedDataDir(clock.now());
    const db = openSqlite(join(dataDir, 'tableos.db'));
    const sig = JSON.parse(getMeta(db, 'entitlements')!);
    // Someone edits the stored snapshot to switch on a feature the restaurant does not have.
    setMeta(db, 'entitlements', JSON.stringify({ ...sig, payload: sig.payload.replace('"expiresAt":"2027-01-24', '"expiresAt":"2099-01-24') }));
    // A snapshot for another outlet is never stored.
    expect(storeEntitlements(db, signed({ outletId: ids.outlet('TWO') }), clock.now())).toBe(false);
    db.close();
    const h = await start(dataDir, clock);
    const api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '2222' });
    const f = await features(api);
    expect(f.snapshot.state).toBe('invalid');
    expect(f.banner.text).toBe(BASIC_BANNER);
    expect(f.on.has('menu_and_order_taking')).toBe(true);
    expect(f.on.has('cash_shifts')).toBe(false);
  });
});
