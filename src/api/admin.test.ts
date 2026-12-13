import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32, ids } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { suggestCode } from '../services/restaurants.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const payload = (over: Record<string, string> = {}) => {
  const code = rnd(4);
  return {
    name: `Unit ${code} Kitchen`,
    address: '1 Test Road, Pune 411001',
    gstin: `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`,
    fssai: rnd(14, '0123456789'),
    ownerEmail: `unit-${code.toLowerCase()}@example.test`,
    outletCode: code,
    ...over,
  };
};

describe('outlet code suggestion', () => {
  it('uses initials, else the first letters', () => {
    expect(suggestCode('Spice Court')).toBe('SC');
    expect(suggestCode('Tandoor Tales of Jaipur City')).toBe('TTOJ');
    expect(suggestCode('Dosa')).toBe('DOSA');
    expect(suggestCode('Chaayos')).toBe('CHAA');
  });
});

describe.skipIf(!hasDb)('control center', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function admin() {
    resetSignInLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    const v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) });
    expect(v.status, v.text).toBe(200);
    return api;
  }

  it('admin routes need an admin session', async () => {
    const anon = createClient(s.url);
    expect((await anon.get('/api/admin/restaurants')).status).toBe(401);
    const owner = createClient(s.url);
    await owner.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' });
    const r = await owner.post('/api/admin/restaurants', payload());
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe('Only TableOS admins can do this.');
  });

  it('creates a restaurant with outlet and a 7-day invite; checklist starts at 0 of 5', async () => {
    const a = await admin();
    const p = payload({ gstin: '29ABC', fssai: '12', outletCode: 'toolong' });
    const bad = await a.post('/api/admin/restaurants', p);
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toEqual({
      gstin: 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5.',
      fssai: 'FSSAI number must be 14 digits.',
      outletCode: 'Outlet code must be 1 to 4 capital letters or digits.',
    });
    const good = payload({ outletCode: rnd(3).toLowerCase() });
    const r = await a.post('/api/admin/restaurants', good);
    expect(r.status, r.text).toBe(201);
    expect(r.body.message).toBe('Restaurant created');
    expect(r.body.restaurant).toMatchObject({ outletCode: good.outletCode.toUpperCase(), status: 'active', progress: '0 of 5 done', ownerJoined: false });
    expect(r.body.inviteLink).toMatch(new RegExp(`^${s.url}/invite/[A-Za-z0-9_-]{20,}$`));
    const exp = Date.parse(r.body.invite.expiresAt) - Date.now();
    expect(exp).toBeGreaterThan(6.9 * 86400_000);
    expect(exp).toBeLessThan(7.1 * 86400_000);
    const dupEmail = await a.post('/api/admin/restaurants', payload({ ownerEmail: 'owner@demo.test' }));
    expect(dupEmail.status).toBe(409);

    const again = await a.post(`/api/admin/restaurants/${r.body.restaurant.id}/invites`);
    expect(again.status).toBe(201);
    expect(again.body.inviteLink).not.toBe(r.body.inviteLink);
    expect((await a.post(`/api/admin/restaurants/${ids.restaurant('DEMO')}/invites`)).status).toBe(409);
  });

  it('checklist is computed from live data', async () => {
    const a = await admin();
    const pool = getOwnerPool();
    const id = ids.restaurant('FRSH');
    const before = (await a.get(`/api/admin/restaurants/${id}`)).body.checklist;
    expect(before.find((c: { key: string }) => c.key === 'printer').done).toBe(false);
    await pool.query(`UPDATE outlets SET printer_tested_at = now() WHERE restaurant_id = $1`, [id]);
    try {
      const after = (await a.get(`/api/admin/restaurants/${id}`)).body;
      expect(after.checklist.find((c: { key: string }) => c.key === 'printer').status).toBe('Done');
    } finally {
      await pool.query(`UPDATE outlets SET printer_tested_at = NULL WHERE restaurant_id = $1`, [id]);
    }
  });

  it('suspension blocks owner sign-in and till setup but keeps existing sessions', async () => {
    const a = await admin();
    const id = ids.restaurant('CAFE');
    const owner = createClient(s.url);
    expect((await owner.post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Before' })).status).toBe(201);
    const susp = await a.post(`/api/admin/restaurants/${id}/suspend`);
    try {
      expect(susp.body.restaurant.status).toBe('suspended');
      expect((await owner.get('/api/me')).status).toBe(200);
      const t = await owner.post('/api/pos/terminals', { name: 'After' });
      expect(t.status).toBe(409);
      expect(t.body.error.message).toBe('This restaurant is suspended. Contact TableOS support to reactivate it.');
      const fresh = createClient(s.url);
      const si = await fresh.post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' });
      expect(si.status).toBe(409);
      expect(si.headers.get('set-cookie')).toBeNull();
      expect((await fresh.get('/api/me')).status).toBe(401);
      const wrong = await fresh.post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'wrong-password-1' });
      expect(wrong.status).toBe(401);
    } finally {
      const re = await a.post(`/api/admin/restaurants/${id}/reactivate`);
      expect(re.body.restaurant.status).toBe('active');
    }
    expect((await createClient(s.url).post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' })).status).toBe(200);
  });

  it('a retried create with the same requestId returns the first restaurant, not a second one', async () => {
    const api = await admin();
    const body = { ...payload(), requestId: crypto.randomUUID() };
    const a = await api.post('/api/admin/restaurants', body);
    expect(a.status, a.text).toBe(201);
    const b = await api.post('/api/admin/restaurants', body);
    expect(b.status, b.text).toBe(201);
    expect(b.body.restaurant.id).toBe(a.body.restaurant.id);
    expect(b.body.inviteLink).not.toBe(a.body.inviteLink);
    const n = await getOwnerPool().query('SELECT count(*)::int n FROM restaurants WHERE gstin = $1', [body.gstin]);
    expect(n.rows[0].n).toBe(1);
    const other = await api.post('/api/admin/restaurants', { ...payload(), outletCode: body.outletCode });
    expect(other.status).toBe(409);
    expect(other.body.error?.code ?? other.body.code).toBe('outlet_code_taken');
  });
});
