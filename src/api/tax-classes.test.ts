import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeTaxBill, parseTaxClass } from '../core/tax.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32, SEED_SUPPORT_ADMIN } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { checkRestaurant } from '../ops/integrity.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';
import { resetWizardLimit } from './routes/setup.ts';

/**
 * Tax-class model through the API, built for the largest setup first: a bar at level 5 (Automated) with every pack
 * (cafe, outlet, bar), two outlets and several tills, billing food under GST, exempt water and liquor under state VAT
 * (VAT items are set in the database: the menu does not offer VAT until alcohol billing ships), then composition and
 * unregistered billing. Then the smallest level still bills the same way with its features switched off.
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;
type Job = { id: string; type: string; refId: string; preview: { lines: string[] } };
const cls = (c: string) => parseTaxClass(c)!;

describe.skipIf(!hasDb)('tax classes: GST, VAT, exempt, inclusive, composition and unregistered', () => {
  let s: TestServer;
  let admin: Api;
  const D = '2027-03-02'; // after every pack and level change, which use today's date
  const at = (hhmm: string) => `${D}T${hhmm}:00Z`;

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    admin = await adminAs('admin@tableos.test', 'demo-admin-pass');
  }, 60_000);
  afterAll(async () => {
    await createClient(s.url).post('/api/test/clock', { now: null }).catch(() => {});
    await s?.close();
  });

  async function adminAs(email: string, password: string) {
    resetSignInLimits();
    resetAdminLimits();
    const a = createClient(s.url);
    expect((await a.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await a.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return a;
  }

  /** A restaurant with a GSTIN at the given level (null: no level, every built feature), owner on a till. */
  async function restaurant(opts: { level: number | null; businessType?: string; packs?: string[] }) {
    resetAdminLimits();
    const code = rnd(4);
    const email = `tax-${code.toLowerCase()}@example.test`;
    const gstin = `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Tax ${code} Bar`, address: '4 Linking Road, Mumbai 400050', gstin, fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code,
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.restaurant.id as string;
    if (opts.level !== null) {
      const lv = await admin.patch(`/api/admin/restaurants/${id}/level`, { level: opts.level, businessType: opts.businessType ?? null });
      expect(lv.status, lv.text).toBe(200);
    }
    for (const addonKey of opts.packs ?? []) {
      const p = await admin.post(`/api/admin/restaurants/${id}/addons`, { addonKey });
      expect(p.status, p.text).toBe(201);
    }
    const token = String(created.body.inviteLink).split('/invite/')[1];
    expect((await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'tax-owner-pass-1', confirmPassword: 'tax-owner-pass-1', pin: '5151' })).status).toBe(201);
    const till = async (pin = '5151', name = 'Till') => {
      const c = createClient(s.url);
      expect((await c.post('/api/auth/sign-in/email', { email, password: 'tax-owner-pass-1' })).status).toBe(200);
      expect((await c.post('/api/pos/terminals', { name })).status).toBe(201);
      const sw = await c.post('/api/pos/switch-user', { pin });
      expect(sw.status, sw.text).toBe(200);
      return c;
    };
    const owner = await till();
    return { id, code, gstin, email, owner, till };
  }

  async function menu(owner: Api, items: [string, number, number | null, string | null][]) {
    const cat = (await owner.post('/api/categories', { name: `Menu ${rnd(3)}` })).body.category.id;
    const ids: Record<string, string> = {};
    for (const [name, pricePaise, gstRate, taxClass] of items) {
      const r = await owner.post('/api/menu/items', { categoryId: cat, name, pricePaise, ...(gstRate === null ? {} : { gstRate }), ...(taxClass ? { taxClass } : {}) });
      expect(r.status, r.text).toBe(201);
      ids[name] = r.body.item.id;
    }
    return ids;
  }

  /** Until alcohol billing ships the menu does not offer VAT or tax-inclusive classes; set them as Wave 4 will. */
  const setClass = (itemId: string, taxClass: string) =>
    getOwnerPool().query(`UPDATE menu_items SET tax_class = $2, gst_rate = $3 WHERE id = $1`, [itemId, taxClass, cls(taxClass).kind === 'gst' ? cls(taxClass).rateBp / 100 : 0]);

  /** Bill the lines at a new table, or (label '') as an order without a table. */
  async function bill(api: Api, owner: Api, label: string, lines: [string, number][], ids: Record<string, string>, body: Record<string, unknown> = {}) {
    const t = label ? (await owner.post('/api/tables', { label })).body.table : (await owner.post('/api/counter-orders')).body.table;
    for (const [name, qty] of lines) {
      const r = await api.post(`/api/tables/${t.id}/items`, { menuItemId: ids[name], qty });
      expect(r.status, r.text).toBe(201);
    }
    const r = await api.post(`/api/tables/${t.id}/bill`, body);
    expect(r.status, r.text).toBe(201);
    return (await api.get(`/api/bills/${r.body.bill.id}`)).body.bill;
  }
  const printed = async (api: Api, billId: string) =>
    ((await api.get('/api/print-jobs')).body.jobs as Job[]).filter((j) => j.type === 'bill' && j.refId === billId)[0].preview.lines.join('\n');

  describe('level 5 bar with every pack', () => {
    let r: Awaited<ReturnType<typeof restaurant>>;
    let ids: Record<string, string>;
    let first: Record<string, any>;
    const order: [string, number][] = [['Paneer Tikka', 2], ['Virgin Mojito', 1], ['Mineral Water', 2], ['Whisky 60ml', 3], ['Craft Beer', 1]];

    beforeAll(async () => {
      r = await restaurant({ level: 5, businessType: 'bar', packs: ['cafe', 'outlet', 'bar'] });
      await r.owner.post('/api/test/clock', { now: at('06:00') });
      ids = await menu(r.owner, [
        ['Paneer Tikka', 32000, 5, null], ['Virgin Mojito', 18000, 18, null], ['Mineral Water', 2000, null, 'exempt'],
        ['Whisky 60ml', 45000, 0, null], ['Craft Beer', 42000, 0, null],
      ]);
      await setClass(ids['Whisky 60ml'], 'vat_2000');
      await setClass(ids['Craft Beer'], 'vat_2000_incl');
      expect((await r.owner.post('/api/shifts/open', { openingCash: 100000 })).status).toBe(201);
    }, 60_000);

    it('has level 5 with every pack on', async () => {
      const f = await r.owner.get('/api/features');
      expect(f.status, f.text).toBe(200);
      const on = Object.fromEntries((f.body.features as { key: string; on: boolean }[]).map((x) => [x.key, x.on]));
      for (const k of ['multiple_outlets', 'qr_menu_and_ordering', 'kitchen_screen_and_stations', 'full_reports', 'discounts_with_pin']) expect(on[k], k).toBe(true);
    });

    it('the menu offers GST rates and Exempt, and refuses VAT and tax-inclusive classes for now', async () => {
      const m = (await r.owner.get('/api/menu')).body.categories.flatMap((c: { items: unknown[] }) => c.items) as { name: string; taxClass: string; gstRate: number }[];
      expect(Object.fromEntries(m.map((i) => [i.name, [i.taxClass, i.gstRate]]))).toMatchObject({
        'Paneer Tikka': ['gst_5', 5], 'Virgin Mojito': ['gst_18', 18], 'Mineral Water': ['exempt', 0], 'Whisky 60ml': ['vat_2000', 0], 'Craft Beer': ['vat_2000_incl', 0],
      });
      const cat = (await r.owner.post('/api/categories', { name: 'Later' })).body.category.id;
      for (const taxClass of ['vat_2000', 'gst_5_incl']) {
        const bad = await r.owner.post('/api/menu/items', { categoryId: cat, name: `X ${taxClass}`, pricePaise: 1000, taxClass });
        expect(bad.status).toBe(422);
        expect(bad.body.error.fields.taxClass).toBe('VAT and tax-inclusive prices are not available yet. Choose a GST rate or Exempt.');
      }
      expect((await r.owner.post('/api/menu/items', { categoryId: cat, name: 'Y', pricePaise: 1000, taxClass: 'gst_7' })).status).toBe(422);
      expect((await r.owner.post('/api/menu/items', { categoryId: cat, name: 'Z', pricePaise: 1000, taxClass: 'exempt', gstRate: 5 })).status).toBe(422);
      // A GST rate turns an exempt item back into a GST item.
      const ex = await r.owner.post('/api/menu/items', { categoryId: cat, name: 'Tender Coconut', pricePaise: 6000, taxClass: 'exempt' });
      expect(ex.body.item).toMatchObject({ taxClass: 'exempt', gstRate: 0 });
      const back = await r.owner.patch(`/api/menu/items/${ex.body.item.id}`, { gstRate: 5 });
      expect(back.status, back.text).toBe(200);
      expect(back.body.item).toMatchObject({ taxClass: 'gst_5', gstRate: 5 });
      const again = await r.owner.patch(`/api/menu/items/${ex.body.item.id}`, { taxClass: 'exempt' });
      expect(again.body.item).toMatchObject({ taxClass: 'exempt', gstRate: 0 });
      const rename = await r.owner.patch(`/api/menu/items/${ex.body.item.id}`, { name: 'Tender Coconut Water' });
      expect(rename.body.item).toMatchObject({ taxClass: 'exempt', gstRate: 0 });
    });

    it('a food and liquor bill: GST per rate, exempt water, VAT on liquor, one tax invoice', async () => {
      const preview = await (async () => {
        const t = (await r.owner.post('/api/tables', { label: 'V1' })).body.table;
        for (const [name, qty] of order) expect((await r.owner.post(`/api/tables/${t.id}/items`, { menuItemId: ids[name], qty })).status).toBe(201);
        const p = await r.owner.post(`/api/tables/${t.id}/bill/preview`, { discount: { type: 'percent', value: 10 } });
        expect(p.status, p.text).toBe(200);
        const b = await r.owner.post(`/api/tables/${t.id}/bill`, { discount: { type: 'percent', value: 10 } });
        expect(b.status, b.text).toBe(201);
        first = (await r.owner.get(`/api/bills/${b.body.bill.id}`)).body.bill;
        return p.body;
      })();
      const want = computeTaxBill(
        [
          { amount: 64000, taxClass: cls('gst_5') }, { amount: 18000, taxClass: cls('gst_18') }, { amount: 4000, taxClass: cls('exempt') },
          { amount: 135000, taxClass: cls('vat_2000') }, { amount: 42000, taxClass: cls('vat_2000_incl') },
        ],
        { type: 'percent', value: 10 },
        'regular',
      );
      for (const b of [preview, first]) {
        expect(b).toMatchObject({ taxRegime: 'regular', subtotal: 263000, discount: 26300, taxable: want.taxable, cgst: want.cgst, sgst: want.sgst, vat: want.vat, total: want.total });
        expect(b.taxes).toEqual(want.taxes);
        expect(b.vatTotals).toEqual(want.vatTotals);
      }
      expect(first.taxes.map((t: { rate: number }) => t.rate)).toEqual([5, 18]); // no exempt or VAT rows under GST
      expect(first.vatTotals).toEqual([{ rate: 20, taxable: 121500 + 31500, vat: 24300 + 6300 }]);
      expect(first.lines.map((l: { taxClass: string }) => l.taxClass)).toEqual(['gst_5', 'gst_18', 'exempt', 'vat_2000', 'vat_2000_incl']);
      expect(first.total).toBe(Math.round((first.taxable + first.cgst + first.sgst + first.vat) / 100) * 100);
      const text = await printed(r.owner, first.id);
      for (const line of ['TAX INVOICE', `GSTIN: ${r.gstin}`, 'CGST 2.5%', 'SGST 9%', 'VAT 20%']) expect(text).toContain(line);
      expect(text).toMatch(/VAT 20%\s+306\.00/);
      expect(text).not.toContain('Composition');
    });

    it('several tills bill at once: consecutive invoice numbers, every bill adds up', async () => {
      const tills = await Promise.all(['5151', '5151', '5151'].map((p, i) => r.till(p, `Bar till ${i + 2}`)));
      const lines: [string, number][] = [['Whisky 60ml', 1], ['Paneer Tikka', 1], ['Mineral Water', 1]];
      const out = await Promise.all(tills.flatMap((t, i) => [0, 1].map((k) => bill(t, r.owner, `P${i}${k}`, lines, ids))));
      const seqs = out.map((b) => Number(b.invoice.split('/')[2])).sort((a, b) => a - b);
      expect(seqs).toEqual(Array.from({ length: 6 }, (_, i) => seqs[0] + i));
      for (const b of out) expect(b).toMatchObject({ vat: 9000, cgst: 800, sgst: 800, total: 89600 });
      for (const c of await getOwnerPool().query(`SELECT 1`).then(() => checkRestaurant(getOwnerPool(), r.id))) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
    });

    it('a second outlet: the chain tax report shows GST per outlet and VAT apart', async () => {
      resetAdminLimits();
      const code2 = rnd(4);
      const o = await admin.post(`/api/admin/restaurants/${r.id}/outlets`, { name: 'Tax Bar Juhu', code: code2 });
      expect(o.status, o.text).toBe(201);
      const outlets = (await r.owner.get('/api/pos/outlets')).body.outlets as { id: string; code: string }[];
      const two = await r.till('5151', 'Juhu till');
      const sw = await two.post('/api/pos/switch-outlet', { outletId: outlets.find((x) => x.code === code2)!.id, pin: '5151' });
      expect(sw.status, sw.text).toBe(200);
      const juhu = await menu(two, [['Masala Peanuts', 15000, 5, null], ['Rum 60ml', 30000, 0, null]]);
      await setClass(juhu['Rum 60ml'], 'vat_2000');
      const b = await bill(two, two, 'J1', [['Masala Peanuts', 1], ['Rum 60ml', 2]], juhu);
      expect(b).toMatchObject({ cgst: 375, sgst: 375, vat: 12000, total: 87800 });
      const rep = await r.owner.get(`/api/owner/reports?from=${D}&to=${D}`);
      expect(rep.status, rep.text).toBe(200);
      const byOutlet = Object.fromEntries((rep.body.taxByOutlet as { outlet: { code: string }; rates: { rate: number }[] }[]).map((x) => [x.outlet.code, x.rates.map((t) => t.rate)]));
      expect(byOutlet[code2]).toEqual([5]);
      expect(byOutlet[r.code]).toEqual([5, 18]);
      expect(rep.body.vatTotals).toEqual([{ rate: 20, taxable: 153000 + 6 * 45000 + 60000, vat: 30600 + 6 * 9000 + 12000 }]);
      expect(rep.body.totals.vat).toBe(30600 + 6 * 9000 + 12000);
    });

    it('composition: bills of supply with no GST; VAT stays; issued bills keep their tax', async () => {
      const support = await adminAs(SEED_SUPPORT_ADMIN.email, SEED_SUPPORT_ADMIN.password);
      expect((await support.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'composition', reason: 'x' })).status).toBe(403);
      resetAdminLimits();
      expect((await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'composition' })).body.error.fields.reason).toBeTruthy();
      expect((await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'flat', reason: 'x' })).status).toBe(422);
      const set = await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'composition', reason: 'Turnover under the composition limit' });
      expect(set.status, set.text).toBe(200);
      expect(set.body.tax).toMatchObject({ taxRegime: 'composition', gstin: r.gstin });
      expect((await admin.get(`/api/admin/restaurants/${r.id}/tax`)).body.taxRegime).toBe('composition');

      await r.owner.post('/api/test/clock', { now: at('09:00') });
      const b = await bill(r.owner, r.owner, 'C1', [['Paneer Tikka', 2], ['Virgin Mojito', 1], ['Whisky 60ml', 1]], ids);
      expect(b).toMatchObject({ taxRegime: 'composition', subtotal: 127000, taxable: 127000, cgst: 0, sgst: 0, vat: 9000, total: 136000, taxes: [] });
      const text = await printed(r.owner, b.id);
      expect(text).toContain('BILL OF SUPPLY');
      expect(text).not.toContain('TAX INVOICE');
      expect(text).toContain(`GSTIN: ${r.gstin}`);
      expect(text.replace(/\s+/g, ' ')).toContain('Composition taxable person, not eligible to collect tax on supplies');
      expect(text).not.toMatch(/CGST|SGST/);
      expect(text).toContain('VAT 20%');

      // The first bill was issued as a tax invoice and stays one.
      const again = (await r.owner.get(`/api/bills/${first.id}`)).body.bill;
      expect(again).toEqual(first);
      const reprint = await r.owner.post(`/api/bills/${first.id}/reprint`, {});
      expect(reprint.body.job.preview.lines.join('\n')).toContain('TAX INVOICE');

      // GST report rows come only from tax invoices.
      const day = (await r.owner.get(`/api/reports/daily?from=${D}&to=${D}`)).body;
      expect(day.taxTotals.find((t: { rate: number }) => t.rate === 5).taxable).toBe(57600 + 6 * 32000);
      const log = await getOwnerPool().query(`SELECT summary FROM admin_audit_log WHERE target_restaurant_id = $1 AND action = 'restaurant.tax_regime'`, [r.id]);
      expect(log.rows.map((x) => x.summary)).toEqual([expect.stringMatching(/regular → composition\. Reason: Turnover under the composition limit/)]);
    });

    it('unregistered: no GSTIN printed, no GST, still VAT', async () => {
      expect((await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'unregistered', reason: 'Registration cancelled' })).status).toBe(200);
      const b = await bill(r.owner, r.owner, 'U1', [['Paneer Tikka', 1], ['Craft Beer', 1]], ids);
      expect(b).toMatchObject({ taxRegime: 'unregistered', cgst: 0, sgst: 0, vat: 7000, total: 74000, taxes: [] });
      const text = await printed(r.owner, b.id);
      expect(text).toContain('BILL OF SUPPLY');
      expect(text).not.toContain('GSTIN');
      expect(text).not.toContain('Composition');
      // Back to regular needs a GSTIN, which was kept.
      const back = await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'regular', reason: 'Registered again' });
      expect(back.status, back.text).toBe(200);
      const g = await bill(r.owner, r.owner, 'R1', [['Paneer Tikka', 1]], ids);
      expect(g).toMatchObject({ taxRegime: 'regular', cgst: 800, sgst: 800, total: 33600 });
      for (const c of await checkRestaurant(getOwnerPool(), r.id)) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
    });
  });

  it('the setup wizard sets the regime: composition, not registered, and back to regular GST', async () => {
    resetWizardLimit();
    resetAdminLimits();
    const c = rnd(4);
    const email = `taxwiz-${c.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', { name: `Wizard ${c} Dhaba`, ownerEmail: email, city: 'Pune', planId: 'growth', outletCode: c });
    expect(created.status, created.text).toBe(201);
    const owner = createClient(s.url);
    expect((await owner.post(`/api/invites/${String(created.body.inviteLink).split('/').pop()}/accept`, { password: 'wiz-owner-pass-1', confirmPassword: 'wiz-owner-pass-1', pin: '8642' })).status).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'wiz-owner-pass-1' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till 1' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '8642' })).status).toBe(200);
    const gstin = `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;
    const details = { name: `Wizard ${c} Dhaba`, address: '1 MG Road, Pune', fssai: '12345678901234' };

    expect((await owner.put('/api/setup/details', { ...details, taxRegime: 'composition', gstRegistered: true, gstin: '' })).body.error.fields.gstin).toBeTruthy();
    expect((await owner.put('/api/setup/details', { ...details, taxRegime: 'half', gstin })).body.error.fields.taxRegime).toBeTruthy();
    const comp = await owner.put('/api/setup/details', { ...details, taxRegime: 'composition', gstRegistered: true, gstin });
    expect(comp.status, comp.text).toBe(200);
    expect(comp.body.wizard.details).toMatchObject({ gstRegistered: true, taxRegime: 'composition', gstin });
    const cat = await owner.post('/api/categories', { name: 'Mains' });
    await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Thali', pricePaise: 20000, gstRate: 5 });
    await owner.post('/api/tables', { label: 'T1', seats: 4 });
    const t = await owner.post('/api/setup/test-bill');
    expect(t.status, t.text).toBe(201);
    expect(t.body.bill).toMatchObject({ invoice: 'TEST-000001', taxRegime: 'composition', cgst: 0, sgst: 0, total: 20000 });

    // Older screens send only gstRegistered.
    const unreg = await owner.put('/api/setup/details', { ...details, gstRegistered: false });
    expect(unreg.body.wizard.details).toMatchObject({ gstRegistered: false, taxRegime: 'unregistered', gstin: null });
    const reg = await owner.put('/api/setup/details', { ...details, gstRegistered: true, gstin });
    expect(reg.body.wizard.details).toMatchObject({ gstRegistered: true, taxRegime: 'regular' });
    // Composition is kept when an older screen saves the details again.
    await owner.put('/api/setup/details', { ...details, taxRegime: 'composition', gstin });
    const keep = await owner.put('/api/setup/details', { ...details, gstRegistered: true, gstin });
    expect(keep.body.wizard.details.taxRegime).toBe('composition');
  });

  it('composition and regular need a GSTIN', async () => {
    resetAdminLimits();
    const r = await restaurant({ level: null });
    await getOwnerPool().query(`UPDATE restaurants SET gstin = NULL WHERE id = $1`, [r.id]);
    const bad = await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'composition', reason: 'x' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields.gstin).toMatch(/GSTIN/);
    expect((await admin.put(`/api/admin/restaurants/${r.id}/tax`, { taxRegime: 'composition', reason: 'x', gstin: r.gstin })).status).toBe(200);
  });

  it('the smallest level bills GST and exempt items the same way with its features switched off', async () => {
    const r = await restaurant({ level: 1, businessType: 'dhaba' });
    await r.owner.post('/api/test/clock', { now: at('12:00') });
    const ids = await menu(r.owner, [['Dal Roti', 12000, 5, null], ['Lassi', 6000, 12, null], ['Water Bottle', 2000, null, 'exempt']]);
    // Tables are level 3: the smallest level takes orders without a table.
    const t1 = (await r.owner.post('/api/tables', { label: 'D1' })).body.table;
    expect((await r.owner.post(`/api/tables/${t1.id}/items`, { menuItemId: ids['Dal Roti'], qty: 1 })).body.error.code).toBe('plan_feature');
    const b = await bill(r.owner, r.owner, '', [['Dal Roti', 3], ['Lassi', 2], ['Water Bottle', 1]], ids);
    expect(b).toMatchObject({ taxRegime: 'regular', subtotal: 50000, taxable: 50000, cgst: 900 + 720, sgst: 900 + 720, vat: 0, vatTotals: [] });
    expect(b.taxes).toEqual([{ rate: 5, taxable: 36000, cgst: 900, sgst: 900 }, { rate: 12, taxable: 12000, cgst: 720, sgst: 720 }]);
    expect(b.total).toBe(53200);
    // Discounts are level 2: the bill refuses one here.
    const t = (await r.owner.post('/api/counter-orders')).body.table;
    expect((await r.owner.post(`/api/tables/${t.id}/items`, { menuItemId: ids['Dal Roti'], qty: 1 })).status).toBe(201);
    const d = await r.owner.post(`/api/tables/${t.id}/bill`, { discount: { type: 'percent', value: 10 } });
    expect(d.status).toBe(403);
    const text = await printed(r.owner, b.id);
    expect(text).toContain('TAX INVOICE');
    expect(text).not.toContain('VAT');
  });
});
