import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../db/seed.ts';
import { CLOUD_NETWORK_MESSAGE } from '../escpos/index.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();
type Api = ReturnType<typeof createClient>;
type Job = { id: string; type: string; status: string; error: string | null; reprint: boolean; refId: string; preview: { lines: string[] } };

describe.skipIf(!hasDb)('print jobs', () => {
  let s: TestServer;
  let owner: Api;
  let cafe: Api;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    owner = await till('owner@demo.test', 'demo-owner-pass', '9999');
    cafe = await till('cafe-owner@demo.test', 'cafe-owner-pass', '8888');
  }, 30_000);
  afterAll(async () => {
    await cafe.put('/api/settings/printer', { mode: 'virtual' });
    await s.close();
  });

  async function till(email: string, password: string, pin: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Print till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    return api;
  }
  async function itemId(api: Api, name: string) {
    const menu = (await api.get('/api/menu')).body;
    return menu.categories.flatMap((c: { items: { id: string; name: string }[] }) => c.items).find((i: { name: string }) => i.name === name).id as string;
  }
  async function sentTable(api: Api, item: string, note?: string) {
    const t = (await api.post('/api/tables', { label: `P${tag()}` })).body.table;
    expect((await api.post(`/api/tables/${t.id}/items`, { menuItemId: await itemId(api, item), qty: 2, note })).status).toBe(201);
    const sent = await api.post(`/api/tables/${t.id}/send`, {});
    expect(sent.status, sent.text).toBe(200);
    return { table: t as { id: string; label: string }, ticket: sent.body.ticket as { id: string; number: number } };
  }
  const jobs = async (api: Api) => (await api.get('/api/print-jobs')).body.jobs as Job[];

  it('sending prints a KOT with the spec layout; cancelling prints a CANCELLED ticket', async () => {
    const { table, ticket } = await sentTable(owner, 'Paneer Tikka', 'less spicy');
    const kot = (await jobs(owner)).find((j) => j.refId === ticket.id)!;
    expect(kot).toMatchObject({ type: 'kot', status: 'printed', error: null, reprint: false });
    const text = kot.preview.lines.join('\n');
    expect(text).toContain(`KOT #${ticket.number}   Table ${table.label}`);
    expect(text).toContain('2 x Paneer Tikka');
    expect(text).toContain('Note: less spicy');
    const line = (await owner.get(`/api/tables/${table.id}/order`)).body.order.items[0];
    const c = await owner.post(`/api/order-items/${line.id}/cancel`, { reason: 'Guest left' });
    expect(c.status, c.text).toBe(200);
    const cancel = (await jobs(owner)).find((j) => j.refId === c.body.ticket.id)!;
    expect(cancel.type).toBe('cancel');
    expect(cancel.preview.lines.join('\n')).toMatch(/CANCEL/);
  });

  it('issuing a bill prints it; reprints start with *** REPRINT ***; bytes start with ESC @', async () => {
    const { table, ticket } = await sentTable(owner, 'Paneer Tikka');
    const bill = (await owner.post(`/api/tables/${table.id}/bill`, {})).body.bill;
    const job = (await jobs(owner)).find((j) => j.type === 'bill' && j.refId === bill.id)!;
    expect(job.preview.lines.find((l) => l.includes('TOTAL'))).toContain('Rs. 525.00');
    const rb = await owner.post(`/api/bills/${bill.id}/reprint`, {});
    expect(rb.status).toBe(201);
    expect(rb.body.job.preview.lines[0].trim()).toBe('*** REPRINT ***');
    const rk = await owner.post(`/api/kitchen-tickets/${ticket.id}/reprint`, {});
    expect(rk.body.job).toMatchObject({ type: 'kot', reprint: true });
    expect(rk.body.job.preview.lines[0].trim()).toBe('*** REPRINT ***');
    const raw = await fetch(`${s.url}/api/print-jobs/${job.id}/escpos`, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    const bytes = new Uint8Array(await raw.arrayBuffer());
    expect([...bytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
  });

  it('network mode in the cloud fails at once, keeps the order, and Retry uses the current settings', async () => {
    expect((await cafe.put('/api/settings/printer', { mode: 'network', ip: '192.168.1.50' })).body).toMatchObject({ mode: 'network', ip: '192.168.1.50', port: 9100 });
    const { table, ticket } = await sentTable(cafe, 'Cold Coffee');
    const failed = (await jobs(cafe)).find((j) => j.refId === ticket.id)!;
    expect(failed).toMatchObject({ status: 'failed', error: CLOUD_NETWORK_MESSAGE });
    expect((await cafe.get(`/api/tables/${table.id}/order`)).body.status).toBe('occupied');
    expect((await cafe.post(`/api/print-jobs/${failed.id}/retry`, {})).body.job.status).toBe('failed');
    const test = await cafe.post('/api/settings/printer/test', {});
    expect(test.body.job.status).toBe('failed');
    await cafe.put('/api/settings/printer', { mode: 'virtual' });
    expect((await cafe.post(`/api/print-jobs/${failed.id}/retry`, {})).body.job).toMatchObject({ status: 'printed', error: null });
    expect((await cafe.post(`/api/print-jobs/${failed.id}/retry`, {})).status).toBe(409);
    // Jobs are per outlet.
    expect((await jobs(owner)).some((j) => j.id === failed.id)).toBe(false);
  });

  it('settings validation, test print and permissions', async () => {
    const bad = await owner.put('/api/settings/printer', { mode: 'network', ip: '999.1.1.1' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toBe('Enter an IPv4 address like 192.168.1.50.');
    expect((await owner.put('/api/settings/printer', { mode: 'network', ip: '10.0.0.5', port: 70000 })).status).toBe(422);
    const t = await owner.post('/api/settings/printer/test', {});
    expect(t.status).toBe(201);
    expect(t.body.job.preview.lines.join('\n')).toContain('TEST PRINT');
    expect((await owner.get('/api/settings/printer')).body.testedAt).toBeTruthy();
    const cashier = await till('owner@demo.test', 'demo-owner-pass', '1111');
    const no = await cashier.put('/api/settings/printer', { mode: 'virtual' });
    expect(no.status).toBe(403);
    expect(no.body.error.message).toBe('Only the owner can change printer settings.');
    expect((await cashier.get('/api/print-jobs')).status).toBe(200);
  });
});
