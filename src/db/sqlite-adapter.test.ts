import { describe, expect, it } from 'vitest';
import { SqliteStore, translate } from './sqlite-adapter.ts';
import { migrateSqlite, openSqlite } from './sqlite.ts';

describe('SQLite adapter', () => {
  it('translates the PostgreSQL constructs the services use', () => {
    expect(translate(`SELECT count(*)::int AS n FROM t WHERE id = ANY($2::uuid[]) AND a = $1 AND b = $1 FOR UPDATE`)).toBe(
      `SELECT count(*) AS n FROM t WHERE id IN (SELECT value FROM json_each(@p2)) AND a = @p1 AND b = @p1`,
    );
    expect(translate(`UPDATE x SET updated_at = now()`)).toContain(`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`);
  });

  it('runs inserts with generated ids, returns booleans, json and dates, and maps unique errors', async () => {
    const db = openSqlite(':memory:');
    migrateSqlite(db);
    const s = new SqliteStore(db);
    const r = await s.tx(async (tx) => {
      const a = await tx.query(`INSERT INTO restaurants(name, address, gstin, fssai) VALUES ($1, $2, $3, $4) RETURNING id, created_at`, ['A', 'x', 'G1', 'F']);
      return a.rows[0];
    });
    expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.created_at).toBeInstanceOf(Date);
    await expect(s.query(`INSERT INTO restaurants(name, address, gstin, fssai) VALUES ($1, $2, $3, $4)`, ['B', 'x', 'G1', 'F'])).rejects.toMatchObject({ code: '23505' });
    const list = await s.query(`SELECT name FROM restaurants WHERE id = ANY($1::uuid[])`, [[r.id]]);
    expect(list.rows).toEqual([{ name: 'A' }]);
  });

  it('serialises transactions and rolls back on error', async () => {
    const db = openSqlite(':memory:');
    migrateSqlite(db);
    const s = new SqliteStore(db);
    const order: string[] = [];
    const slow = s.tx(async (tx) => {
      await tx.query(`INSERT INTO hub_meta(key, value) VALUES ('a', '1')`);
      await new Promise((res) => setTimeout(res, 20));
      order.push('slow');
    });
    const fast = s.tx(async () => {
      order.push('fast');
    });
    const bad = s.tx(async (tx) => {
      await tx.query(`INSERT INTO hub_meta(key, value) VALUES ('b', '1')`);
      throw new Error('nope');
    });
    await Promise.all([slow, fast, bad.catch(() => {})]);
    expect(order).toEqual(['slow', 'fast']);
    expect((await s.query(`SELECT key FROM hub_meta ORDER BY key`)).rows).toEqual([{ key: 'a' }]);
  });
});
