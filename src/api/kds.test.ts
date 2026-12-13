import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { stationFor, DEFAULT_STATIONS } from '../services/kds.ts';
import { templateStations } from '../services/templates.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';
import { kdsTaps } from './routes/kds.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const gstin = () => `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;
type Api = ReturnType<typeof createClient>;

describe('station choice', () => {
  it('falls back to the kitchen for a code the outlet does not have', () => {
    expect(stationFor(DEFAULT_STATIONS, 'bar').code).toBe('bar');
    expect(stationFor(DEFAULT_STATIONS, 'tandoor').code).toBe('kitchen');
    expect(stationFor(DEFAULT_STATIONS, null).code).toBe('kitchen');
  });
  it('turns template station names into stations, kitchen first', () => {
    expect(templateStations(['Kitchen', 'Tandoor']).map((s) => s.code)).toEqual(['kitchen', 'tandoor']);
    expect(templateStations(['Bar', 'Cold Pass']).map((s) => [s.code, s.name])).toEqual([['kitchen', 'Kitchen'], ['bar', 'Bar'], ['cold_pass', 'Cold Pass']]);
  });
});

/** Read Server-Sent Events from a response until `count` board events arrived. */
async function readEvents(res: Response, count: number, timeoutMs = 8000) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const boards: any[] = [];
  let buf = '';
  const stop = Date.now() + timeoutMs;
  while (boards.length < count && Date.now() < stop) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), stop - Date.now())),
    ]);
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (/^event: board$/m.test(chunk)) boards.push(JSON.parse(chunk.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n')));
    }
  }
  await reader.cancel().catch(() => {});
  return boards;
}

describe.skipIf(!hasDb)('kitchen display screen', () => {
  let s: TestServer;
  let owner: Api;
  let waiter: Api;
  let cook: Api;
  let email: string;
  const password = 'kds-owner-pass-1';
  let barCat: string, kitchenCat: string, curry: string, lassi: string;

  async function till(pin: string) {
    const c = createClient(s.url);
    expect((await c.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await c.post('/api/pos/terminals', { name: 'Till' })).status).toBe(201);
    const sw = await c.post('/api/pos/switch-user', { pin });
    expect(sw.status, sw.text).toBe(200);
    return c;
  }
  async function newTable() {
    const t = await owner.post('/api/tables', { label: `K${rnd(4)}` });
    expect(t.status, t.text).toBe(201);
    return t.body.table.id as string;
  }
  async function order(lines: { id: string; qty?: number; note?: string }[]) {
    const table = await newTable();
    for (const l of lines) expect((await waiter.post(`/api/tables/${table}/items`, { menuItemId: l.id, qty: l.qty ?? 1, note: l.note })).status).toBe(201);
    const sent = await waiter.post(`/api/tables/${table}/send`, {});
    expect(sent.status, sent.text).toBe(200);
    return { table, sent: sent.body };
  }
  const board = async (api: Api, station = 'kitchen') => (await api.get(`/api/kds/board?station=${station}`)).body;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    kdsTaps.clear();
    const admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const code = rnd(4);
    email = `kds-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Kitchen ${code} House`, address: '5 Hill Road, Mumbai 400050', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    const token = String(created.body.inviteLink).split('/invite/')[1];
    expect((await createClient(s.url).post(`/api/invites/${token}/accept`, { password, confirmPassword: password, pin: '4321' })).status).toBe(201);
    owner = await till('4321');
    for (const [name, role, pin] of [['Wasim', 'waiter', '5555'], ['Kiran', 'kitchen', '6666'], ['Cara', 'cashier', '7777']]) {
      const r = await owner.post('/api/staff', { name, role, pin });
      expect(r.status, r.text).toBe(201);
    }
    kitchenCat = (await owner.post('/api/categories', { name: 'Curries' })).body.category.id;
    barCat = (await owner.post('/api/categories', { name: 'Drinks' })).body.category.id;
    curry = (await owner.post('/api/menu/items', { categoryId: kitchenCat, name: 'Chicken Curry', pricePaise: 30000, gstRate: 5 })).body.item.id;
    lassi = (await owner.post('/api/menu/items', { categoryId: barCat, name: 'Sweet Lassi', pricePaise: 9000, gstRate: 5 })).body.item.id;
    waiter = await till('5555');
    cook = await till('6666');
  }, 60_000);

  afterAll(async () => {
    await owner?.post('/api/test/clock', { now: null });
    await s?.close();
  });

  it('station settings: defaults, category station with audit, owner only, online rules', async () => {
    const st = await owner.get('/api/kds/stations');
    expect(st.status).toBe(200);
    expect(st.body.stations).toEqual(DEFAULT_STATIONS);
    expect(st.body.categories.find((c: { id: string }) => c.id === barCat).station).toBe('kitchen');
    const set = await owner.put(`/api/kds/categories/${barCat}/station`, { station: 'bar' });
    expect(set.status, set.text).toBe(200);
    expect(set.body.message).toBe('Drinks now goes to Bar.');
    const wrong = await owner.put(`/api/kds/categories/${barCat}/station`, { station: 'pizza' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.fields.station).toBe('This station does not exist at this outlet. Choose a station from the list.');
    const byWaiter = await waiter.put(`/api/kds/categories/${barCat}/station`, { station: 'kitchen' });
    expect(byWaiter.status).toBe(403);
    expect(byWaiter.body.error.message).toBe('Only the owner can change the menu.');
    const noKitchen = await owner.put('/api/kds/stations', { stations: [{ code: 'bar', name: 'Bar' }] });
    expect(noKitchen.status).toBe(422);
    const saved = await owner.put('/api/kds/stations', {
      stations: [{ code: 'kitchen', name: 'Kitchen', lateMinutes: 10 }, { code: 'bar', name: 'Bar', lateMinutes: 5 }, { code: 'tandoor', name: 'Tandoor' }],
    });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body.message).toBe('Stations saved: Kitchen, Bar, Tandoor.');
    const log = JSON.stringify((await owner.get('/api/activity')).body);
    expect(log).toContain('menu.category_station');
    expect(log).toContain('Drinks now goes to Bar.');
    expect(log).toContain('kds.stations_changed');
  });

  it('splits one send into a KOT per station, numbered in station order, with the station on the print', async () => {
    const { sent } = await order([{ id: lassi }, { id: curry, qty: 2, note: 'extra hot' }]);
    expect(sent.tickets).toHaveLength(2);
    expect(sent.tickets.map((t: { station: string }) => t.station)).toEqual(['kitchen', 'bar']);
    expect(sent.tickets[1].number).toBe(sent.tickets[0].number + 1);
    expect(sent.ticket.number).toBe(sent.tickets[0].number);
    expect(sent.message).toBe(`Sent to kitchen: KOT ${sent.tickets[0].number} (Kitchen), KOT ${sent.tickets[1].number} (Bar).`);
    expect(sent.tickets[0].lines).toEqual([{ qty: 2, name: 'Chicken Curry', variant: null, addons: [], note: 'extra hot' }]);
    const prints = JSON.stringify((await owner.get('/api/print-jobs')).body);
    expect(prints).toContain('Station: Bar');
    const k = await board(cook, 'kitchen');
    const card = k.tickets.find((t: { number: number }) => t.number === sent.tickets[0].number);
    expect(card).toMatchObject({ status: 'new', late: false, lateMinutes: 10, lines: [{ name: 'Chicken Curry', qty: 2, note: 'extra hot', cancelled: false }] });
    expect((await board(cook, 'bar')).tickets.some((t: { number: number }) => t.number === sent.tickets[1].number)).toBe(true);
    expect((await cook.get('/api/kds/board?station=pizza')).status).toBe(404);
  });

  it('moves New → Preparing → Ready → Served, refuses stale taps, undoes, and waiters see Ready', async () => {
    const { table, sent } = await order([{ id: curry }]);
    const id = sent.tickets[0].id;
    const no = sent.tickets[0].number;
    const a = await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'new' });
    expect(a.body).toMatchObject({ status: 'preparing', message: `KOT ${no} is being prepared.` });
    const stale = await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'new' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe(`Someone already moved KOT ${no}. The board is up to date.`);
    expect((await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'preparing' })).body.status).toBe('ready');
    const seen = await waiter.get(`/api/tables/${table}/order`);
    expect(seen.body.order.items[0].kitchenStatus).toBe('ready');
    const back = await cook.post(`/api/kds/tickets/${id}/undo`, { from: 'ready' });
    expect(back.body).toMatchObject({ status: 'preparing', message: `KOT ${no} moved back to Preparing.` });
    expect((await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'preparing' })).body.status).toBe('ready');
    expect((await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'ready' })).body).toMatchObject({ status: 'served', message: `KOT ${no} served.` });
    expect((await board(cook)).tickets.some((t: { id: string }) => t.id === id)).toBe(false);
    const done = await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'served' });
    expect(done.status).toBe(409);
    expect(done.body.error.message).toBe(`KOT ${no} is already served.`);
    expect((await cook.post(`/api/kds/tickets/${id}/advance`, {})).status).toBe(422);
  });

  it('cancel tickets go to the item station; the cook clears them with one tap', async () => {
    const { table, sent } = await order([{ id: lassi }, { id: curry }]);
    const items = (await waiter.get(`/api/tables/${table}/order`)).body.order.items as { id: string; name: string }[];
    const line = items.find((i) => i.name === 'Sweet Lassi')!;
    const c = await waiter.post(`/api/order-items/${line.id}/cancel`, { reason: 'Guest left' });
    expect(c.status, c.text).toBe(200);
    expect(c.body.ticket.station).toBe('bar');
    const bar = await board(cook, 'bar');
    const cancel = bar.tickets.find((t: { id: string }) => t.id === c.body.ticket.id);
    expect(cancel).toMatchObject({ kind: 'cancel', reason: 'Guest left', lines: [{ name: 'Sweet Lassi' }] });
    const orig = bar.tickets.find((t: { id: string }) => t.id === sent.tickets.find((k: { station: string }) => k.station === 'bar').id);
    expect(orig.lines[0].cancelled).toBe(true);
    const got = await cook.post(`/api/kds/tickets/${cancel.id}/advance`, { from: 'new' });
    expect(got.body).toMatchObject({ status: 'served', message: `Cancel ticket ${cancel.number} cleared.` });
  });

  it('marks late tickets using the server clock', async () => {
    const { sent } = await order([{ id: curry }]);
    const id = sent.tickets[0].id;
    const start = Date.parse(sent.tickets[0].createdAt);
    await owner.post('/api/test/clock', { now: new Date(start + 9 * 60_000).toISOString() });
    expect((await board(cook)).tickets.find((t: { id: string }) => t.id === id).late).toBe(false);
    await owner.post('/api/test/clock', { now: new Date(start + 10 * 60_000 + 1000).toISOString() });
    const late = (await board(cook)).tickets.find((t: { id: string }) => t.id === id);
    expect(late.late).toBe(true);
    expect(late.ageSeconds).toBeGreaterThanOrEqual(600);
    await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'new' });
    await cook.post(`/api/kds/tickets/${id}/advance`, { from: 'preparing' });
    expect((await board(cook)).tickets.find((t: { id: string }) => t.id === id).late).toBe(false); // ready is never late
    await owner.post('/api/test/clock', { now: null });
  });

  it('streams the board and sends it again after a change', async () => {
    const res = await fetch(`${s.url}/api/kds/stream?station=kitchen`, {
      headers: { cookie: [...cook.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = readEvents(res, 2);
    await new Promise((r) => setTimeout(r, 300));
    const { sent } = await order([{ id: curry, note: 'stream test' }]);
    const boards = await events;
    expect(boards.length).toBe(2);
    expect(boards[1].tickets.some((t: { id: string }) => t.id === sent.tickets[0].id)).toBe(true);
  });

  it('roles: kitchen staff use only the board; cashiers and waiters cannot use it', async () => {
    const cashier = await till('7777');
    for (const api of [cashier, waiter]) {
      const r = await api.get('/api/kds/board');
      expect(r.status).toBe(403);
    }
    expect((await cashier.get('/api/kds/board')).body.error.message).toBe('Cashiers cannot use the kitchen display. Ask a manager or owner.');
    expect((await waiter.post('/api/kds/tickets/00000000-0000-4000-8000-000000000000/advance', { from: 'new' })).status).toBe(403);
    const t = await newTable();
    const add = await cook.post(`/api/tables/${t}/items`, { menuItemId: curry });
    expect(add.status).toBe(403);
    expect(add.body.error.message).toBe('Kitchen staff cannot take orders. Ask a manager or owner.');
    expect((await cook.get('/api/me')).body.permissions).toEqual(['kds.use']);
    expect((await owner.get('/api/kds/board')).status).toBe(200);
  });

  it('keeps each restaurant to its own tickets (row-level security)', async () => {
    const { sent } = await order([{ id: curry }]);
    const other = createClient(s.url);
    expect((await other.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await other.post('/api/pos/terminals', { name: 'Other' })).status).toBe(201);
    expect((await other.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
    const theirs = await other.get('/api/kds/board');
    expect(theirs.body.tickets.some((t: { id: string }) => t.id === sent.tickets[0].id)).toBe(false);
    const tap = await other.post(`/api/kds/tickets/${sent.tickets[0].id}/advance`, { from: 'new' });
    expect(tap.status).toBe(404);
  });

  it('limits taps per staff member', async () => {
    kdsTaps.clear();
    for (let i = 0; i < 120; i++) kdsTaps.hit((await cook.get('/api/me')).body.staff.id);
    const r = await cook.post('/api/kds/tickets/00000000-0000-4000-8000-000000000000/advance', { from: 'new' });
    expect(r.status).toBe(429);
    expect(r.body.error.message).toBe('Too many taps in a minute. Wait a moment, then tap again.');
    kdsTaps.clear();
  });
});
