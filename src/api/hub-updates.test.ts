import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { verifyText } from '../core/feature-signing.ts';
import { getOwnerPool } from '../db/pg.ts';
import { MAX_KEY, MAX_OWNER, seedMax } from '../db/max-demo.ts';
import { ADMIN_TOTP_BASE32, ids } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { issueEntitlements } from '../services/entitlements.ts';
import { bucketOf, reaches } from '../services/hub-updates.ts';
import type { EntitlementPayload } from '../shared/entitlements.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

/**
 * Staged rollout of Windows app updates (Wave 0 task 0.6), on the max features restaurant (Grand Pavilion, level 5,
 * every pack): super admins offer a version to a share of restaurants, pause it, or move a restaurant early or on hold;
 * the answer reaches the Windows app inside its signed feature snapshot.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const V1 = '9.1.0';
const V2 = '9.2.0';

describe('bucketing', () => {
  it('is stable per restaurant and version, and a larger share keeps the smaller one in', () => {
    const rids = Array.from({ length: 2000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const at = (p: number) => new Set(rids.filter((r) => reaches({ version: V1, percent: p, paused: false }, r, 'standard')));
    const ten = at(10);
    const fifty = at(50);
    expect(ten.size).toBeGreaterThan(140);
    expect(ten.size).toBeLessThan(260);
    expect(fifty.size).toBeGreaterThan(900);
    expect(fifty.size).toBeLessThan(1100);
    for (const r of ten) expect(fifty.has(r)).toBe(true);
    expect(at(0).size).toBe(0);
    expect(at(100).size).toBe(2000);
    expect(bucketOf(rids[0], V1)).toBe(bucketOf(rids[0], V1));
    expect(reaches({ version: V1, percent: 0, paused: false }, rids[0], 'early')).toBe(true);
    expect(reaches({ version: V1, percent: 100, paused: false }, rids[0], 'hold')).toBe(false);
    expect(reaches({ version: V1, percent: 100, paused: true }, rids[0], 'early')).toBe(false);
  });
});

describe.skipIf(!hasDb)('Windows app updates: staged rollout', () => {
  let s: TestServer;
  let admin: TestClient;
  let terminalId = '';
  const rid = ids.restaurant(MAX_KEY);
  const hub = () => ({ restaurantId: rid, outletId: ids.outlet(MAX_KEY), terminalId });

  async function adminAs(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }
  const upTo = async () => {
    const signed = await issueEntitlements(getOwnerPool(), hub(), new Date());
    expect(verifyText(signed.payload, signed.signature, signed.publicKey)).toBe(true);
    return (JSON.parse(signed.payload) as EntitlementPayload).updates?.upTo;
  };
  const clean = () => Promise.all([
    getOwnerPool().query(`DELETE FROM hub_update_rollouts WHERE version LIKE '9.%'`),
    getOwnerPool().query(`DELETE FROM hub_update_rings WHERE restaurant_id = $1`, [rid]),
  ]);

  beforeAll(async () => {
    await seed();
    await seedMax();
    await clean();
    s = await startTestServer();
    admin = await adminAs('admin@tableos.test', 'demo-admin-pass');
    // Connect a Windows app at the max features outlet.
    const r = await createClient(s.url).post('/api/hub/register', { email: MAX_OWNER.email, password: MAX_OWNER.password, outletCode: MAX_KEY, name: 'Billing PC' });
    expect(r.status, r.text).toBe(201);
    terminalId = r.body.terminalId;
    expect((JSON.parse(r.body.snapshot.entitlements.payload) as EntitlementPayload).updates).toEqual({ upTo: null });
  }, 60_000);
  afterAll(async () => {
    await clean();
    await s.close();
  });

  it('only super admins change rollouts, with plain checks', async () => {
    const support = await adminAs('support@tableos.test', 'demo-support-pass');
    expect((await support.put(`/api/admin/hub-updates/${V1}`, { percent: 10, paused: false })).status).toBe(403);
    expect((await support.get('/api/admin/hub-updates')).status).toBe(200);
    resetAdminLimits();
    const bad = await admin.put('/api/admin/hub-updates/latest', { percent: 120, paused: 'no' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toEqual({
      version: 'Write the version as released, for example 1.1.0.', percent: 'Use a whole number from 0 to 100.', paused: 'Choose running or paused.',
    });
  });

  it('reaches the restaurant in its share, early, on hold, or paused, inside the signed snapshot', async () => {
    const started = new Date(Date.now() - 1000);
    resetAdminLimits();
    const zero = await admin.put(`/api/admin/hub-updates/${V1}`, { percent: 0, paused: false, note: 'Pilot' });
    expect(zero.status, zero.text).toBe(200);
    expect(zero.body.message).toBe(`Version ${V1} is offered to 0% of restaurants. Windows apps pick it up at their next sync.`);
    expect(await upTo()).toBeNull();

    // Early ring: every rollout that is not paused, even at 0 per cent.
    expect((await admin.put(`/api/admin/restaurants/${rid}/update-ring`, { ring: 'early' })).body.error.fields.reason).toBeTruthy();
    expect((await admin.put(`/api/admin/restaurants/${rid}/update-ring`, { ring: 'early', reason: 'Pilot restaurant' })).status).toBe(200);
    expect(await upTo()).toBe(V1);

    // Hold: none, even at 100 per cent.
    expect((await admin.put(`/api/admin/restaurants/${rid}/update-ring`, { ring: 'hold', reason: 'Wedding season' })).status).toBe(200);
    expect((await admin.put(`/api/admin/hub-updates/${V1}`, { percent: 100, paused: false })).status).toBe(200);
    expect(await upTo()).toBeNull();

    // Standard at 100: in. A newer version at 0 does not move it past V1.
    expect((await admin.put(`/api/admin/restaurants/${rid}/update-ring`, { ring: 'standard' })).status).toBe(200);
    expect(await upTo()).toBe(V1);
    resetAdminLimits();
    expect((await admin.put(`/api/admin/hub-updates/${V2}`, { percent: 0, paused: false })).status).toBe(200);
    expect(await upTo()).toBe(V1);
    // Inside the share or not, by its bucket.
    expect((await admin.put(`/api/admin/hub-updates/${V2}`, { percent: bucketOf(rid, V2) + 1, paused: false })).status).toBe(200);
    expect(await upTo()).toBe(V2);
    expect((await admin.put(`/api/admin/hub-updates/${V2}`, { percent: bucketOf(rid, V2), paused: false })).status).toBe(200);
    expect(await upTo()).toBe(V1);

    // Paused: as if not released.
    resetAdminLimits();
    expect((await admin.put(`/api/admin/hub-updates/${V1}`, { percent: 100, paused: true, note: 'Printer bug' })).body.message).toBe(`Version ${V1} is paused.`);
    expect(await upTo()).toBeNull();

    const view = (await admin.get('/api/admin/hub-updates')).body;
    expect(view.rollouts.filter((r: { version: string }) => r.version.startsWith('9.')).map((r: { version: string; paused: boolean }) => [r.version, r.paused])).toEqual([[V2, false], [V1, true]]);
    expect(view.rings.find((r: { restaurantId: string }) => r.restaurantId === rid)).toBeUndefined();
    expect(Array.isArray(view.apps)).toBe(true);

    expect((await admin.del(`/api/admin/hub-updates/${V2}`)).status).toBe(200);
    expect((await admin.del(`/api/admin/hub-updates/${V2}`)).status).toBe(404);

    const audit = await getOwnerPool().query(`SELECT action, summary FROM admin_audit_log WHERE action LIKE 'hub_update.%' AND (target LIKE '%9.%' OR target_restaurant_id = $1) AND created_at >= $2 ORDER BY created_at`, [rid, started]);
    expect(audit.rows.map((r) => r.action)).toEqual([
      'hub_update.rollout', 'hub_update.ring', 'hub_update.ring', 'hub_update.rollout', 'hub_update.ring', 'hub_update.rollout', 'hub_update.rollout',
      'hub_update.rollout', 'hub_update.rollout', 'hub_update.rollout_removed',
    ]);
    expect(audit.rows[1].summary).toBe('Grand Pavilion gets Windows app updates early.');
  });
});
