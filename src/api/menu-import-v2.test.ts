import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeSheet } from '../core/xlsx.ts';
import { seed } from '../db/seed.ts';
import { setExtractor } from '../services/menu-photo.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetPhotoLimit } from './routes/menu.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();

describe.skipIf(!hasDb)('fast menu import', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => {
    setExtractor(null);
    return s.close();
  });

  async function till(pin: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', { name: 'Test till' })).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    return api;
  }
  const raw = (api: TestClient, path: string, data: Buffer, type: string, extra: Record<string, string> = {}) =>
    fetch(s.url + path, {
      method: 'POST',
      headers: { 'content-type': type, cookie: [...api.cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...extra },
      body: new Uint8Array(data),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  it('only the owner or manager can use it; cashiers are refused', async () => {
    const cashier = await till('1111');
    expect((await cashier.get('/api/menu/import/options')).status).toBe(403);
    expect((await cashier.post('/api/menu/import/rows', { rows: [] })).status).toBe(403);
  });

  it('reads an Excel file, saves reviewed rows all at once, and refuses rows with problems', async () => {
    const o = await till('9999');
    const cat = `Xl ${tag()}`;
    const x = await raw(o, '/api/menu/import/xlsx', writeSheet('Menu', [['Item Name', 'Rate', 'Section'], ['Kadhai Paneer', '260', cat]]), 'application/octet-stream');
    expect(x.status).toBe(200);
    expect(x.body.cells).toEqual([['Item Name', 'Rate', 'Section'], ['Kadhai Paneer', '260', cat]]);
    const bad = await raw(o, '/api/menu/import/xlsx', Buffer.from('hello'), 'application/octet-stream');
    expect(bad.status).toBe(400);

    const rows = [
      { category: cat, item: 'Kadhai Paneer', variant: '', price: '260', gst_rate: '', addons: '' },
      { category: cat, item: 'Butter Roti', variant: '', price: '0', gst_rate: '5', addons: '' },
    ];
    const refused = await o.post('/api/menu/import/rows', { rows, source: 'file' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).toBe('1 row needs fixing. Nothing was saved.');
    expect(refused.body.error.rows[1].issues[0].text).toBe('Price is 0. Type the real price.');
    expect(JSON.stringify((await o.get('/api/menu')).body)).not.toContain(cat);

    rows[1].price = '25';
    const ok = await o.post('/api/menu/import/rows', { rows, source: 'file' });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.message).toBe('Menu imported: 1 categories, 2 items.');
    const menu = JSON.stringify((await o.get('/api/menu')).body);
    expect(menu).toContain('Kadhai Paneer');
    expect(menu).toContain('Butter Roti');
  });

  it('photo import: not set up without a key; with one, rows need "I checked every row" before saving; rate limited', async () => {
    const o = await till('9999');
    const img = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    setExtractor(null);
    const prev = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    expect((await o.get('/api/menu/import/options')).body.photo).toBe(false);
    const off = await raw(o, '/api/menu/import/photo', img, 'image/jpeg');
    expect(off.status).toBe(503);
    expect(off.body.error.message).toBe('Photo import is not set up on this server. Paste or upload a file instead.');
    if (prev) process.env.ANTHROPIC_API_KEY = prev;

    const cat = `Ph ${tag()}`;
    const seen: string[] = [];
    setExtractor(async (_d, type) => {
      seen.push(type);
      return [{ category: cat, item: 'Veg Biryani', variant: '', price: '220', gst_rate: '', addons: '' }];
    });
    expect((await o.get('/api/menu/import/options')).body.photo).toBe(true);
    expect((await raw(o, '/api/menu/import/photo', img, 'text/plain')).status).toBe(400);
    const read = await raw(o, '/api/menu/import/photo', img, 'image/jpeg');
    expect(read.status).toBe(200);
    expect(read.body.rows[0]).toMatchObject({ item: 'Veg Biryani', gst_rate: '5', issues: [{ level: 'warn', text: 'GST filled in as 5%. Check it.' }] });
    expect(seen).toEqual(['image/jpeg']);
    const rows = read.body.rows;
    const unchecked = await o.post('/api/menu/import/rows', { rows, source: 'photo' });
    expect(unchecked.status).toBe(422);
    expect(unchecked.body.error.code).toBe('not_checked');
    const saved = await o.post('/api/menu/import/rows', { rows, source: 'photo', checked: true });
    expect(saved.status, saved.text).toBe(200);

    resetPhotoLimit();
    for (let i = 0; i < 20; i++) expect((await raw(o, '/api/menu/import/photo', img, 'application/pdf')).status).toBe(200);
    const limited = await raw(o, '/api/menu/import/photo', img, 'application/pdf');
    expect(limited.status).toBe(429);
    resetPhotoLimit();
  });

  it('serves the sample CSV and Excel files', async () => {
    const o = await till('9999');
    const csv = await o.get('/api/menu/import/sample.csv');
    expect(csv.status).toBe(200);
    expect(csv.text.split('\n')[0]).toBe('category,item,variant,price,gst_rate,addons');
    const xl = await fetch(`${s.url}/api/menu/import/sample.xlsx`, { headers: { cookie: [...o.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    expect(xl.status).toBe(200);
    expect(Buffer.from(await xl.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
  });
});
