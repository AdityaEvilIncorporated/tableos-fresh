import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { healthOf } from '../services/control-center.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const payload = () => {
  const code = rnd(4);
  return {
    name: `V2 ${code} Kitchen`,
    address: '1 Test Road, Pune 411001',
    gstin: `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`,
    fssai: rnd(14, '0123456789'),
    ownerEmail: `v2-${code.toLowerCase()}@example.test`,
    outletCode: code,
  };
};

describe('health rule', () => {
  const now = new Date('2026-12-13T10:00:00Z');
  const base = { status: 'active' as const, heartbeat: new Date('2026-12-13T09:55:00Z'), printer: 'ok' as const, errors24h: 0, now };
  it('orders suspended, not live, offline, attention, healthy', () => {
    expect(healthOf(base)).toBe('healthy');
    expect(healthOf({ ...base, errors24h: 2 })).toBe('attention');
    expect(healthOf({ ...base, printer: 'failed' })).toBe('attention');
    expect(healthOf({ ...base, heartbeat: new Date('2026-12-13T09:44:00Z'), errors24h: 3 })).toBe('offline');
    expect(healthOf({ ...base, heartbeat: new Date('2026-12-13T09:45:00Z') })).toBe('healthy');
    expect(healthOf({ ...base, heartbeat: null })).toBe('not_live');
    expect(healthOf({ ...base, status: 'suspended', heartbeat: null })).toBe('suspended');
  });
});

describe.skipIf(!hasDb)('control center v2', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function signIn(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    const api = createClient(s.url);
    const r = await api.post('/api/auth/sign-in/email', { email, password });
    expect(r.status, r.text).toBe(200);
    const v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) });
    expect(v.status, v.text).toBe(200);
    return api;
  }
  const superAdmin = () => signIn('admin@tableos.test', 'demo-admin-pass');
  const support = () => signIn('support@tableos.test', 'demo-support-pass');

  async function create(a: TestClient) {
    const p = payload();
    const r = await a.post('/api/admin/restaurants', p);
    expect(r.status, r.text).toBe(201);
    return { ...r.body.restaurant, payload: p, inviteLink: r.body.inviteLink as string };
  }

  it('lists restaurants with health, totals, search, filters and sort', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const me = await a.get('/api/admin/me');
    expect(me.body).toMatchObject({ email: 'admin@tableos.test', role: 'super_admin', roleName: 'Super admin' });
    const r = await create(a);
    const all = await a.get('/api/admin/restaurants');
    expect(all.status).toBe(200);
    expect(all.body.totals.restaurants).toBe(all.body.restaurants.length);
    const row = all.body.restaurants.find((x: { id: string }) => x.id === r.id);
    expect(row).toMatchObject({ health: 'not_live', healthName: 'Not live', lastHeartbeatAt: null, ordersToday: 0, salesTodayPaise: 0, printer: 'not_tested', errors24h: 0, progress: '0 of 5 done' });

    const byCode = await a.get(`/api/admin/restaurants?q=${r.payload.outletCode.toLowerCase()}`);
    expect(byCode.body.restaurants.map((x: { id: string }) => x.id)).toEqual([r.id]);
    const byEmail = await a.get(`/api/admin/restaurants?q=${encodeURIComponent(r.payload.ownerEmail)}`);
    expect(byEmail.body.restaurants.map((x: { id: string }) => x.id)).toEqual([r.id]);
    const byGstin = await a.get(`/api/admin/restaurants?q=${r.payload.gstin}`);
    expect(byGstin.body.restaurants).toHaveLength(1);

    const notLive = await a.get('/api/admin/restaurants?health=not_live');
    expect(notLive.body.restaurants.every((x: { health: string }) => x.health === 'not_live')).toBe(true);
    expect(notLive.body.restaurants.some((x: { id: string }) => x.id === r.id)).toBe(true);

    const names = (await a.get('/api/admin/restaurants?sort=name&dir=desc')).body.restaurants.map((x: { name: string }) => x.name.toLowerCase());
    expect(names).toEqual([...names].sort().reverse());
    const created = (await a.get('/api/admin/restaurants?sort=created')).body.restaurants;
    expect(created[0].id).toBe(r.id);

    const bad = await a.get('/api/admin/restaurants?sort=price&status=gone&health=meh');
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toEqual({
      status: 'Choose All, Active or Suspended.',
      health: 'Choose health from the list.',
      sort: 'Choose a sort from the list.',
    });
  });

  it('turns live after a heartbeat and shows orders, sales and printer state', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const demo = (await a.get('/api/admin/restaurants?q=DEMO')).body.restaurants.find((x: { outletCode: string }) => x.outletCode === 'DEMO');
    const pool = getOwnerPool();
    const seen = (await pool.query(`SELECT 'o' AS k, id, last_seen_at FROM outlets WHERE restaurant_id = $1 UNION ALL SELECT 't', id, last_seen_at FROM terminals WHERE restaurant_id = $1`, [demo.id])).rows;
    try {
      await pool.query(`UPDATE outlets SET last_seen_at = now() WHERE restaurant_id = $1`, [demo.id]);
      const live = (await a.get(`/api/admin/restaurants/${demo.id}`)).body.restaurant;
      expect(['healthy', 'attention']).toContain(live.health);
      // A failed print turns the printer Failed and the restaurant to Attention.
      const outlet = (await pool.query(`SELECT id FROM outlets WHERE restaurant_id = $1`, [demo.id])).rows[0].id;
      await pool.query(`INSERT INTO print_jobs(restaurant_id, outlet_id, kind, status, error) VALUES ($1, $2, 'test', 'failed', 'unit test')`, [demo.id, outlet]);
      const after = (await a.get(`/api/admin/restaurants/${demo.id}`)).body.restaurant;
      expect(after).toMatchObject({ printer: 'failed', health: 'attention' });
      expect(after.errors24h).toBeGreaterThanOrEqual(1);
      await pool.query(`INSERT INTO print_jobs(restaurant_id, outlet_id, kind, status) VALUES ($1, $2, 'test', 'printed')`, [demo.id, outlet]);
      expect((await a.get(`/api/admin/restaurants/${demo.id}`)).body.restaurant.printer).toBe('ok');
      // Older than 15 minutes is Offline.
      await pool.query(`UPDATE outlets SET last_seen_at = now() - interval '20 minutes' WHERE restaurant_id = $1`, [demo.id]);
      await pool.query(`UPDATE terminals SET last_seen_at = now() - interval '20 minutes' WHERE restaurant_id = $1`, [demo.id]);
      expect((await a.get(`/api/admin/restaurants/${demo.id}`)).body.restaurant.health).toBe('offline');
    } finally {
      // Put the Demo Dhaba back as it was for other tests (QR ordering needs a fresh heartbeat).
      await pool.query(`DELETE FROM print_jobs WHERE restaurant_id = $1 AND kind = 'test' AND ref_id IS NULL AND (error = 'unit test' OR created_at > now() - interval '1 minute')`, [demo.id]);
      for (const x of seen) await pool.query(`UPDATE ${x.k === 'o' ? 'outlets' : 'terminals'} SET last_seen_at = $2 WHERE id = $1`, [x.id, x.last_seen_at]);
    }
  });

  it('shows outlets, staff counts, invites, notes and activity on the detail', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const r = await create(a);
    const empty = await a.post(`/api/admin/restaurants/${r.id}/notes`, { body: '  ' });
    expect(empty.status).toBe(422);
    expect(empty.body.error.fields.body).toBe('Write a note of 1 to 1000 characters.');
    const n = await a.post(`/api/admin/restaurants/${r.id}/notes`, { body: 'Called the owner, visit on Monday.' });
    expect(n.status).toBe(201);
    expect(n.body.notes[0]).toMatchObject({ author: 'admin@tableos.test', body: 'Called the owner, visit on Monday.' });
    const o = await a.get(`/api/admin/restaurants/${r.id}/overview`);
    expect(o.status).toBe(200);
    expect(o.body.outlets).toEqual([
      expect.objectContaining({ code: r.payload.outletCode, tills: 0, lastHeartbeatAt: null, hubConnected: false, staff: expect.objectContaining({ active: 0, inactive: 0 }) }),
    ]);
    expect(o.body.invites).toEqual([expect.objectContaining({ email: r.payload.ownerEmail, state: 'pending' })]);
    expect(o.body.notes).toHaveLength(1);
    expect(o.body.activity.map((x: { action: string }) => x.action)).toEqual(['restaurant.note_added', 'restaurant.created']);
    const demo = (await a.get('/api/admin/restaurants?q=DEMO')).body.restaurants.find((x: { outletCode: string }) => x.outletCode === 'DEMO');
    const d = (await a.get(`/api/admin/restaurants/${demo.id}/overview`)).body;
    expect(d.outlets[0].staff.owner).toBe(1);
    expect(d.outlets[0].staff.active).toBeGreaterThan(1);
  });

  it('notes are not readable by the app database role (owners never see them)', async () => {
    const r = await getOwnerPool().query(`SELECT has_table_privilege('tableos_app', 'admin_notes', 'SELECT') AS notes, has_table_privilege('tableos_app', 'admin_audit_log', 'SELECT') AS audit`);
    expect(r.rows[0]).toEqual({ notes: false, audit: false });
  });

  it('bulk suspend and reactivate need a reason, skip restaurants already in that state and log each change', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const one = await create(a);
    const two = await create(a);
    const noReason = await a.post('/api/admin/restaurants/bulk', { ids: [one.id, two.id], action: 'suspend', reason: '' });
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.fields.reason).toBe('Enter a reason of 3 to 200 characters.');
    const badIds = await a.post('/api/admin/restaurants/bulk', { ids: [], action: 'freeze', reason: 'xyz' });
    expect(badIds.body.error.fields).toEqual({ ids: 'Select 1 to 100 restaurants.', action: 'Choose Suspend or Reactivate.' });
    expect((await a.post(`/api/admin/restaurants/${one.id}/suspend`, { reason: 'Unpaid invoice' })).status).toBe(200);
    const bulk = await a.post('/api/admin/restaurants/bulk', { ids: [one.id, two.id], action: 'suspend', reason: 'Closed for renovation' });
    expect(bulk.status, bulk.text).toBe(200);
    expect(bulk.body.message).toBe('1 suspended, 1 already suspended.');
    expect(bulk.body.changed).toEqual([two.name]);
    const back = await a.post('/api/admin/restaurants/bulk', { ids: [one.id, two.id], action: 'reactivate', reason: 'Reopened' });
    expect(back.body.message).toBe('2 reactivated.');
    const audit = await a.get(`/api/admin/audit?restaurant=${two.id}`);
    expect(audit.body.entries.map((e: { action: string }) => e.action)).toEqual(['restaurant.reactivated', 'restaurant.suspended', 'restaurant.created']);
    expect(audit.body.entries[1].summary).toBe(`${two.name} suspended. Reason: Closed for renovation.`);
    expect(audit.body.entries[1].adminEmail).toBe('admin@tableos.test');
  });

  it('support admins can read, add notes and view as owner, but not change status, create, audit or manage admins', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const r = await create(a);
    const sup = await support();
    expect((await sup.get('/api/admin/me')).body.role).toBe('support');
    expect((await sup.get('/api/admin/restaurants')).status).toBe(200);
    expect((await sup.get(`/api/admin/restaurants/${r.id}/overview`)).status).toBe(200);
    expect((await sup.post(`/api/admin/restaurants/${r.id}/notes`, { body: 'Support note' })).status).toBe(201);
    expect((await sup.post(`/api/admin/restaurants/${r.id}/invites`)).status).toBe(201);
    for (const [method, path, body] of [
      ['POST', `/api/admin/restaurants/${r.id}/suspend`, {}],
      ['POST', `/api/admin/restaurants/${r.id}/reactivate`, {}],
      ['POST', '/api/admin/restaurants/bulk', { ids: [r.id], action: 'suspend', reason: 'test' }],
      ['POST', '/api/admin/restaurants', payload()],
      ['GET', '/api/admin/audit', undefined],
      ['GET', '/api/admin/admins', undefined],
      ['POST', '/api/admin/admins', { email: 'x@example.test', role: 'support' }],
    ] as const) {
      const res = await sup.request(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.message).toBe('Only super admins can do this. Ask a super admin.');
    }
    // Owners are refused all admin routes.
    const owner = createClient(s.url);
    await owner.post('/api/auth/sign-in/email', { email: 'owner@demo.test', password: 'demo-owner-pass' });
    expect((await owner.get('/api/admin/restaurants')).status).toBe(403);
    expect((await owner.get(`/api/admin/restaurants/${r.id}/view`)).status).toBe(403);
  });

  it('view as owner needs a reason, logs in both logs and only reads within the window', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const demo = (await a.get('/api/admin/restaurants?q=DEMO')).body.restaurants.find((x: { outletCode: string }) => x.outletCode === 'DEMO');
    const fresh = await create(a);
    const sup = await support();
    const early = await sup.get(`/api/admin/restaurants/${fresh.id}/view`);
    expect(early.status).toBe(403);
    expect(early.body.error.message).toBe('Start View as owner again. Each visit is logged.');
    expect((await sup.post(`/api/admin/restaurants/${fresh.id}/view-as`, {})).status).toBe(422);
    expect((await sup.get(`/api/admin/restaurants/${fresh.id}/view`)).status).toBe(403);
    const start = await sup.post(`/api/admin/restaurants/${demo.id}/view-as`, { reason: 'Owner asked about a missing table' });
    expect(start.status, start.text).toBe(201);
    const v = await sup.get(`/api/admin/restaurants/${demo.id}/view`);
    expect(v.status, v.text).toBe(200);
    expect(v.body).toMatchObject({ readOnly: true, restaurant: { id: demo.id }, outlet: { code: 'DEMO' } });
    expect(v.body.tables.length).toBeGreaterThan(0);
    expect(v.body.menu.categories.length).toBeGreaterThan(0);
    expect(v.body.staff[0]).not.toHaveProperty('pin');
    expect(JSON.stringify(v.body)).not.toMatch(/pin_hash|pinHash|pin_lookup/);
    // The other admin has not started a visit there, so they cannot read it.
    expect((await a.get(`/api/admin/restaurants/${fresh.id}/view`)).status).toBe(403);
    // Logged for TableOS and for the owner.
    const audit = (await a.get(`/api/admin/audit?action=restaurant.viewed_as_owner&restaurant=${demo.id}`)).body.entries[0];
    expect(audit).toMatchObject({ adminEmail: 'support@tableos.test', summary: 'Viewed Demo Dhaba as owner (read only). Reason: Owner asked about a missing table.' });
    const owner = await getOwnerPool().query(`SELECT details->>'summary' AS s FROM audit_log WHERE restaurant_id = $1 AND action = 'support.viewed' ORDER BY created_at DESC LIMIT 1`, [demo.id]);
    expect(owner.rows[0].s).toBe('TableOS support viewed your data (read only). Reason: Owner asked about a missing table.');
    // 31 minutes later the window is closed.
    s.clock.set(new Date(Date.now() + 31 * 60_000).toISOString());
    try {
      expect((await sup.get(`/api/admin/restaurants/${demo.id}/view`)).status).toBe(403);
    } finally {
      s.clock.reset();
    }
  });

  it('manages admins with guards for yourself and the last super admin; a turned-off admin is signed out', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const bad = await a.post('/api/admin/admins', { email: 'nope', role: 'boss' });
    expect(bad.body.error.fields).toEqual({ email: 'Enter a valid email address.', role: 'Choose Super admin, Support or Onboarding agent.' });
    const email = `helper-${rnd(6).toLowerCase()}@tableos.test`;
    const add = await a.post('/api/admin/admins', { email, role: 'support' });
    expect(add.status, add.text).toBe(201);
    expect(add.body.setupLink).toMatch(new RegExp(`^${s.url}/admin/setup/[A-Za-z0-9_-]{20,}$`));
    expect(add.body.admin).toMatchObject({ email, role: 'support', disabled: false, twoStepReady: false });
    expect((await a.post('/api/admin/admins', { email, role: 'support' })).body.error.message).toBe('This email is already an admin. Find it in the list.');
    expect((await a.post('/api/admin/admins', { email: 'owner@demo.test' })).body.error.message).toBe('This email belongs to a restaurant owner. Use a different email for the admin.');
    // The setup link works.
    const setup = createClient(s.url);
    expect((await setup.get(`/api/admin-setup/${add.body.setupLink.split('/').pop()}`)).status).toBe(200);

    const list = (await a.get('/api/admin/admins')).body.admins;
    const self = list.find((x: { email: string }) => x.email === 'admin@tableos.test');
    expect((await a.patch(`/api/admin/admins/${self.id}`, { role: 'support' })).body.error.message).toBe(
      'You cannot change your own role or turn off your own account. Ask another super admin.',
    );
    // Make the new admin super, then try to remove the last other super admin path.
    const id = add.body.admin.id;
    expect((await a.patch(`/api/admin/admins/${id}`, { role: 'super_admin' })).body.message).toBe('Saved: role Support → Super admin.');
    expect((await a.patch(`/api/admin/admins/${id}`, { role: 'support' })).status).toBe(200);

    // Turning off the seeded support admin signs them out and blocks sign-in.
    const sup = await support();
    const supRow = list.find((x: { email: string }) => x.email === 'support@tableos.test');
    expect((await a.patch(`/api/admin/admins/${supRow.id}`, { disabled: true })).body.message).toBe('Saved: turned off.');
    expect((await sup.get('/api/admin/restaurants')).status).toBe(401);
    resetSignInLimits();
    const again = await createClient(s.url).post('/api/auth/sign-in/email', { email: 'support@tableos.test', password: 'demo-support-pass' });
    expect(again.status).toBe(403);
    expect(again.body.error.message).toBe('This admin account is turned off. Ask a super admin to turn it on.');
    expect((await a.patch(`/api/admin/admins/${supRow.id}`, { disabled: false })).body.message).toBe('Saved: turned on.');
    expect((await support()).cookies.size).toBeGreaterThan(0);

    const entries = (await a.get('/api/admin/audit?action=admin.')).body.entries as { action: string; target: string }[];
    expect(entries.filter((e) => e.target === email).map((e) => e.action)).toEqual(['admin.role_changed', 'admin.role_changed', 'admin.created']);
    expect(entries.filter((e) => e.target === 'support@tableos.test').slice(0, 2).map((e) => e.action)).toEqual(['admin.enabled', 'admin.disabled']);
  });

  it('refuses to demote or turn off the last active super admin', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const pool = getOwnerPool();
    // Turn every other super admin into support for this check, then restore.
    const others = (await pool.query(`SELECT a.user_id FROM admin_accounts a JOIN "user" u ON u.id = a.user_id WHERE a.role = 'super_admin' AND u.email <> 'admin@tableos.test' AND a.disabled_at IS NULL`)).rows.map((x) => x.user_id);
    await pool.query(`UPDATE admin_accounts SET role = 'support' WHERE user_id = ANY($1)`, [others]);
    try {
      const helper = `last-${rnd(6).toLowerCase()}@tableos.test`;
      const add = await a.post('/api/admin/admins', { email: helper, role: 'super_admin' });
      // With a second super admin, the first may be changed by the second; the guard is per remaining count.
      const self = (await a.get('/api/admin/admins')).body.admins.find((x: { email: string }) => x.email === 'admin@tableos.test');
      await pool.query(`UPDATE admin_accounts SET disabled_at = now() WHERE user_id = $1`, [add.body.admin.id]);
      // Only admin@tableos.test is an active super admin now; a direct update through the service guard must refuse.
      const { updateAdminAccount } = await import('../services/admin-accounts.ts');
      await expect(updateAdminAccount(pool, self.id, { role: 'support' }, { id: add.body.admin.id, email: helper })).rejects.toThrow(
        'This is the last active super admin. Make another admin a super admin first.',
      );
    } finally {
      await pool.query(`UPDATE admin_accounts SET role = 'super_admin' WHERE user_id = ANY($1)`, [others]);
    }
  });

  it('pages the audit log and validates its filters', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const first = await a.get('/api/admin/audit?limit=2');
    expect(first.body.entries).toHaveLength(2);
    expect(first.body.more).toBe(true);
    const last = first.body.entries[1];
    const next = await a.get(`/api/admin/audit?limit=2&before=${encodeURIComponent(`${last.at}~${last.id}`)}`);
    expect(next.body.entries.map((e: { id: string }) => e.id)).not.toContain(last.id);
    expect(Date.parse(next.body.entries[0].at)).toBeLessThanOrEqual(Date.parse(last.at));
    const bad = await a.get('/api/admin/audit?restaurant=nope&from=13-12-2026');
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields).toEqual({ restaurant: 'Choose a restaurant from the list.', from: 'Enter the start date as YYYY-MM-DD.' });
  });

  it('limits admin changes to 60 a minute', async () => {
    resetAdminLimits();
    const a = await superAdmin();
    const r = await create(a);
    let last = 0;
    // Creating the restaurant was the first change.
    for (let i = 0; i < 59; i++) last = (await a.post(`/api/admin/restaurants/${r.id}/notes`, { body: `n${i}` })).status;
    expect(last).toBe(201);
    const over = await a.post(`/api/admin/restaurants/${r.id}/notes`, { body: 'one too many' });
    expect(over.status).toBe(429);
    expect(over.body.error.message).toBe('Too many changes in a minute. Wait a moment, then try again.');
    // Reading is not limited.
    expect((await a.get('/api/admin/restaurants')).status).toBe(200);
    resetAdminLimits();
  });
});
