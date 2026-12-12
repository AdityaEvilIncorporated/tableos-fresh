import { describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { migrate } from './migrate.ts';

const hasDb = Boolean(process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL);

describe.skipIf(!hasDb)('Postgres migration runner', () => {
  it('runs idempotently and records each migration once in schema_migrations', async () => {
    const databaseUrl = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL;
    await migrate({ databaseUrl });
    const second = await migrate({ databaseUrl });
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied.length).toBeGreaterThan(0);

    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const res = await client.query<{ n: number; d: number }>(
        'SELECT count(*)::int AS n, count(distinct name)::int AS d FROM schema_migrations',
      );
      expect(res.rows[0].n).toBeGreaterThan(0);
      expect(res.rows[0].n).toBe(res.rows[0].d);
    } finally {
      await client.end();
    }
  });
});
