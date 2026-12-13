import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { tokenHash } from '../api/middleware/pos.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ids } from '../db/seed-data.ts';
import { seed, seedOutlet } from '../db/seed.ts';
import { migrateSqlite, openSqlite, seedOutletSqlite } from '../db/sqlite.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { createHub, type Hub } from './hub.ts';
import { ensureSyncTriggers, setMeta } from './store.ts';

/** Tax classes on the Windows app: offline billing with VAT, exempt and composition, and sync with the cloud. */
const DEAD = 'http://127.0.0.1:1';
const dir = () => mkdtempSync(join(tmpdir(), 'tableos-tax-hub-'));
type Job = { type: string; refId: string; preview: { lines: string[] } };

function local(h: Hub) {
  const c = createClient(h.url);
  const k = { 'x-tableos-local-key': h.localKey };
  return { get: (p: string) => c.get(p, k), post: (p: string, b: unknown = {}) => c.post(p, b, k) };
}
type Pc = ReturnType<typeof local>;

async function billOn(pc: Pc, lines: [string, number][]) {
  const t = (await pc.get('/api/tables')).body.tables.find((x: { status: string }) => x.status === 'free');
  const menu = (await pc.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { id: string; name: string; taxClass: string }[];
  for (const [name, qty] of lines) {
    const r = await pc.post(`/api/tables/${t.id}/items`, { menuItemId: menu.find((i) => i.name === name)!.id, qty });
    expect(r.status, r.text).toBe(201);
  }
  const r = await pc.post(`/api/tables/${t.id}/bill`, {});
  expect(r.status, r.text).toBe(201);
  const bill = (await pc.get(`/api/bills/${r.body.bill.id}`)).body.bill;
  const job = ((await pc.get('/api/print-jobs')).body.jobs as Job[]).find((j) => j.type === 'bill' && j.refId === bill.id)!;
  return { bill, text: job.preview.lines.join('\n'), menu };
}

describe('tax classes on the Windows app without internet', () => {
  const open: Hub[] = [];
  afterEach(async () => {
    for (const h of open.splice(0)) await h.stop().catch(() => {});
  });

  async function prepared(regime: 'regular' | 'composition' | 'unregistered') {
    const dataDir = dir();
    const db = openSqlite(join(dataDir, 'tableos.db'));
    migrateSqlite(db);
    ensureSyncTriggers(db);
    await seedOutletSqlite(db, 'DEMO');
    const terminalId = '00000000-0000-4000-8000-000000000002';
    db.prepare(`INSERT INTO terminals(id, restaurant_id, outlet_id, kind, name, token_hash) VALUES (?, ?, ?, 'hub', 'Billing PC', ?)`).run(
      terminalId, ids.restaurant('DEMO'), ids.outlet('DEMO'), tokenHash('tax-offline'),
    );
    db.prepare('UPDATE outlets SET hub_terminal_id = ? WHERE id = ?').run(terminalId, ids.outlet('DEMO'));
    for (const [k, v] of [['server_url', DEAD], ['token', 'tax-offline'], ['terminal_id', terminalId], ['restaurant_id', ids.restaurant('DEMO')], ['outlet_id', ids.outlet('DEMO')], ['pairing_code', '434343']] as const) {
      setMeta(db, k, v);
    }
    // As the cloud would send them: the restaurant's regime and the item classes (liquor under VAT, an exempt item).
    db.prepare('UPDATE restaurants SET tax_regime = ? WHERE id = ?').run(regime, ids.restaurant('DEMO'));
    db.prepare(`UPDATE menu_items SET tax_class = 'vat_2000', gst_rate = 0 WHERE id = ?`).run(ids.item('DEMO', 'Fresh Lime Soda'));
    db.prepare(`UPDATE menu_items SET tax_class = 'exempt', gst_rate = 0 WHERE id = ?`).run(ids.item('DEMO', 'Veg Biryani'));
    db.close();
    const h = await createHub({ dataDir, mode: 'existing', serverUrl: DEAD, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    open.push(h);
    const pc = local(h);
    expect((await pc.post('/api/pos/switch-user', { pin: '9999' })).status).toBe(200);
    return pc;
  }

  it('a regular restaurant: GST, exempt and VAT on one tax invoice, and in the day report', async () => {
    const pc = await prepared('regular');
    const { bill, text, menu } = await billOn(pc, [['Paneer Tikka', 2], ['Veg Biryani', 1], ['Fresh Lime Soda', 2]]);
    expect(Object.fromEntries(menu.map((i) => [i.name, i.taxClass]))).toMatchObject({ 'Paneer Tikka': 'gst_5', 'Veg Biryani': 'exempt', 'Fresh Lime Soda': 'vat_2000' });
    // 500.00 at 5 % (12.50 + 12.50), 280.00 exempt, 180.00 + 20 % VAT (36.00): 1,021.00.
    expect(bill).toMatchObject({ taxRegime: 'regular', subtotal: 96000, cgst: 1250, sgst: 1250, vat: 3600, total: 102100 });
    expect(bill.taxes).toEqual([{ rate: 5, taxable: 50000, cgst: 1250, sgst: 1250 }]);
    expect(bill.vatTotals).toEqual([{ rate: 20, taxable: 18000, vat: 3600 }]);
    for (const s of ['TAX INVOICE', 'CGST 2.5%', 'VAT 20%']) expect(text).toContain(s);
    const day = (await pc.get(`/api/reports/daily?from=${bill.businessDate}&to=${bill.businessDate}`)).body;
    expect(day.totals.vat).toBe(3600);
    expect(day.vatTotals).toEqual([{ rate: 20, taxable: 18000, vat: 3600 }]);
    expect(day.taxTotals).toEqual([{ rate: 5, taxable: 50000, cgst: 1250, sgst: 1250 }]);
  });

  it('composition offline: a bill of supply with no GST, VAT still charged', async () => {
    const pc = await prepared('composition');
    const { bill, text } = await billOn(pc, [['Paneer Tikka', 2], ['Fresh Lime Soda', 1]]);
    expect(bill).toMatchObject({ taxRegime: 'composition', cgst: 0, sgst: 0, vat: 1800, total: 60800, taxes: [] }); // 500.00 + 90.00 + 18.00 VAT
    expect(text).toContain('BILL OF SUPPLY');
    expect(text.replace(/\s+/g, ' ')).toContain('Composition taxable person, not eligible to collect tax on supplies');
    expect(text).not.toMatch(/CGST|TAX INVOICE/);
  });

  it('unregistered offline: no GSTIN and no GST on the bill', async () => {
    const pc = await prepared('unregistered');
    const { bill, text } = await billOn(pc, [['Paneer Tikka', 1]]);
    expect(bill).toMatchObject({ taxRegime: 'unregistered', cgst: 0, sgst: 0, total: 25000 });
    expect(text).toContain('BILL OF SUPPLY');
    expect(text).not.toContain('GSTIN');
  });
});

const hasDb = Boolean(process.env.DATABASE_URL);
const R = Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'Q');
const CODE = `X${R}`;
const OWNER = { email: `taxhub-${R.toLowerCase()}@test.test`, password: 'tax-hub-owner-pass' };

describe.skipIf(!hasDb)('tax classes between the hub and the cloud', () => {
  let cloud: TestServer;
  let owner: ReturnType<typeof createClient>;
  const hubs: Hub[] = [];
  async function hub(mode: 'restore' | 'existing', dataDir: string, serverUrl = cloud.url) {
    const h = await createHub({ dataDir, mode, serverUrl, ...OWNER, port: 0, host: '127.0.0.1', syncIntervalMs: 3_600_000 });
    hubs.push(h);
    return h;
  }

  beforeAll(async () => {
    await seed();
    const db = await getOwnerPool().connect();
    try {
      await seedOutlet(db, {
        key: CODE,
        restaurant: { name: 'Tax Hub Bar', address: '2 Test Road, Pune 411001', gstin: `27${R}CD1234C1Z${R[0]}`, fssai: '11112222333355' },
        outlet: { code: CODE, name: 'Tax Hub Bar' },
        owner: { ...OWNER, name: 'Tara', staffName: 'Tara', pin: '9191' },
        staff: [],
        tables: [1, 2, 3, 4].map((i) => ({ label: `X${i}`, seats: 2 })),
        categories: ['Bar'],
        items: [
          { name: 'Peanuts', category: 'Bar', pricePaise: 15000, gstRate: 5 },
          { name: 'Gin 60ml', category: 'Bar', pricePaise: 40000, gstRate: 5 },
        ],
        invitations: [],
      });
      await db.query(`UPDATE menu_items SET tax_class = 'vat_2000', gst_rate = 0, updated_at = now() WHERE name = 'Gin 60ml' AND restaurant_id = $1`, [ids.restaurant(CODE)]);
    } finally {
      db.release();
    }
    cloud = await startTestServer();
    owner = createClient(cloud.url);
    expect((await owner.post('/api/auth/sign-in/email', OWNER)).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Browser' })).status).toBe(201);
  }, 60_000);
  afterAll(async () => {
    for (const h of hubs) await h.stop().catch(() => {});
    await cloud?.close();
  });

  it('VAT bills made offline sync with the same tax; a regime change in the cloud reaches the hub', async () => {
    const dataDir = dir();
    const first = await hub('restore', dataDir);
    await first.stop();
    const off = await hub('existing', dataDir, DEAD);
    const pc = local(off);
    expect((await pc.post('/api/pos/switch-user', { pin: '9191' })).status).toBe(200);
    const { bill } = await billOn(pc, [['Peanuts', 1], ['Gin 60ml', 2]]);
    expect(bill).toMatchObject({ taxRegime: 'regular', cgst: 375, sgst: 375, vat: 16000, total: 111800 });
    await off.stop();

    const on = await hub('existing', dataDir);
    await on.sync();
    expect(await on.syncStatus()).toBe('All changes synced');
    const cloudBill = (await owner.get(`/api/bills/${bill.id}`)).body.bill;
    for (const k of ['invoice', 'taxRegime', 'subtotal', 'taxable', 'cgst', 'sgst', 'vat', 'total', 'taxes', 'vatTotals', 'lines']) expect(cloudBill[k], k).toEqual(bill[k]);

    await getOwnerPool().query(`UPDATE restaurants SET tax_regime = 'composition', updated_at = now() WHERE id = $1`, [ids.restaurant(CODE)]);
    await on.sync();
    const pc2 = local(on);
    expect((await pc2.post('/api/pos/switch-user', { pin: '9191' })).status).toBe(200);
    const after = await billOn(pc2, [['Peanuts', 1], ['Gin 60ml', 1]]);
    expect(after.bill).toMatchObject({ taxRegime: 'composition', cgst: 0, sgst: 0, vat: 8000, total: 63000 });
    expect(after.text).toContain('BILL OF SUPPLY');
    await on.sync();
    expect((await owner.get(`/api/bills/${after.bill.id}`)).body.bill).toMatchObject({ taxRegime: 'composition', vat: 8000, total: 63000 });
  });
});
