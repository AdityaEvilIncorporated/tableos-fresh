import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { asAdmin, withTenant } from './tenant.ts';

const url = process.env.DATABASE_URL;
const appUrl = process.env.APP_DATABASE_URL;

function payload(code: string, extra: Record<string, unknown> = {}) {
  const n = Math.floor(Math.random() * 1e9).toString().padStart(9, '0');
  return {
    name: `Prov ${code}`,
    address: 'MG Road, Pune',
    gstin: `27PROV${n}`.slice(0, 15).padEnd(15, 'Z'),
    fssai: '12345678901234',
    outletCode: code,
    tables: [{ label: 'T1' }, { label: 'T2', seats: 6 }],
    categories: [{ name: 'Starters', items: [{ name: 'Paneer Tikka', pricePaise: 24000, gstRate: 5 }] }],
    ...extra,
  };
}

const code = () => 'P' + Math.random().toString(36).slice(2, 5).toUpperCase();

describe.skipIf(!url || !appUrl)('tenant provisioning and database roles', () => {
  const owner = new pg.Pool({ connectionString: url, max: 3 });
  const app = new pg.Pool({ connectionString: appUrl, max: 3 });
  afterAll(async () => {
    await owner.end();
    await app.end();
  });

  it('is idempotent on the request id: a retry returns the same restaurant and creates nothing', async () => {
    const req = randomUUID();
    const p = payload(code());
    const a = await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [req, JSON.stringify(p)]), owner);
    const b = await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [req, JSON.stringify(p)]), owner);
    expect(b.rows[0].id).toBe(a.rows[0].id);
    const n = await owner.query('SELECT count(*)::int n FROM restaurants WHERE gstin = $1', [p.gstin]);
    expect(n.rows[0].n).toBe(1);
    const t = await owner.query(`SELECT code, seats FROM tables WHERE restaurant_id = $1 ORDER BY position`, [a.rows[0].id]);
    expect(t.rows).toEqual([{ code: `${p.outletCode}-T1`, seats: 4 }, { code: `${p.outletCode}-T2`, seats: 6 }]);
  });

  it('two requests for the same outlet code: one restaurant, one clear conflict', async () => {
    const c = code();
    const results = await Promise.allSettled(
      [randomUUID(), randomUUID()].map((req) => asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [req, JSON.stringify(payload(c))]), owner)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const err = (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
    expect(err.code).toBe('23505');
    expect(err.hint).toBe('outlet_code_taken');
  });

  it("a new tenant's rows are invisible to another tenant under tableos_app", async () => {
    const a = await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [randomUUID(), JSON.stringify(payload(code()))]), owner);
    const b = await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [randomUUID(), JSON.stringify(payload(code()))]), owner);
    const seen = await withTenant({ restaurantId: b.rows[0].id }, (db) => db.query('SELECT restaurant_id FROM menu_items UNION ALL SELECT restaurant_id FROM tables'), app);
    expect(seen.rows.length).toBeGreaterThan(0);
    expect(seen.rows.every((r) => r.restaurant_id === b.rows[0].id)).toBe(true);
    expect(seen.rows.some((r) => r.restaurant_id === a.rows[0].id)).toBe(false);
  });

  it('the app role cannot provision restaurants', async () => {
    await expect(
      withTenant({ restaurantId: randomUUID() }, (db) => db.query('SELECT provision_restaurant($1, $2)', [randomUUID(), JSON.stringify(payload(code()))]), app),
    ).rejects.toThrow(/permission denied/);
  });

  it('the control center role reads every tenant but cannot change schema or rewrite audit rows', async () => {
    const who = await asAdmin((db) => db.query('SELECT current_user AS u, count(*)::int AS n FROM restaurants'), owner);
    expect(who.rows[0].u).toBe('tableos_admin');
    expect(who.rows[0].n).toBeGreaterThan(1);
    await expect(asAdmin((db) => db.query('CREATE TABLE should_fail (id int)'), owner)).rejects.toThrow(/permission denied/);
    await expect(asAdmin((db) => db.query('UPDATE audit_log SET action = action'), owner)).rejects.toThrow(/permission denied/);
    await expect(asAdmin((db) => db.query('DELETE FROM schema_migrations'), owner)).rejects.toThrow(/permission denied/);
  });

  it('the support read role sees only the restaurant it is pointed at, and cannot write', async () => {
    const a = await asAdmin((db) => db.query('SELECT provision_restaurant($1, $2) AS id', [randomUUID(), JSON.stringify(payload(code()))]), owner);
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE tableos_readonly');
      await client.query("SELECT set_config('app.restaurant_id', $1, true)", [a.rows[0].id]);
      const r = await client.query('SELECT DISTINCT restaurant_id FROM tables');
      expect(r.rows).toEqual([{ restaurant_id: a.rows[0].id }]);
      await expect(client.query('UPDATE tables SET seats = 2')).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
