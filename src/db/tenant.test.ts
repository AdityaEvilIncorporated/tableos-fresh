import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyPin } from '../core/pin.ts';
import { closePools, getOwnerPool } from './pg.ts';
import { ids } from './seed-data.ts';
import { seed } from './seed.ts';
import { CLOUD_TENANT_TABLES, OUTLET_TABLES } from './tables.ts';
import { asAdmin, resolveTableCode, withTenant } from './tenant.ts';

const url = process.env.DATABASE_URL;
const DEMO = { restaurantId: ids.restaurant('DEMO'), outletId: ids.outlet('DEMO') };
const CAFE = { restaurantId: ids.restaurant('CAFE'), outletId: ids.outlet('CAFE') };

describe.skipIf(!url)('data model and row-level security', () => {
  beforeAll(() => seed(url), 30_000);
  afterAll(() => closePools());

  it('loads the seed contract', async () => {
    const db = getOwnerPool();
    const r = await db.query(`select r.name, o.code from restaurants r join outlets o on o.restaurant_id = r.id where o.code in ('CAFE', 'DEMO', 'FRSH') order by o.code`);
    expect(r.rows.map((x) => `${x.name}/${x.code}`)).toEqual(['Second Cafe/CAFE', 'Demo Dhaba/DEMO', 'Fresh Bowl/FRSH']);
    const t = await db.query(`select code from tables where outlet_id = $1 and code ~ '^DEMO-T[0-9]+$' order by position`, [DEMO.outletId]);
    expect(t.rows.map((x) => x.code)).toEqual(Array.from({ length: 30 }, (_, i) => `DEMO-T${i + 1}`));
    const cats = await db.query(`select name from menu_categories where outlet_id = $1 order by position limit 5`, [DEMO.outletId]);
    expect(cats.rows.map((x) => x.name)).toEqual(['Starters', 'Main Course', 'Breads', 'Desserts', 'Beverages']);
    const items = await db.query(`select name, price_paise, gst_rate, out_of_stock from menu_items where outlet_id = $1 order by position`, [DEMO.outletId]);
    expect(items.rows).toContainEqual({ name: 'Paneer Tikka', price_paise: 25000, gst_rate: 5, out_of_stock: false });
    expect(items.rows).toContainEqual({ name: 'Gulab Jamun', price_paise: 12000, gst_rate: 5, out_of_stock: true });
    expect(items.rows).toContainEqual({ name: 'Fresh Lime Soda', price_paise: 9000, gst_rate: 18, out_of_stock: false });
    const v = await db.query(`select v.name, v.price_paise from item_variants v join menu_items i on i.id = v.item_id where i.name = 'Dal Makhani' and i.outlet_id = $1 order by v.position`, [DEMO.outletId]);
    expect(v.rows).toEqual([{ name: 'Half', price_paise: 18000 }, { name: 'Full', price_paise: 30000 }]);
    // Other test files add staff and invitations to the same database: look at the seeded rows by id.
    const seededStaff = ['Priya', 'Arjun', 'Meera', 'Ravi'].map((n) => ids.staff('DEMO', n));
    const staff = await db.query(`select name, role from staff where outlet_id = $1 and id = any($2) order by name`, [DEMO.outletId, seededStaff]);
    expect(staff.rows).toEqual([
      { name: 'Arjun', role: 'cashier' }, { name: 'Meera', role: 'manager' }, { name: 'Priya', role: 'owner' }, { name: 'Ravi', role: 'waiter' },
    ]);
    const inv = await db.query(`select email, expires_at > now() as valid from invitations where id = any($1) order by email`, [
      ['new-owner@fresh.test', 'late-owner@fresh.test'].map((e) => ids.invitation('FRSH', e)),
    ]);
    expect(inv.rows).toEqual([{ email: 'late-owner@fresh.test', valid: false }, { email: 'new-owner@fresh.test', valid: true }]);
    const admin = await db.query(`select u.role, u."twoFactorEnabled", count(t.id)::int as totp from "user" u left join "twoFactor" t on t."userId" = u.id where u.email = 'admin@tableos.test' group by 1, 2`);
    expect(admin.rows[0]).toEqual({ role: 'admin', twoFactorEnabled: true, totp: 1 });
    // The seed adds no orders, money or print data (other tests may have added some, so compare across a reseed).
    const tx = ['orders', 'bills', 'payments', 'shifts', 'print_jobs', 'qr_orders', 'invoice_counters', 'ticket_counters'];
    const counts = async () => {
      const out: number[] = [];
      for (const t of tx) out.push((await db.query(`select count(*)::int n from ${t}`)).rows[0].n);
      return out;
    };
    const before = await counts();
    await seed();
    expect(await counts()).toEqual(before);
    for (const t of ['orders', 'bills']) {
      const seeded = await db.query(`select count(*)::int n from ${t} x join tables tb on tb.id = x.table_id where tb.code ~ '^(DEMO|CAFE|FRSH)-T[0-9]+$'`);
      expect(seeded.rows[0].n, `${t} on seeded tables`).toBe(0);
    }
  });

  it('re-seeding changes no row counts', async () => {
    const counts = async () => {
      const db = getOwnerPool();
      const tabs = await db.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
      const out: Record<string, number> = {};
      for (const { table_name } of tabs.rows) out[table_name] = (await db.query(`select count(*)::int n from "${table_name}"`)).rows[0].n;
      return out;
    };
    const before = await counts();
    await seed(url);
    expect(await counts()).toEqual(before);
  });

  it('withTenant sees only its own restaurant', async () => {
    const names = await withTenant(DEMO, async (db) => (await db.query('select name from menu_items')).rows.map((r) => r.name));
    expect(names).toContain('Paneer Tikka');
    expect(names).not.toContain('Cold Coffee');
    const restaurants = await withTenant(DEMO, async (db) => (await db.query('select name from restaurants')).rows.map((r) => r.name));
    expect(restaurants).toEqual(['Demo Dhaba']);
    const cafe = await withTenant(CAFE, async (db) => (await db.query('select name from menu_items')).rows.map((r) => r.name));
    expect(cafe).toEqual(['Cold Coffee']);
  });

  it('refuses writes into another restaurant', async () => {
    await expect(
      withTenant(DEMO, (db) =>
        db.query(`insert into menu_items(restaurant_id, outlet_id, category_id, name, price_paise, gst_rate) values ($1, $2, $3, 'Sneaky', 100, 5)`, [
          CAFE.restaurantId, CAFE.outletId, ids.category('CAFE', 'Beverages'),
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenant(DEMO, (db) => db.query(`update menu_items set price_paise = 1 where name = 'Cold Coffee'`)).then((r) => r.rowCount),
    ).resolves.toBe(0);
  });

  it('shows nothing to the app role when no tenant is set', async () => {
    const c = new pg.Client({ connectionString: process.env.APP_DATABASE_URL ?? url });
    await c.connect();
    try {
      await c.query('set role tableos_app');
      for (const t of [...OUTLET_TABLES, ...CLOUD_TENANT_TABLES]) {
        expect((await c.query(`select count(*)::int n from ${t}`)).rows[0].n, t).toBe(0);
      }
    } finally {
      await c.end();
    }
  });

  it('keeps the app role away from auth and admin tables', async () => {
    await expect(withTenant(DEMO, (db) => db.query('select * from "user"'))).rejects.toThrow(/permission denied/);
    await expect(withTenant(DEMO, (db) => db.query('select * from admin_setup_tokens'))).rejects.toThrow(/permission denied/);
    await expect(withTenant(DEMO, (db) => db.query(`update outlets set code = 'X'`))).rejects.toThrow(/permission denied/);
    const n = await withTenant(DEMO, async (db) => (await db.query(`update outlets set printer_mode = 'virtual'`)).rowCount);
    expect(n).toBe(1);
  });

  it('enables and forces RLS on every tenant table', async () => {
    const r = await getOwnerPool().query(
      `select relname from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace and relrowsecurity and relforcerowsecurity`,
    );
    const secured = r.rows.map((x) => x.relname);
    for (const t of [...OUTLET_TABLES, ...CLOUD_TENANT_TABLES]) expect(secured, t).toContain(t);
  });

  it('stores PINs as salted hashes', async () => {
    const r = await getOwnerPool().query(`select pin_hash from staff where name = 'Arjun'`);
    const hash = r.rows[0].pin_hash as string;
    expect(hash).not.toContain('1111');
    expect(await verifyPin('1111', hash)).toBe(true);
    expect(await verifyPin('1112', hash)).toBe(false);
  });

  it('resolves table codes for the public QR page and runs admin work', async () => {
    expect(await resolveTableCode('DEMO-T7')).toMatchObject({ restaurant_id: DEMO.restaurantId, restaurant_status: 'active' });
    expect(await resolveTableCode('NOPE-T1')).toBeNull();
    const n = await asAdmin(async (db) => (await db.query('select count(*)::int n from restaurants')).rows[0].n);
    expect(n).toBeGreaterThanOrEqual(3);
  });
});
