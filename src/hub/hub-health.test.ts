import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetAdminLimits } from '../api/routes/admin.ts';
import { resetSignInLimits } from '../api/routes/auth.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { seed, seedOutlet } from '../db/seed.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { REPLACED } from '../services/sync.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createHub, type Hub } from './hub.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-health-'));
const R = Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');
const CODE = `G${R}`;
const OWNER = { email: `hubhealth-${R.toLowerCase()}@test.test`, password: 'hub-owner-pass' };

describe.skipIf(!hasDb)('hub sync management (C6)', () => {
  let cloud: TestServer;
  let outletId: string;
  const hubs: Hub[] = [];

  async function hub(mode: 'connect' | 'restore' | 'existing', dataDir = dir(), serverUrl = cloud.url) {
    const h = await createHub({ dataDir, mode, serverUrl, ...OWNER, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(h);
    return h;
  }
  function local(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k) };
  }
  async function admin(email = 'admin@tableos.test', password = 'demo-admin-pass') {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(cloud.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }
  async function bill(h: Hub, method = 'cash') {
    const pc = local(h);
    expect((await pc.post('/api/pos/switch-user', { pin: '1212' })).status).toBe(200);
    const t = (await pc.get('/api/tables')).body.tables.find((x: { status: string }) => x.status === 'free');
    const coffee = (await pc.get('/api/menu')).body.categories[0].items[0];
    expect((await pc.post(`/api/tables/${t.id}/items`, { menuItemId: coffee.id })).status).toBe(201);
    const b = (await pc.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    return { pc, bill: b, pay: () => pc.post(`/api/bills/${b.id}/payments`, { method }) };
  }
  const myHub = async (a: ReturnType<typeof createClient>) =>
    ((await a.get('/api/admin/hubs')).body.hubs as { outletId: string }[]).find((x) => x.outletId === outletId) as Record<string, any>;

  beforeAll(async () => {
    await seed();
    const db = await getOwnerPool().connect();
    try {
      await seedOutlet(db, {
        key: CODE,
        restaurant: { name: 'Hub Health Cafe', address: '1 Test Road, Pune 411001', gstin: `27${R}AB1234C1Z${R[1]}`, fssai: '11112222333344' },
        outlet: { code: CODE, name: 'Hub Health Cafe' },
        owner: { ...OWNER, name: 'Hema', staffName: 'Hema', pin: '9090' },
        staff: [{ name: 'Kiran', role: 'cashier', pin: '1212' }],
        tables: [1, 2, 3, 4, 5].map((i) => ({ label: `G${i}`, seats: 2 })),
        categories: ['Drinks'],
        items: [{ name: 'Filter Coffee', category: 'Drinks', pricePaise: 10000, gstRate: 5 }],
        invitations: [],
      });
      outletId = (await db.query(`SELECT id FROM outlets WHERE code = $1`, [CODE])).rows[0].id;
    } finally {
      db.release();
    }
    cloud = await startTestServer();
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('the Windows app reports its version, queue, size and backup; admins see it; force resync is audited', async () => {
    const h = await hub('connect');
    await h.backupNow();
    await h.sync();
    const a = await admin();
    const row = await myHub(a);
    expect(row).toMatchObject({ outletCode: CODE, appVersion: '0.1.0', queueSize: 0, conflicts: 0, lagSeconds: 0 });
    expect(row.sqliteBytes).toBeGreaterThan(0);
    expect(row.lastBackupAt).not.toBeNull();
    expect(row.reasons, JSON.stringify(row)).toEqual([]);

    // Support admins may look but not force a resync.
    const sup = await admin('support@tableos.test', 'demo-support-pass');
    expect((await sup.get('/api/admin/hubs')).status).toBe(200);
    expect((await sup.post(`/api/admin/outlets/${outletId}/resync`, { hours: 2 })).status).toBe(403);
    expect((await a.post(`/api/admin/outlets/${outletId}/resync`, { hours: 999 })).status).toBe(422);

    const { pay } = await bill(h);
    expect((await pay()).status).toBe(201);
    await h.sync();
    const receipts = async () => Number((await getOwnerPool().query(`SELECT count(*) FROM sync_receipts WHERE terminal_id = $1`, [row.terminalId])).rows[0].count);
    const before = await receipts();
    const r = await a.post(`/api/admin/outlets/${outletId}/resync`, { hours: 2 });
    expect(r.status, r.text).toBe(200);
    expect(r.body.message).toContain(`The Windows app at ${CODE} sends the last 2 hours again`);
    expect((await myHub(a)).syncEpoch).toBe(row.syncEpoch + 1);
    await h.sync();
    // Everything was resent and ignored (already applied): no new receipts, nothing waiting.
    expect(await receipts()).toBe(before);
    expect(await h.syncStatus()).toBe('All changes synced');
    const audit = await getOwnerPool().query(`SELECT summary FROM admin_audit_log WHERE action = 'outlet.resync' ORDER BY created_at DESC LIMIT 1`);
    expect(audit.rows[0].summary).toBe(`Asked the Windows app at ${CODE} to send the last 2 hours again.`);
  });

  it('a hub row that replaces a newer cloud row is reported as a conflict', async () => {
    const dataDir = dir();
    const h = await hub('restore', dataDir);
    const { bill: b, pay } = await bill(h);
    await h.sync();
    await getOwnerPool().query(`UPDATE bills SET updated_at = now() + interval '1 hour' WHERE id = $1`, [b.id]);
    expect((await pay()).status).toBe(201);
    await h.sync();
    const a = await admin();
    const list = (await a.get(`/api/admin/sync-conflicts?outletId=${outletId}`)).body.conflicts;
    expect(list.find((c: { entityId: string }) => c.entityId === b.id)).toMatchObject({ kind: 'overwrote_newer', entity: 'bills', outletCode: CODE });
  });

  it('replacing a PC: the old PC hands its unsent bills to support, never into the outlet, and a conflict is resolved with a note', async () => {
    const dataDir = dir();
    const first = await hub('restore', dataDir);
    await first.sync();
    await first.stop();
    // The old PC bills while offline, then breaks.
    const off = await hub('existing', dataDir, 'http://127.0.0.1:1');
    const { bill: lost, pay } = await bill(off);
    expect((await pay()).status).toBe(201);
    await off.stop();

    // The owner restores the outlet on a new PC; it bills on.
    const next = await hub('restore');
    const { bill: fresh, pay: payFresh } = await bill(next);
    expect((await payFresh()).status).toBe(201);
    await next.sync();

    // The old PC comes back online once: it is told it was replaced and hands over what it never sent.
    const back = await hub('existing', dataDir, cloud.url);
    await back.sync();
    expect(await back.syncStatus()).toBe(REPLACED);
    const a = await admin();
    const owner = createClient(cloud.url);
    expect((await owner.post('/api/auth/sign-in/email', OWNER)).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Browser' })).status).toBe(201);
    expect((await owner.get(`/api/bills/${lost.id}`)).status).toBe(404);
    expect((await owner.get(`/api/bills/${fresh.id}`)).body.bill.status).toBe('paid');

    const list = (await a.get(`/api/admin/sync-conflicts?outletId=${outletId}`)).body.conflicts as { id: string; kind: string; entity: string; entityId: string }[];
    const orphan = list.find((c) => c.kind === 'replaced_pc' && c.entity === 'bills' && c.entityId === lost.id);
    expect(orphan).toBeTruthy();
    expect((await myHub(a)).conflicts).toBeGreaterThan(0);
    // A second hand-over sends nothing new.
    await back.sync();
    expect((await a.get(`/api/admin/sync-conflicts?outletId=${outletId}`)).body.conflicts.length).toBe(list.length);

    expect((await a.post(`/api/admin/sync-conflicts/${orphan!.id}/resolve`, {})).status).toBe(422);
    const done = await a.post(`/api/admin/sync-conflicts/${orphan!.id}/resolve`, { note: 'Owner re-entered the bill on the new PC' });
    expect(done.status, done.text).toBe(200);
    expect((await a.post(`/api/admin/sync-conflicts/${orphan!.id}/resolve`, { note: 'again' })).status).toBe(404);
    const audit = await getOwnerPool().query(`SELECT summary FROM admin_audit_log WHERE action = 'sync.conflict_resolved' ORDER BY created_at DESC LIMIT 1`);
    expect(audit.rows[0].summary).toBe('Resolved a replaced PC conflict: Owner re-entered the bill on the new PC');
  });

  it('hand-over needs a hub token', async () => {
    const api = createClient(cloud.url);
    expect((await api.post('/api/sync/orphaned', { changes: [] })).status).toBe(401);
  });
});
