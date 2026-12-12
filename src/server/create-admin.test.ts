import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../db/seed-data.ts';
import { createAdmin } from './create-admin.ts';

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('admin:create', () => {
  it('creates a passwordless admin with a 24-hour setup link', async () => {
    const email = `admin-${Date.now()}@example.com`;
    const r = await createAdmin({ email, baseUrl: 'https://x.example/' });
    expect(r.message).toBe(`Admin setup link: https://x.example/admin/setup/${r.token} (valid 24 hours)`);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const u = await c.query(`select u.role, (select count(*)::int from account a where a."userId" = u.id) accounts,
        t.expires_at - now() > interval '23 hours' as fresh from "user" u join admin_setup_tokens t on t.user_id = u.id where u.email = $1 and t.token_hash = $2`, [email, sha256(r.token)]);
      expect(u.rows[0]).toEqual({ role: 'admin', accounts: 0, fresh: true });
    } finally {
      await c.end();
    }
    await expect(createAdmin({ email: 'owner@demo.test', baseUrl: 'x' })).rejects.toThrow(/restaurant owner account/);
    await expect(createAdmin({ email: 'nope', baseUrl: 'x' })).rejects.toThrow(/not an email/);
  });
});
