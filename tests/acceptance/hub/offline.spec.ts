import { test, expect } from '@playwright/test';
import { createServer, Server } from 'node:net';
import { startDemoHub, startHub, hubPin, phoneClient, freshDir } from '../fixtures/hub.ts';
import { Api, addItem, billTable, billOf, pay, send, findByName, tableStatus, menuItem, uniq } from '../fixtures/api.ts';

const DEAD = 'http://localhost:1'; // nothing listens: the internet is down

async function offlineHub(dataDir = freshDir()) {
  const online = await startDemoHub({ dataDir });
  await online.stop();
  return startHub({ dataDir, serverUrl: DEAD, mode: 'existing' });
}
async function freeTable(api: Api) {
  const r = await api.get('/api/tables');
  const rows: any[] = r.body.tables ?? r.body;
  const t = rows.find((x) => x.status === 'free');
  return t.id as string;
}

test('full flow works with the cloud unreachable; adding an item is fast', async () => {
  const h = await offlineHub();
  try {
    await hubPin(h, '1111');
    await h.api.post('/api/shifts/close', { countedCash: 0 });
    expect((await h.api.post('/api/shifts/open', { openingCash: 100000 })).status).toBeLessThan(300);
    const tid = await freeTable(h.api);
    expect((await addItem(h.api, tid, 'Paneer Tikka')).status).toBeLessThan(300);
    expect((await send(h.api, tid)).text).toContain('Sent to kitchen');
    const b = billOf(await billTable(h.api, tid));
    expect(b.total).toBe(26300);
    expect(b.invoice ?? b.invoiceNumber).toMatch(/^DEMO\/\d{4}\/\d{6}$/);
    expect((await pay(h.api, b.id, 'cash', 26300)).text).toContain('Payment recorded');
    const close = await h.api.post('/api/shifts/close', { countedCash: 126300 });
    expect(close.text).toContain('Shift closed');

    const t2 = await freeTable(h.api);
    const item = await menuItem(h.api, 'Veg Biryani');
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const s = performance.now();
      const r = await h.api.post(`/api/tables/${t2}/items`, { menuItemId: item.id, qty: 1 });
      times.push(performance.now() - s);
      expect(r.status).toBeLessThan(300);
    }
    times.sort((a, c) => a - c);
    expect((times[9] + times[10]) / 2).toBeLessThan(300);
  } finally { await h.stop(); }
});

test('phones need the pairing code; a wrong code is refused; then PIN works', async () => {
  const h = await startDemoHub();
  try {
    const phone = await phoneClient(h);
    const no = await phone.post('/api/pos/switch-user', { pin: '3333' });
    expect(no.status).toBe(401);
    expect(no.body.error.message).toBe('Enter the pairing code shown on the billing PC.');
    const wrong = await phone.post('/api/pair', { code: h.pairingCode === '000000' ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.message).toBe('That pairing code is not correct. Check the code on the billing PC.');
    expect((await phone.post('/api/pair', { code: h.pairingCode })).status).toBeLessThan(300);
    expect((await phone.post('/api/pos/switch-user', { pin: '3333' })).status).toBeLessThan(300);
    expect(JSON.stringify((await phone.get('/api/me')).body)).toContain('Ravi');
  } finally { await h.stop(); }
});

test('data survives a hard kill', async () => {
  const dataDir = freshDir();
  let h = await startDemoHub({ dataDir });
  let h2: any;
  try {
    await hubPin(h, '1111');
    const tid = await freeTable(h.api);
    await addItem(h.api, tid, 'Paneer Tikka');
    const b = billOf(await billTable(h.api, tid));
    const inv = b.invoice ?? b.invoiceNumber;
    await h.kill();
    h2 = await startHub({ dataDir, mode: 'existing' });
    await hubPin(h2, '1111');
    const bills = await h2.api.get('/api/bills');
    expect(bills.text).toContain(inv);
    expect(await tableStatus(h2.api, tid)).toBe('billed');
  } finally { await h2?.stop(); await h.stop().catch(() => {}); }
});

function fakePrinter(listen = 0) {
  const chunks: Buffer[] = [];
  const server = createServer((s) => { s.on('data', (d) => chunks.push(d)); });
  return new Promise<{ server: Server; port: number; data: () => Buffer }>((res) =>
    server.listen(listen, '127.0.0.1', () => res({ server, port: (server.address() as any).port, data: () => Buffer.concat(chunks) })));
}

test('network printing sends the exact KOT bytes; refused connection fails and Retry succeeds later', async () => {
  const h = await startDemoHub();
  const p = await fakePrinter();
  const port = p.port;
  let p2: Awaited<ReturnType<typeof fakePrinter>> | undefined;
  try {
    await hubPin(h, '9999');
    const set = await h.api.put('/api/settings/printer', { mode: 'network', ip: '127.0.0.1', port });
    expect(set.status, set.text).toBeLessThan(300);
    const tid = await freeTable(h.api);
    await addItem(h.api, tid, 'Paneer Tikka', { qty: 2, note: uniq('n') });
    await send(h.api, tid);
    const list = async () => ((await h.api.get('/api/print-jobs')).body.jobs ?? (await h.api.get('/api/print-jobs')).body) as any[];
    const kot = (await list()).find((j) => j.type === 'kot');
    expect(kot.status).toBe('printed');
    const bytes = await h.api.ctx.get(`/api/print-jobs/${kot.id}/escpos`);
    await new Promise((r) => setTimeout(r, 300));
    expect(p.data().equals(await bytes.body())).toBe(true);

    p.server.close();
    const t2 = await freeTable(h.api);
    await addItem(h.api, t2, 'Veg Biryani');
    await send(h.api, t2);
    const failed = (await list()).find((j) => j.status === 'failed');
    expect(failed.error).toContain('refused the connection');
    p2 = await fakePrinter(port);
    expect((await h.api.post(`/api/print-jobs/${failed.id}/retry`)).status).toBeLessThan(300);
    expect((await list()).find((j) => j.id === failed.id).status).toBe('printed');
  } finally {
    p.server.close(); p2?.server.close();
    await h.api.put('/api/settings/printer', { mode: 'virtual' }).catch(() => {});
    await h.stop();
  }
  void findByName;
});
