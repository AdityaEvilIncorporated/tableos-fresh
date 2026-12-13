import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totp, base32Decode } from '../core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { resetSignInLimits } from './routes/auth.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ids, sha256 } from '../db/seed-data.ts';
import { createAdmin } from '../server/create-admin.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const code = () => totp(base32Decode(ADMIN_TOTP_BASE32), Date.now());

describe.skipIf(!hasDb)('auth and roles', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  it('admin needs password and TOTP', async () => {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' })).status).toBe(200);
    expect((await api.get('/api/me')).status).toBe(401);
    const bad = await api.post('/api/auth/two-factor/verify-totp', { code: code() === '000000' ? '111111' : '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.message).toBe('That code is not correct. Enter the current 6-digit code from your authenticator app.');
    const ok = await api.post('/api/auth/two-factor/verify-totp', { code: code() });
    expect(ok.status, ok.text).toBe(200);
    const me = await api.get('/api/me');
    expect(me.body.role).toBe('admin');
  });

  it('wrong password, sign-up and per-email limits', async () => {
    resetSignInLimits();
    const api = createClient(s.url);
    const wrong = await api.post('/api/auth/sign-in/email', { email: 'Owner@Demo.test ', password: 'nope-nope-nope' });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: { code: 'invalid_login', message: 'Email or password is not correct.' } });
    const up = await api.post('/api/auth/sign-up/email', { email: 'x@y.zz', password: 'long-enough-pass', name: 'X' });
    expect(up.status).toBe(403);
    for (let i = 0; i < 9; i++) await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'nope-nope-nope' });
    const limited = await api.post('/api/auth/sign-in/email', { email: 'OWNER@demo.test', password: 'demo-owner-pass' });
    expect(limited.status).toBe(429);
    // Other emails from the same address are not affected.
    expect((await api.post('/api/auth/sign-in/email', { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass' })).status).toBe(200);
    resetSignInLimits();
  });

  async function till(pin?: string) {
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' })).status).toBe(200);
    const t = await api.post('/api/pos/terminals', { name: 'Test till' });
    expect(t.status, t.text).toBe(201);
    if (pin) expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    return api;
  }

  it('owner registers a till and is the current user; PIN switches staff', async () => {
    const api = await till();
    let me = await api.get('/api/me');
    expect(me.body.staff).toMatchObject({ name: 'Priya', role: 'owner' });
    expect(me.body.outlet.code).toBe('DEMO');
    expect(me.body.permissions).toContain('staff.manage');
    await api.post('/api/pos/switch-user', { pin: '3333' });
    me = await api.get('/api/me');
    expect(me.body.staff).toMatchObject({ name: 'Ravi', role: 'waiter' });
    expect(me.body.permissions).toEqual(['orders.take', 'stock.mark', 'qr.decide']);
    const denied = await api.get('/api/staff');
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe('Only the owner can manage staff.');
    await api.post('/api/pos/sign-out-user');
    expect((await api.get('/api/me')).status).toBe(200); // still the owner's online session
    expect((await api.get('/api/staff')).status).toBe(401);
  });

  it('locks the till after five wrong PINs, for five minutes', async () => {
    const api = await till();
    const msgs = [];
    for (let i = 0; i < 5; i++) msgs.push((await api.post('/api/pos/switch-user', { pin: '0000' })).body.error.message);
    expect(msgs).toEqual(['Wrong PIN. 4 attempts left.', 'Wrong PIN. 3 attempts left.', 'Wrong PIN. 2 attempts left.', 'Wrong PIN. 1 attempt left.', 'Too many wrong PINs. Try again in 5 minutes.']);
    expect((await api.post('/api/pos/switch-user', { pin: '1111' })).status).toBe(429);
    const later = new Date(Date.now() + 5 * 60_000 + 1000).toISOString();
    expect((await api.post('/api/pos/switch-user', { pin: '1111' }, { 'x-tableos-now': later })).status).toBe(200);
    expect((await api.post('/api/pos/switch-user', { pin: '12' })).status).toBe(422);
  });

  it('owner manages staff', async () => {
    const api = await till();
    const pin = String(5000 + Math.floor(Math.random() * 999));
    const c = await api.post('/api/staff', { name: 'Neha', role: 'cashier', pin });
    expect(c.status, c.text).toBe(201);
    expect((await api.post('/api/staff', { name: 'Dup', role: 'waiter', pin: '1111' })).body.error.message).toBe(
      'This PIN is already used by another staff member. Choose a different PIN.',
    );
    expect((await api.post('/api/staff', { name: '', role: 'boss', pin: '1' })).body.error.fields).toEqual({
      name: 'Enter a name of up to 40 characters.', role: 'Choose manager, cashier, waiter or kitchen.', pin: 'PIN must be 4 digits.',
    });
    const list = (await api.get('/api/staff')).body.staff;
    const owner = list.find((x: { role: string }) => x.role === 'owner');
    expect(list[0].role).toBe('owner');
    expect((await api.patch(`/api/staff/${owner.id}`, { active: false })).status).toBe(409);
    expect((await api.patch(`/api/staff/${c.body.staff.id}`, { active: false })).body.staff.active).toBe(false);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(401);
  });

  it('owner invite: validation, accept once, expired', async () => {
    const token = `unit-invite-v-${Date.now()}`;
    await getOwnerPool().query(`INSERT INTO invitations(restaurant_id, email, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [
      ids.restaurant('FRSH'), `v-${Date.now()}@example.com`, sha256(token),
    ]);
    const api = createClient(s.url);
    const v = await api.post(`/api/invites/${token}/accept`, { password: 'short', confirmPassword: 'other', pin: '12' });
    expect(v.status).toBe(422);
    expect(v.body.error.fields).toEqual({ password: 'Use at least 10 characters.', confirmPassword: 'The passwords do not match.', pin: 'PIN must be 4 digits.' });
    const exp = await api.post('/api/invites/seed-invite-token-expired/accept', { password: 'new-owner-pass-1', confirmPassword: 'new-owner-pass-1', pin: '5555' });
    expect(exp.status).toBe(409);
    expect(exp.body.error.message).toBe('This invite link has expired. Ask TableOS support for a new one.');
    expect((await api.get('/api/invites/nope')).status).toBe(404);
  });

  it('admin setup link: unknown token is refused', async () => {
    const api = createClient(s.url);
    const r = await api.get('/api/admin-setup/not-a-real-token');
    expect(r.status).toBe(404);
    expect(r.body.error.message).toBe('This setup link is no longer valid. Ask for a new one.');
  });

  it('admin setup: password + TOTP, then sign in with both; link works once', async () => {
    const email = `new-admin-${Date.now()}@example.com`;
    const { token } = await createAdmin({ email, baseUrl: s.url });
    const api = createClient(s.url);
    const g = await api.get(`/api/admin-setup/${token}`);
    expect(g.status).toBe(200);
    expect(g.body.otpauthUri).toContain(`secret=${g.body.totpSecret}`);
    const key = base32Decode(g.body.totpSecret);
    const bad = await api.post(`/api/admin-setup/${token}/complete`, { password: 'admin-pass-123', confirmPassword: 'admin-pass-123', code: '12345' });
    expect(bad.status).toBe(422);
    const ok = await api.post(`/api/admin-setup/${token}/complete`, { password: 'admin-pass-123', confirmPassword: 'admin-pass-123', code: totp(key, Date.now()) });
    expect(ok.body.message).toBe('Admin account ready. Sign in to continue.');
    expect((await api.get(`/api/admin-setup/${token}`)).status).toBe(404);
    expect((await api.post('/api/auth/sign-in/email', { email, password: 'admin-pass-123' })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(key, Date.now()) })).status).toBe(200);
    expect((await api.get('/api/me')).body.role).toBe('admin');
  });

  it('owner invite accepted once creates the owner and their PIN', async () => {
    const token = `unit-invite-${Date.now()}`;
    const email = `fresh-${Date.now()}@example.com`;
    await getOwnerPool().query(`INSERT INTO invitations(restaurant_id, email, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [
      ids.restaurant('FRSH'), email, sha256(token),
    ]);
    const api = createClient(s.url);
    expect((await api.get(`/api/invites/${token}`)).body).toMatchObject({ email, restaurant: 'Fresh Bowl', outletCode: 'FRSH' });
    const pin = String(6000 + Math.floor(Math.random() * 999));
    const ok = await api.post(`/api/invites/${token}/accept`, { password: 'fresh-pass-12', confirmPassword: 'fresh-pass-12', pin });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.message).toBe('Account created. Sign in to continue.');
    const again = await api.post(`/api/invites/${token}/accept`, { password: 'fresh-pass-12', confirmPassword: 'fresh-pass-12', pin });
    expect(again.body.error.message).toBe('This invite link has already been used. Sign in instead.');
    expect((await api.post('/api/auth/sign-in/email', { email, password: 'fresh-pass-12' })).status).toBe(200);
    expect((await api.post('/api/pos/terminals', {})).status).toBe(201);
    expect((await api.post('/api/pos/switch-user', { pin })).status).toBe(200);
    const me = (await api.get('/api/me')).body;
    expect(me.outlet.code).toBe('FRSH');
    expect(me.staff.role).toBe('owner');
  });
});
