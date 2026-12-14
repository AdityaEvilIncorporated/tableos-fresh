import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { encodeDocument } from '../escpos/documents.ts';
import { billToDoc, type BillLike } from '../shared/bill-doc.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';

/**
 * Golden day: a GST-registered restaurant bills a day through the API (mixed rates, percent and flat discounts,
 * split payments, a void and a refund). Bills, invoice numbers, printed receipts, the daily report and the day
 * summary were recorded from the GST-only code (main at PR #24) and must stay exactly the same.
 * Fields added later are allowed only with their default values (see `added`).
 * Regenerate only on purpose: GOLDEN_WRITE=1 npx vitest run src/api/tax-golden.test.ts
 */
const FILE = join(dirname(fileURLToPath(import.meta.url)), '__golden__', 'tax-day.json');
const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;
type Json = unknown;

type Extra = { path: string; key: string; value: Json; parent: Record<string, Json> };
/** Keys a newer bill or report may add, with the value every GST-only bill must have. */
const added: Record<string, (e: Extra) => Json> = {
  taxRegime: () => 'regular',
  vat: () => 0,
  vatTotals: () => [],
  taxClass: (e) => `gst_${e.parent.gstRate}`, // a GST line's class is GST at its rate
};

/** Keep only the keys the golden record has (new keys are checked against `added` instead). */
function project(now: Json, golden: Json, path: string, extra: Extra[]): Json {
  if (Array.isArray(golden) && Array.isArray(now)) return now.map((v, i) => project(v, golden[i], `${path}[${i}]`, extra));
  if (golden && now && typeof golden === 'object' && typeof now === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(now as Record<string, Json>)) {
      if (k in (golden as object)) out[k] = project(v, (golden as Record<string, Json>)[k], `${path}.${k}`, extra);
      else extra.push({ path: `${path}.${k}`, key: k, value: v, parent: now as Record<string, Json> });
    }
    return out;
  }
  return now;
}

describe.skipIf(!hasDb)('golden GST day through the API (identical to the GST-only code)', () => {
  let s: TestServer;
  let owner: Api;
  let code: string, gstin: string, fssai: string;
  const D = '2026-09-17';
  const at = (hhmm: string) => `${D}T${hhmm}:00Z`;
  const clock = (iso: string | null) => owner.post('/api/test/clock', { now: iso });
  const items: Record<string, string> = {};
  const result: Record<string, Json> = {};

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    const admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    code = rnd(4);
    gstin = `08${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;
    fssai = rnd(14, '0123456789');
    const email = `gold-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: 'Golden Thali House', address: '9 Civil Lines, Jaipur 302006', gstin, fssai, ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    const token = String(created.body.inviteLink).split('/invite/')[1];
    expect((await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'gold-owner-pass-1', confirmPassword: 'gold-owner-pass-1', pin: '7101' })).status).toBe(201);
    owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'gold-owner-pass-1' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Gold till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '7101' })).status).toBe(200);
    const cat = (await owner.post('/api/categories', { name: 'Menu' })).body.category.id;
    for (const [name, pricePaise, gstRate] of [
      ['Plain Water', 2000, 0], ['Veg Thali', 23456, 5], ['Paneer Lababdar', 31999, 5], ['Packaged Juice', 7777, 12],
      ['Mocktail', 18950, 18], ['Hookah Mint', 99999, 18],
    ] as [string, number, number][]) {
      const r = await owner.post('/api/menu/items', { categoryId: cat, name, pricePaise, gstRate });
      expect(r.status, r.text).toBe(201);
      items[name] = r.body.item.id;
    }
  }, 60_000);

  afterAll(async () => {
    if (owner) await clock(null);
    await s?.close();
  });

  const norm = (v: Json) => JSON.parse(JSON.stringify(v).replaceAll(code, 'GOLD').replaceAll(code.toLowerCase(), 'gold').replace(/(T\d\d:\d\d:\d\d)\.\d{3}Z/g, '$1.000Z').replaceAll(gstin, '08GOLDN0000G1Z0').replaceAll(fssai, '00000000000000'));
  const scrub = (b: Record<string, Json>) => {
    const { id: _i, tableId: _t, orderId: _o, ...rest } = b;
    const strip = (xs: Json) => (xs as Record<string, Json>[]).map(({ id: _x, ...r }) => r);
    return norm({ ...rest, payments: strip(rest.payments), refunds: strip(rest.refunds) });
  };

  async function billTable(n: number, lines: [string, number][], body: Record<string, Json>) {
    const t = (await owner.post('/api/tables', { label: `G${n}` })).body.table;
    for (const [name, qty] of lines) expect((await owner.post(`/api/tables/${t.id}/items`, { menuItemId: items[name], qty })).status).toBe(201);
    const preview = await owner.post(`/api/tables/${t.id}/bill/preview`, body);
    expect(preview.status, preview.text).toBe(200);
    const r = await owner.post(`/api/tables/${t.id}/bill`, body);
    expect(r.status, r.text).toBe(201);
    return { id: r.body.bill.id as string, preview: preview.body };
  }

  it('bills the golden day', async () => {
    await clock(at('04:30'));
    expect((await owner.post('/api/shifts/open', { openingCash: 100000 })).status).toBe(201);
    const bills: { id: string; preview: Json }[] = [];
    await clock(at('06:01'));
    bills.push(await billTable(1, [['Plain Water', 2], ['Veg Thali', 3], ['Packaged Juice', 1], ['Mocktail', 2]], {}));
    await clock(at('06:42'));
    bills.push(await billTable(2, [['Paneer Lababdar', 2], ['Hookah Mint', 1], ['Packaged Juice', 3]], { discount: { type: 'percent', value: 7 } }));
    await clock(at('07:13'));
    bills.push(await billTable(3, [['Veg Thali', 1], ['Mocktail', 1]], { discount: { type: 'amount', value: 1234 } }));
    await clock(at('08:20'));
    bills.push(await billTable(4, [['Veg Thali', 11], ['Paneer Lababdar', 7], ['Hookah Mint', 3], ['Plain Water', 9]], { discount: { type: 'percent', value: 13 } }));
    await clock(at('09:05'));
    bills.push(await billTable(5, [['Plain Water', 1]], {}));
    await clock(at('10:10'));
    bills.push(await billTable(6, [['Packaged Juice', 1]], { discount: { type: 'amount', value: 7700 } }));

    const pay = (id: string, body: Record<string, Json>) => owner.post(`/api/bills/${id}/payments`, body);
    await clock(at('10:30'));
    expect((await pay(bills[0].id, { method: 'cash', received: 200000 })).status).toBe(201);
    expect((await pay(bills[1].id, { method: 'card', amount: 50000, reference: 'TXN1' })).status).toBe(201);
    expect((await pay(bills[1].id, { method: 'upi', reference: 'UPI1' })).status).toBe(201);
    expect((await owner.post(`/api/bills/${bills[2].id}/void`, { reason: 'Wrong table' })).status).toBe(200);
    expect((await pay(bills[3].id, { method: 'cash' })).status).toBe(201);
    expect((await owner.post(`/api/bills/${bills[3].id}/refund`, { amount: 12345, method: 'cash', reason: 'Cold food' })).status).toBe(201);
    expect((await pay(bills[4].id, { method: 'upi' })).status).toBe(201);
    expect((await pay(bills[5].id, { method: 'cash' })).status).toBe(201);
    await clock(at('16:00'));

    const full = [];
    for (const b of bills) full.push((await owner.get(`/api/bills/${b.id}`)).body.bill);
    result.bills = full.map(scrub);
    result.previews = norm(bills.map((b) => b.preview));
    result.receipts = full.map((b) => createHash('sha256').update(encodeDocument(billToDoc(norm(b) as BillLike))).digest('hex'));
    const jobs = (await owner.get('/api/print-jobs')).body.jobs as { type: string; refId: string; preview: { lines: string[] } }[];
    result.printed = norm(bills.map((b) => jobs.find((j) => j.type === 'bill' && j.refId === b.id)!.preview.lines));
    const list = (await owner.get(`/api/bills?date=${D}`)).body.bills as Record<string, Json>[];
    result.list = norm(list.map(({ id: _i, ...r }) => r));
    result.daily = norm((await owner.get(`/api/reports/daily?from=${D}&to=${D}`)).body);
    const { shifts: _s, ...summary } = (await owner.get(`/api/reports/summary?date=${D}`)).body;
    result.summary = norm(summary);
  });

  it('matches the golden record', () => {
    if (process.env.GOLDEN_WRITE === '1') {
      mkdirSync(dirname(FILE), { recursive: true });
      writeFileSync(FILE, `${JSON.stringify(result, null, 1)}\n`);
      return;
    }
    const golden = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Json>;
    const extra: Extra[] = [];
    const now = project(result, golden, '$', extra);
    expect(now).toEqual(golden);
    // Receipts and printed lines are compared whole above: byte-for-byte the same.
    for (const e of extra) {
      expect(e.key in added, `new field ${e.path}`).toBe(true);
      expect(e.value, `new field ${e.path}`).toEqual(added[e.key](e));
    }
    expect(extra.length).toBeGreaterThan(0); // the new fields are there, with GST-only values
  });
});
