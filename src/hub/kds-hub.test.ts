import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOwnerPool } from '../db/pg.ts';
import { seed, seedOutlet } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createHub, type Hub } from './hub.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-hub-kds-'));
const DEAD = 'http://127.0.0.1:1';
const R = Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');
const CODE = `K${R}`;
const OWNER = { email: `hub-kds-${R.toLowerCase()}@test.test`, password: 'hub-kds-pass' };

/** First `board` event of a live stream. */
async function firstBoard(url: string, cookie: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers: { cookie }, signal: ctrl.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  let buf = '';
  try {
    while (!buf.includes('\n\n')) buf += new TextDecoder().decode((await reader.read()).value);
  } finally {
    ctrl.abort();
  }
  return JSON.parse(buf.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
}

describe.skipIf(!hasDb)('kitchen display on the Windows app, offline', () => {
  let cloud: TestServer;
  let browser: ReturnType<typeof createClient>;
  const hubs: Hub[] = [];

  beforeAll(async () => {
    await seed();
    const db = await getOwnerPool().connect();
    try {
      await seedOutlet(db, {
        key: CODE,
        restaurant: { name: 'KDS Hub Kitchen', address: '2 Test Road, Pune 411001', gstin: `27${R}KD1234K1Z${R[0]}`, fssai: '11112222333366' },
        outlet: { code: CODE, name: 'KDS Hub Kitchen' },
        owner: { ...OWNER, name: 'Lalit', staffName: 'Lalit', pin: '9292' },
        staff: [{ name: 'Kiran', role: 'kitchen', pin: '6060' }],
        tables: [{ label: 'T1', seats: 4 }],
        categories: ['Mains', 'Drinks'],
        items: [
          { name: 'Veg Biryani', category: 'Mains', pricePaise: 22000, gstRate: 5 },
          { name: 'Masala Chaas', category: 'Drinks', pricePaise: 6000, gstRate: 5 },
        ],
        invitations: [],
      });
    } finally {
      db.release();
    }
    cloud = await startTestServer();
    browser = createClient(cloud.url);
    expect((await browser.post('/api/auth/sign-in/email', OWNER)).status).toBe(200);
    expect((await browser.post('/api/pos/terminals', { name: 'Browser' })).status).toBe(201);
    expect((await browser.post('/api/pos/switch-user', { pin: '9292' })).status).toBe(200);
    // Stations are set online, before the PC connects.
    expect((await browser.put('/api/kds/stations', { stations: [{ code: 'kitchen', name: 'Kitchen', lateMinutes: 20 }, { code: 'bar', name: 'Bar', lateMinutes: 5 }] })).status).toBe(200);
    const drinks = (await browser.get('/api/kds/stations')).body.categories.find((c: { name: string }) => c.name === 'Drinks');
    expect((await browser.put(`/api/kds/categories/${drinks.id}/station`, { station: 'bar' })).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('splits, shows and moves KOTs on a paired kitchen tablet without internet, then syncs the states', async () => {
    const dataDir = dir();
    const first = await createHub({ dataDir, mode: 'connect', serverUrl: cloud.url, ...OWNER, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(first);
    await first.stop();
    const off = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(off);

    const k = { 'x-tableos-local-key': off.localKey };
    const pc = createClient(off.url);
    expect((await pc.post('/api/pos/switch-user', { pin: '9292' }, k)).status).toBe(200);
    const menu = ((await pc.get('/api/menu', k)).body.categories as { items: { id: string; name: string }[] }[]).flatMap((c) => c.items);
    const t1 = (await pc.get('/api/tables', k)).body.tables.find((x: { label: string }) => x.label === 'T1');
    for (const name of ['Veg Biryani', 'Masala Chaas']) {
      expect((await pc.post(`/api/tables/${t1.id}/items`, { menuItemId: menu.find((i) => i.name === name)!.id }, k)).status).toBe(201);
    }
    const sent = await pc.post(`/api/tables/${t1.id}/send`, {}, k);
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.tickets.map((x: { station: string }) => x.station)).toEqual(['kitchen', 'bar']);

    // A kitchen tablet pairs like a waiter phone and signs in with the cook's PIN.
    const tablet = createClient(off.url);
    expect((await tablet.post('/api/pair', { code: off.pairingCode })).status).toBe(200);
    expect((await tablet.post('/api/pos/switch-user', { pin: '6060' })).body.staff.role).toBe('kitchen');
    const cookie = [...tablet.cookies].map(([a, b]) => `${a}=${b}`).join('; ');
    const live = await firstBoard(`${off.url}/api/kds/stream?station=kitchen`, cookie);
    expect(live.tickets.map((x: { number: number }) => x.number)).toEqual([sent.body.tickets[0].number]);
    expect(live.station).toEqual({ code: 'kitchen', name: 'Kitchen', lateMinutes: 20 });
    const bar = (await tablet.get('/api/kds/board?station=bar')).body;
    expect(bar.tickets[0].lines[0].name).toBe('Masala Chaas');

    const id = sent.body.tickets[0].id;
    for (const from of ['new', 'preparing']) expect((await tablet.post(`/api/kds/tickets/${id}/advance`, { from })).status).toBe(200);
    const order = (await pc.get(`/api/tables/${t1.id}/order`, k)).body.order.items as { name: string; kitchenStatus: string }[];
    expect(order.find((i) => i.name === 'Veg Biryani')?.kitchenStatus).toBe('ready');
    expect((await tablet.post(`/api/kds/tickets/${id}/advance`, { from: 'ready' })).body.status).toBe('served');
    expect((await tablet.get('/api/kds/board?station=kitchen')).body.tickets).toEqual([]);
    await off.stop();

    // Back online: the states reach the cloud; the browser there shows them read-only.
    const on = await createHub({ dataDir, mode: 'existing', serverUrl: cloud.url, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(on);
    await on.sync();
    expect(await on.syncStatus()).toBe('All changes synced');
    const row = (await getOwnerPool().query(`SELECT kds_status, station, served_at FROM kitchen_tickets WHERE id = $1`, [id])).rows[0];
    expect(row).toMatchObject({ kds_status: 'served', station: 'kitchen' });
    expect(row.served_at).not.toBeNull();
    const cloudBar = (await browser.get('/api/kds/board?station=bar')).body;
    expect(cloudBar.tickets.map((x: { id: string }) => x.id)).toEqual([sent.body.tickets[1].id]);
    const tap = await browser.post(`/api/kds/tickets/${sent.body.tickets[1].id}/advance`, { from: 'new' });
    expect(tap.status).toBe(409);
    expect(tap.body.error.code).toBe('view_only');
  });
});
