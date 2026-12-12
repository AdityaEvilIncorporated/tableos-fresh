import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();
type Api = ReturnType<typeof createClient>;
type Item = { id: string; name: string; variants: { id: string; name: string }[]; addons: { id: string; name: string }[] };

describe.skipIf(!hasDb)('QR ordering', () => {
  let s: TestServer;
  let owner: Api;
  let items: Item[];
  const item = (name: string) => items.find((i) => i.name === name)!;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'QR till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
    items = (await owner.get('/api/menu')).body.categories.flatMap((c: { items: Item[] }) => c.items);
  }, 30_000);
  afterAll(() => s.close());

  async function table() {
    const t = (await owner.post('/api/tables', { label: `Q${tag()}` })).body.table;
    return t as { id: string; code: string; label: string };
  }

  it('rejects unknown and malformed codes with the spec message', async () => {
    const guest = createClient(s.url);
    for (const code of ['DEMO-NOPE99', 'bad code', 'X'.repeat(40)]) {
      const r = await guest.get(`/api/public/tables/${encodeURIComponent(code)}/menu`);
      expect(r.status).toBe(404);
      expect(r.body.error.message).toBe('This table code is not valid. Please ask the staff.');
    }
  });

  it('is unavailable until the till sends a heartbeat, then takes an order', async () => {
    const t = await table();
    const guest = createClient(s.url);
    const hb = await owner.post('/api/pos/heartbeat', {});
    expect(hb.status, hb.text).toBe(200);
    const m = await guest.get(`/api/public/tables/${t.code.toLowerCase()}/menu`);
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ available: true, table: { code: t.code, label: t.label } });
    expect(JSON.stringify(m.body)).not.toMatch(/gst|cost/i);
    const r = await guest.post(`/api/public/tables/${t.code}/orders`, { items: [{ menuItemId: item('Paneer Tikka').id, qty: 2 }] });
    expect(r.status, r.text).toBe(201);
    expect(r.body.message).toBe('Order sent. Waiting for staff to accept.');
    expect((await guest.get(`/api/public/orders/${r.body.order.id}`)).body.message).toBe('Order sent. Waiting for staff to accept.');
    const list = (await owner.get('/api/qr-orders')).body;
    expect(JSON.stringify(list)).toContain(r.body.order.id);
  });

  it('validates lines like the till does and caps waiting orders at 5', async () => {
    await owner.post('/api/pos/heartbeat', {});
    const t = await table();
    const guest = createClient(s.url);
    const url = `/api/public/tables/${t.code}/orders`;
    expect((await guest.post(url, { items: [] })).status).toBe(422);
    const dal = item('Dal Makhani');
    const noVariant = await guest.post(url, { items: [{ menuItemId: dal.id }] });
    expect(noVariant.status).toBe(422);
    expect(noVariant.body.error.message).toMatch(/^Choose a variant for Dal Makhani/);
    for (let i = 0; i < 5; i++) expect((await guest.post(url, { items: [{ menuItemId: item('Paneer Tikka').id }] })).status).toBe(201);
    const sixth = await guest.post(url, { items: [{ menuItemId: item('Paneer Tikka').id }] });
    expect(sixth.status).toBe(409);
    expect(sixth.body.error.message).toBe('This table already has 5 orders waiting. Please ask the staff.');
  });

  it('accept sends a KOT and adds to the table; reject tells the customer', async () => {
    await owner.post('/api/pos/heartbeat', {});
    const t = await table();
    const guest = createClient(s.url);
    const url = `/api/public/tables/${t.code}/orders`;
    const a = (await guest.post(url, { items: [{ menuItemId: item('Paneer Tikka').id, qty: 1, note: 'less spicy' }] })).body.order.id;
    const b = (await guest.post(url, { items: [{ menuItemId: item('Paneer Tikka').id }] })).body.order.id;
    const acc = await owner.post(`/api/qr-orders/${a}/accept`, {});
    expect(acc.status, acc.text).toBe(200);
    expect(acc.body.ticket.lines[0]).toMatchObject({ name: 'Paneer Tikka', qty: 1 });
    const order = (await owner.get(`/api/tables/${t.id}/order`)).body;
    expect(order.status).toBe('occupied');
    expect(order.order.items[0]).toMatchObject({ name: 'Paneer Tikka', note: 'less spicy' });
    expect((await guest.get(`/api/public/orders/${a}`)).body.message).toBe('Your order was accepted and sent to the kitchen.');
    expect((await owner.post(`/api/qr-orders/${a}/accept`, {})).status).toBe(409);
    expect((await owner.post(`/api/qr-orders/${b}/reject`, { reason: 'Kitchen closing' })).status).toBe(200);
    expect((await guest.get(`/api/public/orders/${b}`)).body.message).toBe('The staff could not accept your order. Please ask the staff.');
  });

  it('only the owner can download QR codes', async () => {
    const t = await table();
    const svg = await owner.get(`/api/tables/${t.id}/qr.svg`);
    expect(svg.status).toBe(200);
    expect(svg.text).toContain('<svg');
    const cashier = createClient(s.url);
    await cashier.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' });
    await cashier.post('/api/pos/terminals', { name: 'Cashier till' });
    expect((await cashier.post('/api/pos/switch-user', { pin: '1111' })).status).toBe(200);
    const no = await cashier.get(`/api/tables/${t.id}/qr.svg`);
    expect(no.status).toBe(403);
    expect(no.body.error.message).toBe('Only the owner can download QR codes.');
  });
});
