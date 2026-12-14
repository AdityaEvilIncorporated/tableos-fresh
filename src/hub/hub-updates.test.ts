import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenHash } from '../api/middleware/pos.ts';
import { createClock } from '../core/clock.ts';
import { signText, signingKey } from '../core/feature-signing.ts';
import { ids } from '../db/seed-data.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite, type SqliteDb } from '../db/sqlite.ts';
import type { EntitlementPayload } from '../shared/entitlements.ts';
import { FEATURES, resolveFeatures } from '../shared/features.ts';
import type { UpdateStatusView } from '../shared/updates.ts';
import { notesText } from '../shared/updates.ts';
import { createClient } from '../testing/harness.ts';
import { storeEntitlements } from './entitlements.ts';
import { createHub, type Hub, type UpdatesBridge } from './hub.ts';
import { ensureSyncTriggers, setMeta } from './store.ts';
import { BLOCK_BUSY, BLOCK_ORDERS, BLOCK_PRINTS, BLOCK_SHIFT, rolloutAllows, rolloutUpTo, updateBlockers } from './updates.ts';

/**
 * Windows app updates on the hub (Wave 0 task 0.6): never during an open shift, with unsent print jobs, open orders
 * or recent billing; only when the staged rollout in the signed snapshot covers the outlet. Built on the max features
 * setup (Automated level, every pack). No PostgreSQL, so it also runs on the windows-latest CI job.
 */
const DEAD = 'http://127.0.0.1:1';
const T0 = Date.parse('2027-01-10T06:00:00Z');
const TERMINAL = '00000000-0000-4000-8000-000000000001';

function signed(updates: EntitlementPayload['updates']) {
  const resolved = resolveFeatures({ level: 5, grandfathered: false, addons: ['cafe', 'outlet', 'bar'], overrides: {}, settings: {}, killed: {} });
  const payload: EntitlementPayload = {
    v: 1, restaurantId: ids.restaurant('DEMO'), outletId: ids.outlet('DEMO'), terminalId: TERMINAL,
    version: 3, issuedAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 14 * 86_400_000).toISOString(),
    level: 5, businessType: 'fine_dining', addons: ['bar', 'cafe', 'outlet'], planState: 'active', killed: [],
    features: Object.fromEntries(FEATURES.map((f) => [f.key, { on: resolved[f.key].on, reason: resolved[f.key].reason }])),
    limits: { outlets: null, staff: null, tills: null },
    ...(updates === undefined ? {} : { updates }),
  };
  const text = JSON.stringify(payload);
  return { payload: text, signature: signText(text), publicKey: signingKey().publicKey, keyId: signingKey().keyId };
}

async function demoDb(updates: EntitlementPayload['updates']): Promise<{ dataDir: string; db: SqliteDb }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tableos-upd-'));
  const db = openSqlite(join(dataDir, 'tableos.db'));
  migrateSqlite(db);
  ensureSyncTriggers(db);
  await seedOutletSqlite(db, 'DEMO');
  db.prepare(`INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash) VALUES (?, ?, ?, 'hub', 'Billing PC', ?)`).run(
    TERMINAL, ids.restaurant('DEMO'), ids.outlet('DEMO'), tokenHash('offline-test'),
  );
  for (const [k, v] of [['server_url', DEAD], ['token', 'offline-test'], ['terminal_id', TERMINAL], ['restaurant_id', ids.restaurant('DEMO')], ['outlet_id', ids.outlet('DEMO')], ['pairing_code', '424242']] as const) {
    setMeta(db, k, v);
  }
  expect(storeEntitlements(db, signed(updates), new Date(T0))).toBe(true);
  return { dataDir, db };
}

describe('Windows app updates: when it is safe to install', () => {
  it('waits for the shift to close, unsent prints to go, open orders to close and billing to go quiet', async () => {
    const { db } = await demoDb({ upTo: '1.2.0' });
    const now = new Date(T0);
    const r = ids.restaurant('DEMO');
    const o = ids.outlet('DEMO');
    expect(updateBlockers(db, now, null)).toEqual([]);

    const staff = (db.prepare(`SELECT id FROM staff WHERE outlet_id = ? LIMIT 1`).get(o) as { id: string }).id;
    db.prepare(`INSERT INTO shifts(id, restaurant_id, outlet_id, opened_by, opening_paise, business_date) VALUES ('s1', ?, ?, ?, 50000, '2027-01-10')`).run(r, o, staff);
    expect(updateBlockers(db, now, null)).toEqual([BLOCK_SHIFT]);
    db.prepare(`UPDATE shifts SET closed_at = ?, closed_by = ? WHERE id = 's1'`).run(now.toISOString(), staff);

    db.prepare(`INSERT INTO print_jobs(id, restaurant_id, outlet_id, kind, status) VALUES ('p1', ?, ?, 'kot', 'queued')`).run(r, o);
    expect(updateBlockers(db, now, null)).toEqual([BLOCK_PRINTS]);
    db.prepare(`UPDATE print_jobs SET status = 'failed', created_at = ? WHERE id = 'p1'`).run(new Date(T0 - 3600_000).toISOString());
    expect(updateBlockers(db, now, null)).toEqual([BLOCK_PRINTS]);
    // A failure from yesterday was given up on.
    db.prepare(`UPDATE print_jobs SET created_at = ? WHERE id = 'p1'`).run(new Date(T0 - 13 * 3600_000).toISOString());
    expect(updateBlockers(db, now, null)).toEqual([]);

    const table = (db.prepare(`SELECT id FROM tables WHERE outlet_id = ? LIMIT 1`).get(o) as { id: string }).id;
    db.prepare(`INSERT INTO orders(id, restaurant_id, outlet_id, table_id, business_date) VALUES ('o1', ?, ?, ?, '2027-01-10')`).run(r, o, table);
    expect(updateBlockers(db, now, null)).toEqual([BLOCK_ORDERS]);
    db.prepare(`UPDATE orders SET status = 'closed' WHERE id = 'o1'`).run();

    expect(updateBlockers(db, now, T0 - 5 * 60_000)).toEqual([BLOCK_BUSY]);
    expect(updateBlockers(db, now, T0 - 16 * 60_000)).toEqual([]);
    db.close();
  });

  it('follows the staged rollout in the signed snapshot', async () => {
    const a = await demoDb({ upTo: '1.2.0' });
    expect(rolloutUpTo(a.db)).toBe('1.2.0');
    expect(rolloutAllows('1.2.0', '1.2.0')).toBe(true);
    expect(rolloutAllows('1.2.0', '1.1.5')).toBe(true);
    expect(rolloutAllows('1.2.0', '1.3.0')).toBe(false);
    const none = await demoDb({ upTo: null });
    expect(rolloutUpTo(none.db)).toBeNull();
    expect(rolloutAllows(null, '1.0.1')).toBe(false);
    // A snapshot from a cloud without rollouts allows nothing.
    const old = await demoDb(undefined);
    expect(rolloutUpTo(old.db)).toBeNull();
    for (const x of [a, none, old]) x.db.close();
  });

  it('turns HTML or Markdown release notes into plain text', () => {
    expect(notesText('<h2>1.2.0</h2><ul><li>Faster bills</li><li>Tips &amp; service charge</li></ul>')).toBe('## 1.2.0\n\n- Faster bills\n- Tips & service charge');
    expect(notesText([{ version: '1.2.0', note: '- One' }, { version: '1.1.9', note: '- Two' }])).toBe('- One\n\n- Two');
    expect(notesText(null)).toBe('');
  });
});

describe('Windows app updates: the Updates screen on the hub', () => {
  const open: Hub[] = [];
  afterEach(async () => {
    for (const h of open.splice(0)) await h.stop().catch(() => {});
  });

  it('shows the updater status with what blocks the install, and only the billing PC can act', async () => {
    const { dataDir, db } = await demoDb({ upTo: '1.2.0' });
    db.close();
    const calls: string[] = [];
    let status: Omit<UpdateStatusView, 'blockers'> = {
      current: '1.1.0', stage: 'waiting', message: 'Version 1.2.0 is ready.', available: '1.2.0', progress: null, lastCheckAt: null,
      notes: [{ version: '1.1.0', text: '- Earlier notes' }], showNotesFor: '1.1.0', rolledBack: null,
    };
    const bridge: UpdatesBridge = {
      status: () => status,
      checkNow: async () => void calls.push('check'),
      notesSeen: () => {
        calls.push('seen');
        status = { ...status, showNotesFor: null };
      },
    };
    const clock = createClock(T0);
    const h = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000, clock, appVersion: '1.1.0', updates: bridge });
    open.push(h);
    expect(h.rolloutUpTo()).toBe('1.2.0');
    const c = createClient(h.url);
    const pcKey = { 'x-tableos-local-key': h.localKey };

    let s = (await c.get('/api/hub/update')).body;
    expect(s).toMatchObject({ current: '1.1.0', stage: 'waiting', available: '1.2.0', blockers: [], showNotesFor: '1.1.0' });

    // A manager opens a shift on the billing PC: the update waits, and says why.
    expect((await c.post('/api/pos/switch-user', { pin: '2222' }, pcKey)).status).toBe(200);
    expect((await c.post('/api/shifts/open', { openingCash: 50000 }, pcKey)).status).toBe(201);
    s = (await c.get('/api/hub/update')).body;
    expect(s.blockers).toEqual([BLOCK_SHIFT, BLOCK_BUSY]);
    clock.set(T0 + 16 * 60_000);
    expect(h.updateBlockers()).toEqual([BLOCK_SHIFT]);

    // Phones may read the status, not act.
    expect((await c.post('/api/hub/update/check', {})).status).toBe(403);
    expect((await c.post('/api/hub/update/check', {}, pcKey)).status).toBe(200);
    expect((await c.post('/api/hub/update/notes-seen', {}, pcKey)).status).toBe(200);
    expect(calls).toEqual(['check', 'seen']);
    expect((await c.get('/api/hub/update')).body.showNotesFor).toBeNull();
  });

  it('says updates come from the Windows app when there is no updater', async () => {
    const { dataDir, db } = await demoDb({ upTo: null });
    db.close();
    const h = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    open.push(h);
    const c = createClient(h.url);
    expect((await c.get('/api/hub/update')).body).toMatchObject({ stage: 'disabled', blockers: [] });
    expect((await c.post('/api/hub/update/check', {}, { 'x-tableos-local-key': h.localKey })).status).toBe(409);
  });
});
