import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { withTenant } from '../db/tenant.ts';
import { pickOutlets } from '../services/outlets.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { menuBulkLimit } from './routes/owner.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
type Api = ReturnType<typeof createClient>;
const gstin = () => `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;

describe('outlet choice for reports', () => {
  const all = [{ id: 'a', code: 'A', name: 'A' }, { id: 'b', code: 'B', name: 'B' }];
  it('takes all, or a list of the restaurant outlets only', () => {
    expect(pickOutlets(all, undefined)).toEqual(all);
    expect(pickOutlets(all, 'all')).toEqual(all);
    expect(pickOutlets(all, 'b')).toEqual([all[1]]);
    expect(() => pickOutlets(all, 'b,zzz')).toThrow(/Choose outlets of this restaurant/);
  });
});

describe.skipIf(!hasDb)('multi-outlet: chain menu, overrides, switching, reports', () => {
  let s: TestServer;
  let admin: Api;
  let owner: Api; // owner till at outlet A
  let restaurantId: string;
  let outletA: { id: string; code: string; name: string };
  let outletB: { id: string; code: string; name: string };
  let email: string;
  const password = 'multi-owner-pass-1';
  const D = '2026-08-11'; // nothing else bills these outlets
  const at = (hhmm = '06:30') => `${D}T${hhmm}:00Z`;
  let chainCat: string, chainItem: string, ownCat: string;

  async function ownerTill(outletId?: string, pin = '4321') {
    const c = createClient(s.url);
    expect((await c.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    const t = await c.post('/api/pos/terminals', { name: 'Till', ...(outletId ? { outletId } : {}) });
    expect(t.status, t.text).toBe(201);
    const sw = await c.post('/api/pos/switch-user', { pin });
    expect(sw.status, sw.text).toBe(200);
    return c;
  }
  async function staffAt(outletId: string | undefined, pin: string) {
    const c = await ownerTill(outletId);
    const sw = await c.post('/api/pos/switch-user', { pin });
    expect(sw.status, sw.text).toBe(200);
    return c;
  }
  async function billAt(api: Api, itemId: string, qty = 1) {
    const t = await api.post('/api/tables', { label: `M${rnd(4)}` });
    expect(t.status, t.text).toBe(201);
    const add = await api.post(`/api/tables/${t.body.table.id}/items`, { menuItemId: itemId, qty });
    expect(add.status, add.text).toBe(201);
    const b = await api.post(`/api/tables/${t.body.table.id}/bill`, {});
    expect(b.status, b.text).toBe(201);
    return b.body.bill as { id: string; total: number; invoice: string };
  }
  const menuItems = async (api: Api, all = false) =>
    ((await api.get(`/api/menu${all ? '?all=1' : ''}`)).body.categories as { name: string; chain: boolean; items: any[] }[]).flatMap((c) =>
      c.items.map((i) => ({ ...i, category: c.name })),
    );

  beforeAll(async () => {
    await seed();
    s = await startTestServer();
    resetSignInLimits();
    menuBulkLimit.clear();
    admin = createClient(s.url);
    expect((await admin.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await admin.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const code = rnd(4);
    email = `multi-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Chain ${code} Foods`, address: '1 Chain Road, Pune 411001', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code, planId: 'chain',
    });
    expect(created.status, created.text).toBe(201);
    restaurantId = created.body.restaurant.id;
    const token = String(created.body.inviteLink).split('/invite/')[1];
    const acc = await createClient(s.url).post(`/api/invites/${token}/accept`, { password, confirmPassword: password, pin: '4321' });
    expect(acc.status, acc.text).toBe(201);
    owner = await ownerTill();
    outletA = (await owner.get('/api/me')).body.outlet;
  }, 60_000);

  afterAll(async () => {
    await owner?.post('/api/test/clock', { now: null });
    await s?.close();
  });

  it('control center adds an outlet; only admins, unique codes, plain field errors', async () => {
    const code = rnd(4);
    const add = await admin.post(`/api/admin/restaurants/${restaurantId}/outlets`, { name: 'Chain Koregaon Park', code });
    expect(add.status, add.text).toBe(201);
    expect(add.body.message).toBe(`Outlet Chain Koregaon Park (${code}) added to ${add.body.restaurant.name}.`);
    outletB = add.body.outlet;
    const list = await admin.get(`/api/admin/restaurants/${restaurantId}/overview`);
    expect(list.body.outlets.map((o: { code: string }) => o.code)).toEqual([outletA.code, code]);
    expect(list.body.outlets[1].staff.owner).toBe(1);
    const audit = await admin.get(`/api/admin/audit?restaurant=${restaurantId}`);
    expect(JSON.stringify(audit.body)).toContain(`Outlet Chain Koregaon Park (${code}) added.`);
    expect((await admin.post(`/api/admin/restaurants/${restaurantId}/outlets`, { name: 'Again', code })).body.error.message).toBe(
      `Outlet code ${code} is already in use. Choose another.`,
    );
    expect((await admin.post(`/api/admin/restaurants/00000000-0000-4000-8000-000000000000/outlets`, { name: 'X', code: rnd(4) })).status).toBe(404);
    const bad = await admin.post(`/api/admin/restaurants/${restaurantId}/outlets`, { name: '', code: 'toolong' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toEqual({ name: 'Enter the outlet name (up to 80 characters).', code: 'Outlet code must be 1 to 4 capital letters or digits.' });
    resetSignInLimits();
    const support = createClient(s.url);
    expect((await support.post('/api/auth/sign-in/email', { email: 'support@tableos.test', password: 'demo-support-pass' })).status).toBe(200);
    expect((await support.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    const sup = await support.post(`/api/admin/restaurants/${restaurantId}/outlets`, { name: 'Support', code: rnd(4) });
    expect(sup.status).toBe(403);
    expect(sup.body.error.message).toBe('Only super admins can do this. Ask a super admin.');
    const refused = await owner.post(`/api/admin/restaurants/${restaurantId}/outlets`, { name: 'Mine', code: rnd(4) });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('Only TableOS admins can do this.');
    // The owner's PIN works at the new outlet from day one.
    const outlets = await (async () => {
      const c = createClient(s.url);
      await c.post('/api/auth/sign-in/email', { email, password });
      return (await c.get('/api/pos/owner-outlets')).body.outlets as { id: string }[];
    })();
    expect(outlets.map((o) => o.id)).toEqual([outletA.id, outletB.id]);
    const atB = await ownerTill(outletB.id);
    expect((await atB.get('/api/me')).body).toMatchObject({ outlet: { id: outletB.id }, staff: { role: 'owner' }, outletCount: 2 });
  });

  it('keeps staff PINs per outlet: the same PIN at two outlets is two people', async () => {
    expect((await owner.post('/api/staff', { name: 'Meena', role: 'manager', pin: '6001' })).status).toBe(201);
    const b = await ownerTill(outletB.id);
    expect((await b.post('/api/staff', { name: 'Kiran', role: 'cashier', pin: '6001' })).status).toBe(201);
    expect((await b.post('/api/staff', { name: 'Ravi', role: 'manager', pin: '6003' })).status).toBe(201);
    expect((await owner.post('/api/staff', { name: 'Sunil', role: 'cashier', pin: '6004' })).status).toBe(201);
    expect((await b.post('/api/pos/switch-user', { pin: '6001' })).body.staff).toMatchObject({ name: 'Kiran', role: 'cashier' });
    const wrong = await b.post('/api/pos/switch-user', { pin: '6004' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.message).toMatch(/^Wrong PIN\./);
    const names = (await (await ownerTill(outletB.id)).get('/api/staff')).body.staff.map((x: { name: string }) => x.name);
    expect(names).toContain('Kiran');
    expect(names).not.toContain('Meena');
  });

  it('shares chain categories and items with every outlet; outlet categories stay put; names never clash', async () => {
    const c = await owner.post('/api/categories', { name: 'Chain Mains', scope: 'chain' });
    expect(c.status, c.text).toBe(201);
    expect(c.body.category.chain).toBe(true);
    chainCat = c.body.category.id;
    const it1 = await owner.post('/api/menu/items', { categoryId: chainCat, name: 'Dal Tadka', pricePaise: 10000, gstRate: 5 });
    expect(it1.status, it1.text).toBe(201);
    chainItem = it1.body.item.id;
    expect(it1.body.item).toMatchObject({ chain: true, pricePaise: 10000, override: null });
    const own = await owner.post('/api/categories', { name: 'A Specials' });
    ownCat = own.body.category.id;
    expect(own.body.category.chain).toBe(false);
    expect((await owner.post('/api/menu/items', { categoryId: ownCat, name: 'Misal', pricePaise: 9000, gstRate: 5 })).status).toBe(201);
    expect(
      (await owner.post('/api/menu/items', { categoryId: ownCat, name: 'Thali', gstRate: 5, variants: [{ name: 'Half', pricePaise: 15000 }, { name: 'Full', pricePaise: 22000 }] })).status,
    ).toBe(201);

    const b = await ownerTill(outletB.id);
    const atB = await menuItems(b);
    expect(atB.find((i) => i.id === chainItem)).toMatchObject({ name: 'Dal Tadka', chain: true, pricePaise: 10000 });
    expect(atB.some((i) => i.name === 'Misal')).toBe(false);

    const clash = await b.post('/api/categories', { name: 'chain mains' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toBe('A category named Chain Mains already exists.');
    const clash2 = await b.post('/api/categories', { name: 'A Specials', scope: 'chain' });
    expect(clash2.status).toBe(409);
    expect(clash2.body.error.message).toBe('A category named A Specials already exists in this restaurant.');
    // A chain item stays in chain categories.
    const move = await owner.patch(`/api/menu/items/${chainItem}`, { categoryId: ownCat });
    expect(move.status).toBe(422);
    expect(move.body.error.fields.categoryId).toBe('Choose a category shared by all outlets.');
  });

  it('applies outlet prices, GST rates, availability and stock to orders and bills at that outlet only', async () => {
    await owner.post('/api/test/clock', { now: at() });
    const b = await ownerTill(outletB.id);
    const ov = await b.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 12000, gstRate: 18 });
    expect(ov.status, ov.text).toBe(200);
    expect(ov.body.item).toMatchObject({ pricePaise: 12000, gstRate: 18, chainPricePaise: 10000, chainGstRate: 5, override: { pricePaise: 12000, gstRate: 18, available: true } });
    expect(ov.body.message).toBe('Dal Tadka saved for this outlet.');
    expect((await menuItems(owner)).find((i) => i.id === chainItem).pricePaise).toBe(10000);

    const billB = await billAt(b, chainItem, 2);
    expect(billB.total).toBe(28300); // 2 × ₹120 + 18 % GST (₹283.20, rounded)
    const billA = await billAt(owner, chainItem, 2);
    expect(billA.total).toBe(21000); // 2 × ₹100 + 5 % GST
    const lines = (await b.get(`/api/bills/${billB.id}`)).body;
    expect(JSON.stringify(lines)).toContain('"gstRate":18');

    // Stock is per outlet.
    expect((await owner.patch(`/api/menu/items/${chainItem}/stock`, { outOfStock: true })).body.item.outOfStock).toBe(true);
    expect((await menuItems(b)).find((i) => i.id === chainItem).outOfStock).toBe(false);
    expect((await owner.get('/api/stock/alerts')).body.items.map((i: { name: string }) => i.name)).toContain('Dal Tadka');
    expect((await owner.patch(`/api/menu/items/${chainItem}/stock`, { outOfStock: false })).status).toBe(200);

    // Not sold here: gone from the till menu and from ordering, still on the owner's list.
    const off = await b.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 12000, gstRate: 18, available: false });
    expect(off.body.message).toBe('Dal Tadka is hidden at this outlet.');
    expect((await menuItems(b)).some((i) => i.id === chainItem)).toBe(false);
    expect((await menuItems(b, true)).find((i) => i.id === chainItem).override.available).toBe(false);
    const t = await b.post('/api/tables', { label: `N${rnd(4)}` });
    const no = await b.post(`/api/tables/${t.body.table.id}/items`, { menuItemId: chainItem });
    expect(no.status).toBe(404);
    expect((await menuItems(owner)).some((i) => i.id === chainItem)).toBe(true);
    const back = await b.del(`/api/menu/items/${chainItem}/override`);
    expect(back.body.item).toMatchObject({ pricePaise: 10000, gstRate: 5, override: { pricePaise: null, gstRate: null, available: true } });
    expect(back.body.message).toBe('Dal Tadka uses the chain price again.');
    await b.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 12000 });

    // An outlet's own item has no chain price; an item with variants keeps chain variant prices.
    const misal = (await menuItems(owner)).find((i) => i.name === 'Misal');
    expect((await owner.put(`/api/menu/items/${misal.id}/override`, { pricePaise: 1 })).body.error.code).toBe('not_chain_item');

    // The activity log has the override.
    const log = await b.get(`/api/activity?from=${D}&to=${D}`);
    expect(JSON.stringify(log.body)).toContain('menu.override_changed');
  });

  it('checks roles on every new route with plain messages', async () => {
    const manager = await staffAt(undefined, '6001');
    const cashier = await staffAt(undefined, '6004');
    const ov = await manager.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 1 });
    expect(ov.status).toBe(403);
    expect(ov.body.error.message).toBe('Only the owner can change the menu.');
    for (const path of ['/api/owner/overview', '/api/owner/reports', '/api/owner/reports/compare']) {
      const m = await manager.get(path);
      expect(m.status, path).toBe(403);
      expect(m.body.error.message).toBe('Only the owner can see all outlets together.');
      expect((await cashier.get(path)).body.error.message).toBe('Cashiers cannot open reports. Ask a manager or owner.');
    }
    expect((await manager.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: outletB.id })).status).toBe(403);
    expect((await cashier.get('/api/pos/outlets')).body).toEqual({ outlets: [], canSwitch: false });
    const sw = await cashier.post('/api/pos/switch-outlet', { outletId: outletB.id, pin: '6003' });
    expect(sw.status).toBe(403);
    expect(sw.body.error.message).toBe('Only an owner or manager can move this till to another outlet.');
    const anon = await createClient(s.url).get('/api/owner/overview');
    expect(anon.status).toBe(401);
  });

  it('moves a till to another outlet only with an owner or manager PIN there', async () => {
    const manager = await staffAt(undefined, '6001');
    const list = (await manager.get('/api/pos/outlets')).body;
    expect(list.canSwitch).toBe(true);
    expect(list.outlets.map((o: { id: string; current: boolean }) => [o.id, o.current])).toEqual([[outletA.id, true], [outletB.id, false]]);
    const wrong = await manager.post('/api/pos/switch-outlet', { outletId: outletB.id, pin: '9999' });
    expect(wrong.status).toBe(401);
    const cashierPin = await manager.post('/api/pos/switch-outlet', { outletId: outletB.id, pin: '6001' });
    expect(cashierPin.status).toBe(403);
    expect(cashierPin.body.error.message).toBe('Enter the PIN of an owner or manager at that outlet.');
    expect((await manager.get('/api/me')).body.outlet.id).toBe(outletA.id);
    const ok = await manager.post('/api/pos/switch-outlet', { outletId: outletB.id, pin: '6003' });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.message).toBe(`This till is now at ${outletB.name}. Signed in as Ravi.`);
    const me = (await manager.get('/api/me')).body;
    expect(me).toMatchObject({ outlet: { id: outletB.id }, staff: { name: 'Ravi', role: 'manager' } });
    // The till is B's now: A's PINs no longer work on it.
    expect((await manager.post('/api/pos/switch-user', { pin: '6004' })).status).toBe(401);
    const same = await manager.post('/api/pos/switch-outlet', { outletId: outletB.id, pin: '6003' });
    expect(same.body.error.message).toBe(`This till is already at ${outletB.name}.`);
    const log = (await (await ownerTill(outletB.id)).get(`/api/activity?from=${D}&to=${D}`)).body;
    expect(JSON.stringify(log)).toContain('till.moved_in');
  });

  it('copies one outlet menu to another all at once, skipping what is there', async () => {
    menuBulkLimit.clear();
    const same = await owner.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: outletA.id });
    expect(same.status).toBe(422);
    const r = await owner.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: outletB.id });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ items: 2, categoriesAdded: 1, skipped: [] });
    expect(r.body.message).toBe(`2 items copied from ${outletA.name} to ${outletB.name}, 1 new category.`);
    const b = await ownerTill(outletB.id);
    const thali = (await menuItems(b)).find((i) => i.name === 'Thali');
    expect(thali).toMatchObject({ chain: false, category: 'A Specials' });
    expect(thali.variants.map((v: { name: string; pricePaise: number }) => [v.name, v.pricePaise])).toEqual([['Half', 15000], ['Full', 22000]]);
    const again = await owner.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: outletB.id });
    expect(again.body.items).toBe(0);
    expect(again.body.skipped).toEqual(['A Specials › Misal', 'A Specials › Thali']);
    expect(again.body.message).toBe(`0 items copied from ${outletA.name} to ${outletB.name}. 2 skipped because ${outletB.name} already has them.`);
    // Sharing A's menu now clashes with B's copied category: nothing changes.
    const share = await owner.post('/api/owner/menu/share', { outletId: outletA.id });
    expect(share.status).toBe(409);
    expect(share.body.error.message).toBe(`Other outlets already have categories with these names: A Specials (${outletB.name}). Rename or remove them, then try again.`);
    expect((await menuItems(owner)).find((i) => i.name === 'Misal').chain).toBe(false);
  });

  it('reports sales, tax per outlet, top items, payment mix and compares outlets', async () => {
    const b = await ownerTill(outletB.id);
    const rows = (await owner.get(`/api/owner/reports/compare?from=${D}&to=${D}`)).body;
    const byCode = Object.fromEntries(rows.outlets.map((o: { outlet: { code: string } }) => [o.outlet.code, o]));
    expect(byCode[outletA.code]).toMatchObject({ bills: 1, total: 21000, tax: 1000, net: 21000, averageBill: 21000, topItem: { name: 'Dal Tadka', quantity: 2 } });
    expect(byCode[outletB.code]).toMatchObject({ bills: 1, total: 28300, tax: 4320, net: 28300, topItem: { name: 'Dal Tadka', quantity: 2 } });
    expect(rows.totals).toMatchObject({ bills: 2, total: 49300, tax: 5320, net: 49300, averageBill: 24650 });

    const chain = (await owner.get(`/api/owner/reports?from=${D}&to=${D}`)).body;
    expect(chain.totals).toMatchObject({ bills: 2, total: 49300 });
    expect(chain.taxTotals).toEqual([
      { rate: 5, taxable: 20000, cgst: 500, sgst: 500 },
      { rate: 18, taxable: 24000, cgst: 2160, sgst: 2160 },
    ]);
    expect(chain.taxByOutlet.map((o: { outlet: { code: string }; rates: { rate: number }[] }) => [o.outlet.code, o.rates.map((x) => x.rate)])).toEqual([
      [outletA.code, [5]],
      [outletB.code, [18]],
    ]);
    expect(chain.topItems[0]).toEqual({ name: 'Dal Tadka', quantity: 4, amount: 44000 });
    expect(chain.restaurant.gstin).toMatch(/^27/);
    const onlyB = (await owner.get(`/api/owner/reports?from=${D}&to=${D}&outlets=${outletB.id}`)).body;
    expect(onlyB.totals.total).toBe(28300);
    const bad = await owner.get(`/api/owner/reports?from=${D}&to=${D}&outlets=00000000-0000-4000-8000-000000000000`);
    expect(bad.status).toBe(422);
    // One outlet's own report stays its own.
    expect((await b.get(`/api/reports/daily?from=${D}&to=${D}`)).body.totals.total).toBe(28300);

    const today = (await owner.get('/api/owner/overview')).body;
    expect(today.outlets.map((o: { code: string }) => o.code)).toEqual([outletA.code, outletB.code]);
    expect(today.date).toBe(D);
    expect(today.totals).toMatchObject({ outlets: 2, sales: 49300, bills: 2 });
    expect(today.outlets[0]).toMatchObject({ bills: 1, sales: 21000, printer: { mode: 'virtual' } });
    expect(today.outlets[1].openTables).toBeGreaterThanOrEqual(1);
  });

  it('keeps two restaurants of the same owner apart (row-level security)', async () => {
    const code = rnd(4);
    const second = { name: `Second ${code} Cafe`, address: '2 Other Road, Mumbai 400001', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code };
    const unticked = await admin.post('/api/admin/restaurants', second);
    expect(unticked.status).toBe(409);
    expect(unticked.body.error.message).toBe('This owner already has a TableOS account. Tick "Owner already uses TableOS" to add this restaurant to their account.');
    const adminMail = await admin.post('/api/admin/restaurants', { ...second, ownerEmail: 'admin@tableos.test', existingOwner: true });
    expect(adminMail.body.error.message).toBe('An account with this email already exists. Use another email for the owner.');
    const created = await admin.post('/api/admin/restaurants', { ...second, existingOwner: true });
    expect(created.status, created.text).toBe(201);
    const r2 = created.body.restaurant.id as string;
    const token = String(created.body.inviteLink).split('/invite/')[1];
    const info = await createClient(s.url).get(`/api/invites/${token}`);
    expect(info.body.existingAccount).toBe(true);
    const wrong = await createClient(s.url).post(`/api/invites/${token}/accept`, { password: 'not-my-password', pin: '4321' });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.fields.password).toBe('That is not the password of your TableOS account. Enter the password you sign in with.');
    const acc = await createClient(s.url).post(`/api/invites/${token}/accept`, { password, pin: '4321' });
    expect(acc.status, acc.text).toBe(201);
    expect(acc.body.message).toBe('The restaurant is added to your account. Sign in to continue.');

    // The owner switches the A till to the second restaurant with their PIN.
    const till = await ownerTill();
    const choices = (await till.get('/api/pos/outlets')).body.outlets as { id: string; restaurantId: string }[];
    expect(choices.map((o) => o.restaurantId).filter((x) => x === r2)).toHaveLength(1);
    const target = choices.find((o) => o.restaurantId === r2)!;
    const sw = await till.post('/api/pos/switch-outlet', { outletId: target.id, pin: '4321' });
    expect(sw.status, sw.text).toBe(200);
    expect((await till.get('/api/me')).body.restaurant.id).toBe(r2);
    expect(await menuItems(till)).toEqual([]);
    expect((await till.get('/api/owner/overview')).body.outlets.map((o: { id: string }) => o.id)).toEqual([target.id]);
    const peek = await till.put(`/api/menu/items/${chainItem}/override`, { pricePaise: 1 });
    expect(peek.status).toBe(404);
    const copy = await till.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: target.id });
    expect(copy.status).toBe(422);

    // The database itself refuses: restaurant 2 sees none of restaurant 1's menu or overrides.
    const seen = await withTenant({ restaurantId: r2 }, async (db) => ({
      items: (await db.query(`SELECT count(*)::int AS n FROM menu_items WHERE id = $1`, [chainItem])).rows[0].n,
      overrides: (await db.query(`SELECT count(*)::int AS n FROM menu_item_overrides WHERE item_id = $1`, [chainItem])).rows[0].n,
    }));
    expect(seen).toEqual({ items: 0, overrides: 0 });
    const own = await withTenant({ restaurantId }, async (db) => (await db.query(`SELECT count(*)::int AS n FROM menu_item_overrides WHERE item_id = $1`, [chainItem])).rows[0].n);
    expect(own).toBeGreaterThan(0);

    // Owner sign-in offers every outlet, in both restaurants.
    const c = createClient(s.url);
    await c.post('/api/auth/sign-in/email', { email, password });
    expect((await c.get('/api/pos/owner-outlets')).body.outlets).toHaveLength(3);
    const notMine = await c.post('/api/pos/terminals', { name: 'X', outletId: '00000000-0000-4000-8000-000000000000' });
    expect(notMine.status).toBe(422);
    expect(notMine.body.error.message).toBe('Choose one of your outlets.');

    // A suspended restaurant does not lock the owner out of the other one.
    expect((await admin.post(`/api/admin/restaurants/${r2}/suspend`)).status).toBe(200);
    const again = createClient(s.url);
    expect((await again.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await again.get('/api/pos/owner-outlets')).body.outlets).toHaveLength(2);
    expect((await admin.post(`/api/admin/restaurants/${r2}/reactivate`)).status).toBe(200);
  });

  it('shares an outlet menu as the chain menu, keeping its stock flags at that outlet', async () => {
    menuBulkLimit.clear();
    // Fresh restaurant with two outlets.
    const code = rnd(4);
    const mail = `share-${code.toLowerCase()}@example.test`;
    const created = await admin.post('/api/admin/restaurants', {
      name: `Share ${code}`, address: '3 Share Street, Pune 411001', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: mail, outletCode: code,
    });
    const token = String(created.body.inviteLink).split('/invite/')[1];
    await createClient(s.url).post(`/api/invites/${token}/accept`, { password, confirmPassword: password, pin: '2468' });
    const second = await admin.post(`/api/admin/restaurants/${created.body.restaurant.id}/outlets`, { name: 'Share Two', code: rnd(4) });
    const o = createClient(s.url);
    await o.post('/api/auth/sign-in/email', { email: mail, password });
    await o.post('/api/pos/terminals', { name: 'T' });
    await o.post('/api/pos/switch-user', { pin: '2468' });
    const cat = await o.post('/api/categories', { name: 'Snacks' });
    const vada = await o.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Vada Pav', pricePaise: 3000, gstRate: 5 });
    await o.patch(`/api/menu/items/${vada.body.item.id}/stock`, { outOfStock: true });
    const sh = await o.post('/api/owner/menu/share', { outletId: (await o.get('/api/me')).body.outlet.id });
    expect(sh.status, sh.text).toBe(200);
    expect(sh.body.message).toMatch(/menu \(1 item\) is now shared by all outlets/);
    const here = (await menuItems(o)).find((i) => i.name === 'Vada Pav');
    expect(here).toMatchObject({ chain: true, outOfStock: true });
    const t2 = createClient(s.url);
    await t2.post('/api/auth/sign-in/email', { email: mail, password });
    await t2.post('/api/pos/terminals', { name: 'T2', outletId: second.body.outlet.id });
    await t2.post('/api/pos/switch-user', { pin: '2468' });
    expect((await menuItems(t2)).find((i) => i.name === 'Vada Pav')).toMatchObject({ chain: true, outOfStock: false, pricePaise: 3000 });
  });

  it('limits bulk menu changes per restaurant', async () => {
    menuBulkLimit.clear();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await owner.post('/api/owner/menu/copy', { fromOutletId: outletA.id, toOutletId: outletB.id })).status;
    expect(last).toBe(429);
    menuBulkLimit.clear();
  });
});
