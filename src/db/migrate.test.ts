import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from './migrate.ts';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('migrate', () => {
  it('is idempotent and records each migration once', async () => {
    await migrate(url);
    const second = await migrate(url);
    expect(second.applied).toEqual([]);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const r = await c.query('select count(*)::int n, count(distinct name)::int d from schema_migrations');
      expect(r.rows[0].n).toBe(second.total);
      expect(r.rows[0].d).toBe(second.total);
      const role = await c.query("select rolsuper, rolbypassrls from pg_roles where rolname='tableos_app'");
      expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    } finally {
      await c.end();
    }
  });
});
