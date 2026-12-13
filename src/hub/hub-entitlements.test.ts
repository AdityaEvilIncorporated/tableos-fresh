import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetAdminLimits } from '../api/routes/admin.ts';
import { resetSignInLimits } from '../api/routes/auth.ts';
import { verifyText } from '../core/feature-signing.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { openSqlite } from '../db/sqlite.ts';
import type { EntitlementPayload, SignedEntitlements } from '../shared/entitlements.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { createHub, type Hub } from './hub.ts';
import { getMeta } from './store.ts';

/**
 * The signed feature snapshot between the cloud and the Windows app (spec section 5), built for the largest setup
 * first: an Automated (level 5) restaurant with the Cafe, Outlet and Bar packs. Connect and restore carry it, every
 * sync renews it, a switch-off reaches the PC at its next sync, and a bill the PC accepted offline is never refused.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-ent-'));
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const DEAD = 'http://127.0.0.1:1';

describe.skipIf(!hasDb)('Windows app feature snapshot', () => {
  let cloud: TestServer;
  let admin: TestClient;
  const hubs: Hub[] = [];
  let R: { id: string; outletId: string; email: string; password: string };

  async function hub(mode: 'connect' | 'restore' | 'existing', dataDir = dir(), serverUrl = cloud.url) {
    const h = await createHub({ dataDir, mode, serverUrl, email: R.email, password: R.password, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(h);
    return h;
  }
  function pc(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k) };
  }
  const features = async (api: ReturnType<typeof pc>) => {
    const r = (await api.get('/api/features')).body;
    return { ...r, by: Object.fromEntries((r.features as { key: string }[]).map((f) => [f.key, f])) as unknown as Record<string, { on: boolean; reason: string | null; message?: string }> };
  };
  const as = async <T>(fn: () => Promise<T>) => {
    resetAdminLimits();
    return fn();
  };
  const toggle = (featureKey: string, enabled: boolean) =>
    as(async () => expect((await admin.put(`/api/admin/restaurants/${R.id}/features/switch`, { featureKey, enabled })).status).toBe(200));

  beforeAll(async () => {
    await seed();
    cloud = await startTestServer();
    resetSignInLimits();
    resetAdminLimits();
    admin = createClient(cloud.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const c = rnd(4);
    const email = `hubent-${c.toLowerCase()}@example.test`;
    const r = await admin.post('/api/admin/restaurants', { name: `Max ${c} Bistro`, ownerEmail: email, city: 'Pune', planId: 'chain', templateKey: 'cafe' });
    expect(r.status, r.text).toBe(201);
    const owner = createClient(cloud.url);
    const password = 'hub-ent-owner-pass-1';
    expect((await owner.post(`/api/invites/${r.body.inviteLink.split('/').pop()}/accept`, { password, confirmPassword: password, pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    const outletId = (await owner.get('/api/me')).body.outlet.id as string;
    R = { id: r.body.restaurant.id, outletId, email, password };
    // The largest setup: Automated level, every pack.
    await as(async () => expect((await admin.request('PATCH', `/api/admin/restaurants/${R.id}/level`, { level: 5, businessType: 'cafe' })).status).toBe(200));
    for (const addonKey of ['cafe', 'outlet', 'bar']) await as(async () => expect((await admin.post(`/api/admin/restaurants/${R.id}/addons`, { addonKey })).status).toBe(201));
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('connect needs the Windows app feature; then the snapshot is signed, stored and honoured', async () => {
    // Level 5 does not include the Windows app (optional, sold separately).
    await expect(hub('connect')).rejects.toThrow('Offline Windows app is not part of your plan. Ask TableOS support to add it.');
    for (const featureKey of ['offline_windows_app', 'email_summary']) {
      await as(async () => expect((await admin.post(`/api/admin/restaurants/${R.id}/features/overrides`, { featureKey, enabled: true, reason: 'Max features test' })).status).toBe(201));
    }
    const dataDir = dir();
    const h = await hub('connect', dataDir);
    await h.sync();
    const api = pc(h);
    expect((await api.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    const f = await features(api);
    expect(f.source).toBe('hub');
    expect(f.snapshot).toMatchObject({ state: 'valid', level: 5, daysLeft: 14 });
    for (const k of ['tables_move_and_merge', 'kitchen_screen_and_stations', 'discounts_with_pin', 'cash_shifts', 'full_reports', 'multiple_outlets', 'qr_menu_and_ordering', 'offline_windows_app']) {
      expect(f.by[k].on, k).toBe(true);
    }

    // What the PC holds is exactly what the cloud signed and recorded.
    const db = openSqlite(join(dataDir, 'tableos.db'));
    const held = JSON.parse(getMeta(db, 'entitlements')!) as SignedEntitlements;
    db.close();
    expect(verifyText(held.payload, held.signature, held.publicKey)).toBe(true);
    const p = JSON.parse(held.payload) as EntitlementPayload;
    expect(p).toMatchObject({ restaurantId: R.id, outletId: R.outletId, level: 5, addons: expect.arrayContaining(['bar', 'cafe', 'outlet']) });
    expect(Date.parse(p.expiresAt) - Date.parse(p.issuedAt)).toBe(14 * 86_400_000);
    const rows = await getOwnerPool().query(`SELECT payload_text, signature, key_id FROM feature_snapshots WHERE outlet_id = $1 ORDER BY issued_at DESC`, [R.outletId]);
    expect(rows.rows[0].signature).toBe(held.signature);
    expect(rows.rows[0].payload_text).toBe(held.payload);
    // Nothing changed: the next syncs send the same snapshot instead of signing a new one each time.
    const before = rows.rowCount;
    await h.sync();
    await h.sync();
    expect((await getOwnerPool().query(`SELECT count(*)::int AS n FROM feature_snapshots WHERE outlet_id = $1`, [R.outletId])).rows[0].n).toBe(before);
  });

  it('a switch-off reaches the PC at its next sync; a bill accepted offline still syncs after a switch-off', async () => {
    const h = hubs.at(-1)!;
    const dataDir = h.dataDir;
    let api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '8642' });
    await toggle('discounts_with_pin', false);
    await h.sync();
    let f = await features(api);
    expect(f.by.discounts_with_pin).toMatchObject({ on: false, reason: 'switched_off' });
    const tables = (await api.get('/api/tables')).body.tables as { id: string }[];
    const item = (await api.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items)[0] as { id: string };
    expect((await api.post('/api/shifts/open', { openingCash: 0 })).status).toBe(201);
    expect((await api.post(`/api/tables/${tables[0].id}/items`, { menuItemId: item.id })).status).toBe(201);
    const refused = await api.post(`/api/tables/${tables[0].id}/bill`, { discount: { type: 'percent', value: 10 }, approverPin: '8642' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toEqual({ code: 'feature_off', message: 'Discounts with PIN is not switched on for this outlet. Ask TableOS support to turn it on.' });

    // Back on; then the PC loses the internet and takes a discounted bill paid by card.
    await toggle('discounts_with_pin', true);
    await h.sync();
    await h.stop();
    hubs.pop();
    const off = await hub('existing', dataDir, DEAD);
    await off.sync();
    api = pc(off);
    await api.post('/api/pos/switch-user', { pin: '8642' });
    f = await features(api);
    expect(f.by.discounts_with_pin.on).toBe(true);
    expect(f.by.qr_menu_and_ordering).toMatchObject({ on: false, reason: 'needs_internet' });
    const bill = (await api.post(`/api/tables/${tables[0].id}/bill`, { discount: { type: 'percent', value: 10 }, approverPin: '8642' })).body.bill;
    expect(bill.discount).toBeGreaterThan(0);
    expect((await api.post(`/api/bills/${bill.id}/payments`, { method: 'card' })).status).toBe(201);
    // Meanwhile TableOS switches discounts and card payments off.
    await toggle('discounts_with_pin', false);
    await toggle('card_payment_record', false);
    await off.stop();
    hubs.pop();

    const on = await hub('existing', dataDir);
    await on.sync();
    // Applied as made, and noted in the outlet's activity log.
    const b = await getOwnerPool().query(`SELECT discount_paise, status FROM bills WHERE id = $1`, [bill.id]);
    expect(b.rows[0]).toMatchObject({ discount_paise: bill.discount, status: 'paid' });
    const log = await getOwnerPool().query(
      `SELECT details FROM audit_log WHERE outlet_id = $1 AND action = 'feature.applied_after_off' ORDER BY created_at`, [R.outletId],
    );
    expect(log.rows.map((r) => r.details.featureKey).sort()).toEqual(['card_payment_record', 'discounts_with_pin']);
    expect(log.rows.find((r) => r.details.featureKey === 'discounts_with_pin').details.summary)
      .toBe('A bill made on the Windows app while it was offline used Discounts with PIN, which is off now. Kept as made.');
    // Sent again (a retry), nothing new is noted.
    await on.resendLastBatch();
    expect((await getOwnerPool().query(`SELECT count(*)::int AS n FROM audit_log WHERE outlet_id = $1 AND action = 'feature.applied_after_off'`, [R.outletId])).rows[0].n).toBe(2);
    // And the PC now has the switch-offs.
    api = pc(on);
    await api.post('/api/pos/switch-user', { pin: '8642' });
    f = await features(api);
    expect(f.by.discounts_with_pin).toMatchObject({ on: false, reason: 'switched_off' });
    expect(f.by.card_payment_record).toMatchObject({ on: false, reason: 'switched_off' });
    expect((await api.post('/api/shifts/close', { countedCash: 0 })).status).toBe(200);
  });

  it('restore on a new PC carries the snapshot; a PC that never had one keeps every feature until its first sync', async () => {
    await toggle('discounts_with_pin', true);
    await toggle('card_payment_record', true);
    const dataDir = dir();
    const h = await hub('restore', dataDir);
    const api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '8642' });
    const f = await features(api);
    expect(f.snapshot).toMatchObject({ state: 'valid', level: 5 });
    expect(f.by.discounts_with_pin.on).toBe(true);
    await h.stop();
    hubs.pop();

    // An app connected before snapshots existed (no snapshot stored yet) runs as before until it syncs.
    const db = openSqlite(join(dataDir, 'tableos.db'));
    for (const k of ['entitlements', 'entitlements_received_at', 'entitlements_seen'] as const) db.prepare('DELETE FROM hub_meta WHERE key = ?').run(k);
    db.close();
    const legacy = await hub('existing', dataDir, DEAD);
    await legacy.sync();
    let api2 = pc(legacy);
    await api2.post('/api/pos/switch-user', { pin: '8642' });
    expect((await features(api2)).snapshot).toMatchObject({ state: 'legacy' });
    await legacy.stop();
    hubs.pop();
    const synced = await hub('existing', dataDir);
    await synced.sync();
    api2 = pc(synced);
    await api2.post('/api/pos/switch-user', { pin: '8642' });
    expect((await features(api2)).snapshot).toMatchObject({ state: 'valid', level: 5 });
  });
});
