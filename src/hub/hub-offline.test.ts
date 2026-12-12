import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenHash } from '../api/middleware/pos.ts';
import { ids } from '../db/seed-data.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../db/sqlite.ts';
import { createClient } from '../testing/harness.ts';
import { startDesktopHub } from './desktop.ts';
import { createHub, type Hub } from './hub.ts';
import { ensureSyncTriggers, setMeta } from './store.ts';

/**
 * The Windows app with no cloud at all: a hub database prepared from the seed contract.
 * Needs no PostgreSQL, so it also runs on the windows-latest CI job.
 */
const DEAD = 'http://127.0.0.1:1';
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-offline-'));

async function preparedDataDir() {
  const dataDir = dir();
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
  db.close();
  return dataDir;
}

describe('Windows app without internet', () => {
  const open: { stop(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const h of open.splice(0)) await h.stop().catch(() => {});
  });
  async function start(dataDir: string) {
    const h = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    open.push(h);
    return h;
  }
  function pc(h: Hub) {
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    return {
      get: (p: string) => c.get(p, k),
      post: (p: string, b: unknown = {}) => c.post(p, b, k),
      put: (p: string, b: unknown) => c.request('PUT', p, b, k),
    };
  }

  it('runs order, KOT, bill, payment and shift; adding an item is quick; data survives a hard kill', async () => {
    const dataDir = await preparedDataDir();
    const h = await start(dataDir);
    const api = pc(h);
    expect((await api.post('/api/pos/switch-user', { pin: '1111' })).body.staff.name).toBe('Arjun');
    expect((await api.post('/api/shifts/open', { openingCash: 100000 })).status).toBe(201);
    const t = (await api.get('/api/tables')).body.tables.find((x: { label: string }) => x.label === 'T5');
    const items = (await api.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string }[];
    const tikka = items.find((i) => i.name === 'Paneer Tikka')!;
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const s = performance.now();
      expect((await api.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id, note: `n${i}` })).status).toBe(201);
      times.push(performance.now() - s);
    }
    expect(times.sort((a, b) => a - b)[5]).toBeLessThan(300);
    expect((await api.post(`/api/tables/${t.id}/send`)).body.message).toBe('Sent to kitchen');
    const bill = (await api.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect(bill.invoice).toMatch(/^DEMO\/\d{4}\/000001$/);
    expect(bill.total).toBe(262500);
    expect((await api.post(`/api/bills/${bill.id}/payments`, { method: 'cash' })).body.message).toBe('Payment recorded');
    const close = await api.post('/api/shifts/close', { countedCash: 100000 + 262500 });
    expect(close.body.shift.difference).toBe(0);
    expect(await h.syncStatus()).toMatch(/^(Offline\. \d+ changes will sync when the internet is back\.|Syncing \d+ changes…)$/);

    const t2 = (await api.get('/api/tables')).body.tables.find((x: { label: string }) => x.label === 'T6');
    await api.post(`/api/tables/${t2.id}/items`, { menuItemId: tikka.id });
    const second = (await api.post(`/api/tables/${t2.id}/bill`, {})).body.bill;
    await h.kill();
    const again = await start(dataDir);
    const api2 = pc(again);
    await api2.post('/api/pos/switch-user', { pin: '1111' });
    const bills = JSON.stringify((await api2.get('/api/bills')).body);
    expect(bills).toContain(bill.invoice);
    expect(bills).toContain(second.invoice);
    expect((await api2.get('/api/tables')).body.tables.find((x: { label: string }) => x.label === 'T6').status).toBe('billed');
  });

  it('keeps the activity log, out-of-stock alerts, day summary and safe retries offline; the log waits to sync', async () => {
    const dataDir = await preparedDataDir();
    const h = await start(dataDir);
    const api = pc(h);
    expect((await api.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
    const items = (await api.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string }[];
    const naan = items.find((i) => i.name === 'Butter Naan')!;
    const c = createClient(h.url);
    const k = { 'x-tableos-local-key': h.localKey };
    await c.post('/api/pos/switch-user', { pin: '9999' }, k);
    expect((await c.request('PATCH', `/api/menu/items/${naan.id}/stock`, { outOfStock: true }, k)).status).toBe(200);
    const alerts = (await c.get('/api/stock/alerts', k)).body;
    expect(alerts.items.map((i: { name: string }) => i.name)).toEqual(expect.arrayContaining(['Butter Naan', 'Gulab Jamun']));
    expect(alerts.items.find((i: { name: string }) => i.name === 'Butter Naan').markedBy).toBe('Priya');

    const t = (await api.get('/api/tables')).body.tables.find((x: { label: string }) => x.label === 'T7');
    const key = { ...k, 'idempotency-key': 'hub-retry-0123456789' };
    const tikka = items.find((i) => i.name === 'Paneer Tikka')!;
    expect((await c.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id }, key)).status).toBe(201);
    const again = await c.post(`/api/tables/${t.id}/items`, { menuItemId: tikka.id }, key);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    const bill = (await api.post(`/api/tables/${t.id}/bill`, {})).body.bill;
    expect(bill.total).toBe(26300); // one Paneer Tikka, not two
    expect((await api.post(`/api/bills/${bill.id}/void`, { reason: 'Test void' })).status).toBe(200);

    const log = (await api.get('/api/activity')).body.entries as { action: string; summary: string }[];
    expect(log.map((e) => e.action)).toEqual(expect.arrayContaining(['stock.out', 'bill.issued', 'bill.voided']));
    expect(log.find((e) => e.action === 'bill.voided')!.summary).toBe(`Bill ${bill.invoice} voided. Reason: Test void.`);
    const summary = (await api.get('/api/reports/summary')).body;
    expect(summary.voids.count).toBe(1);
    expect(summary.outOfStock.map((i: { name: string }) => i.name)).toContain('Butter Naan');

    const db = openSqlite(join(dataDir, 'tableos.db'));
    try {
      const queued = db.prepare(`SELECT count(*) AS n FROM sync_queue WHERE entity = 'audit_log' AND pushed_at IS NULL`).get() as { n: number };
      expect(queued.n).toBeGreaterThanOrEqual(3);
    } finally {
      db.close();
    }
  });

  it('pairs phones, prints to a network printer, and keeps 14 backups', async () => {
    const h = await start(await preparedDataDir());
    const phone = createClient(h.url);
    expect((await phone.post('/api/pos/switch-user', { pin: '3333' })).status).toBe(401);
    expect((await phone.post('/api/pair', { code: '000000' })).status).toBe(401);
    expect((await phone.post('/api/pair', { code: '424242' })).status).toBe(200);
    expect((await phone.post('/api/pos/switch-user', { pin: '3333' })).body.staff.name).toBe('Ravi');

    const got: Buffer[] = [];
    const printer = createServer((s) => s.on('data', (d) => got.push(d)));
    await new Promise<void>((r) => printer.listen(0, '127.0.0.1', r));
    const api = pc(h);
    await api.post('/api/pos/switch-user', { pin: '9999' });
    expect((await api.put('/api/settings/printer', { mode: 'network', ip: '127.0.0.1', port: (printer.address() as { port: number }).port })).status).toBe(200);
    const test = await api.post('/api/settings/printer/test');
    expect(test.body.job.status).toBe('printed');
    await new Promise((r) => setTimeout(r, 100));
    expect(Buffer.concat(got).subarray(0, 2)).toEqual(Buffer.from([0x1b, 0x40]));
    printer.close();

    for (let i = 0; i < 15; i++) await h.backupNow();
    expect(h.listBackups()).toHaveLength(14);
  });

  it('shows the first-run screen until the PC is set up, with a plain message on failure', async () => {
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    const d = await startDesktopHub({ dataDir: dir(), localKey: 'local-key', port });
    open.push(d);
    expect(d.hub()).toBeNull();
    const page = await (await fetch(`${d.url}/tables`)).text();
    expect(page).toContain('Connect this PC');
    expect(page).toContain('Restore this outlet on this PC');
    const body = JSON.stringify({ serverUrl: DEAD, email: 'owner@demo.test', password: 'x', mode: 'connect' });
    expect((await fetch(`${d.url}/api/hub/setup`, { method: 'POST', body })).status).toBe(403);
    const r = await fetch(`${d.url}/api/hub/setup`, { method: 'POST', body, headers: { 'x-tableos-local-key': 'local-key', 'content-type': 'application/json' } });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { message: string } }).error.message).toBe('Could not reach the TableOS server. Check the internet and the server address.');
    expect(await (await fetch(d.url)).text()).toContain('Set up TableOS on this PC');
  });
});
