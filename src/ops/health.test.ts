import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetAdminLimits } from '../api/routes/admin.ts';
import { resetSignInLimits } from '../api/routes/auth.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getAppPool, getOwnerPool, timeouts } from '../db/pg.ts';
import { seed } from '../db/seed.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { withTenant } from '../db/tenant.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';
import { hubLevel, isBusinessHours } from './db-health.ts';
import { checkRestaurant } from './integrity.ts';
import { applyRetention, RULES } from './retention.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const gstin = () => `27${rnd(5)}${rnd(4, '0123456789')}${rnd(1)}1Z${rnd(1, '0123456789')}`;

describe('hub health levels', () => {
  // 06:30 UTC is 12:00 in India (open); 20:30 UTC is 02:00 (closed).
  const noon = new Date('2026-12-14T06:30:00Z');
  const night = new Date('2026-12-14T20:30:00Z');
  const ago = (now: Date, min: number) => new Date(now.getTime() - min * 60_000);
  const base = { queue_size: 0, oldest_unsynced_at: null, conflicts: 0 };
  it('follows the plan thresholds, and silence at night is not an alarm', () => {
    expect(isBusinessHours(noon)).toBe(true);
    expect(isBusinessHours(night)).toBe(false);
    expect(hubLevel({ ...base, last_seen_at: ago(noon, 2), last_backup_at: ago(noon, 60) }, noon).level).toBe('green');
    expect(hubLevel({ ...base, last_seen_at: ago(noon, 20), last_backup_at: ago(noon, 60) }, noon)).toEqual({ level: 'amber', reasons: ['No sync for over 15 minutes.'] });
    expect(hubLevel({ ...base, last_seen_at: ago(noon, 130), last_backup_at: ago(noon, 60) }, noon).level).toBe('red');
    expect(hubLevel({ ...base, last_seen_at: ago(night, 300), last_backup_at: ago(night, 60) }, night).level).toBe('green');
    expect(hubLevel({ ...base, queue_size: 150, last_seen_at: ago(noon, 1), last_backup_at: ago(noon, 60) }, noon).reasons).toEqual(['150 changes waiting to sync.']);
    expect(hubLevel({ ...base, oldest_unsynced_at: ago(noon, 61), last_seen_at: ago(noon, 1), last_backup_at: ago(noon, 60) }, noon).level).toBe('red');
    expect(hubLevel({ ...base, last_seen_at: ago(noon, 1), last_backup_at: ago(noon, 25 * 60) }, noon).reasons).toEqual(['No backup on the PC in the last 24 hours.']);
    // A hub that never reported its status (an older app) is not blamed for backups.
    expect(hubLevel({ ...base, queue_size: null, last_seen_at: ago(noon, 1), last_backup_at: null }, noon).level).toBe('green');
    expect(hubLevel({ ...base, conflicts: 2, last_seen_at: ago(noon, 1), last_backup_at: ago(noon, 60) }, noon).level).toBe('amber');
  });
});

describe.skipIf(!hasDb)('database health and integrity (C5)', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function admin(email = 'admin@tableos.test', password = 'demo-admin-pass') {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }

  /** A restaurant with two paid bills and one void bill. */
  async function restaurant() {
    const a = await admin();
    const code = rnd(4);
    const email = `health-${code.toLowerCase()}@example.test`;
    const r = await a.post('/api/admin/restaurants', {
      name: `Health ${code} Cafe`, address: '1 Test Road, Pune 411001', gstin: gstin(), fssai: rnd(14, '0123456789'), ownerEmail: email, outletCode: code,
    });
    expect(r.status, r.text).toBe(201);
    const anon = createClient(s.url);
    expect((await anon.post(`/api/invites/${r.body.inviteLink.split('/invite/')[1]}/accept`, { password: 'owner-pass-123', confirmPassword: 'owner-pass-123', pin: '4321' })).status).toBeLessThan(300);
    const owner = createClient(s.url);
    resetSignInLimits();
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'owner-pass-123' })).status).toBe(200);
    expect((await owner.post('/api/pos/terminals', { name: 'Till' })).status).toBe(201);
    expect((await owner.post('/api/pos/switch-user', { pin: '4321' })).status).toBeLessThan(300);
    const t = (await owner.post('/api/tables', { label: 'T1', seats: 4 })).body.table;
    const cat = await owner.post('/api/categories', { name: 'Drinks' });
    const item = (await owner.post('/api/menu/items', { categoryId: cat.body.category.id, name: 'Lassi', pricePaise: 8000, gstRate: 5 })).body.item;
    const bills: { id: string; invoice: string }[] = [];
    for (let i = 0; i < 3; i++) {
      expect((await owner.post(`/api/tables/${t.id}/items`, { menuItemId: item.id, qty: i + 1 })).status).toBe(201);
      const b = (await owner.post(`/api/tables/${t.id}/bill`, {})).body.bill;
      bills.push(b);
      if (i === 1) expect((await owner.post(`/api/bills/${b.id}/void`, { reason: 'Wrong table', approverPin: '4321' })).status).toBeLessThan(300);
      else expect((await owner.post(`/api/bills/${b.id}/payments`, { method: 'cash' })).status).toBe(201);
    }
    return { a, id: r.body.restaurant.id as string, bills, code };
  }

  it('hot paths use their indexes under the app role', async () => {
    const plan = async (sql: string, params: unknown[]) =>
      withTenant({ restaurantId: '00000000-0000-0000-0000-000000000000', outletId: '00000000-0000-0000-0000-000000000000' }, async (db) => {
        await db.query('SET LOCAL enable_seqscan = off');
        return (await db.query(`EXPLAIN ${sql}`, params)).rows.map((r) => r['QUERY PLAN']).join('\n');
      });
    const o = '00000000-0000-0000-0000-000000000000';
    expect(await plan(`SELECT id FROM orders WHERE outlet_id = $1 AND business_date = $2`, [o, '2026-12-13'])).toMatch(/orders_outlet_date_idx/);
    expect(await plan(`SELECT id FROM menu_items WHERE restaurant_id = $1 AND deleted_at IS NULL`, [o])).toMatch(/menu_items_restaurant_live_idx/);
    expect(await plan(`SELECT id FROM tables WHERE outlet_id = $1 AND deleted_at IS NULL`, [o])).toMatch(/tables_outlet_live_idx/);
    expect(await plan(`SELECT id FROM staff WHERE outlet_id = $1 AND deleted_at IS NULL`, [o])).toMatch(/staff_outlet_live_idx/);
    const own = await getOwnerPool().connect();
    try {
      await own.query('BEGIN');
      await own.query('SET LOCAL enable_seqscan = off');
      const p = (await own.query(`EXPLAIN SELECT count(*) FROM sync_receipts WHERE terminal_id = $1 AND applied_at > now() - interval '1 day'`, [o])).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(p).toMatch(/sync_receipts_terminal_applied_idx/);
      await own.query('ROLLBACK');
    } finally {
      own.release();
    }
  });

  it('queries time out: 15 s for the app role, 2 minutes for admin work, idle transactions after a minute', async () => {
    expect(timeouts({})).toEqual({ app: 15_000, owner: 120_000, idleInTransaction: 60_000 });
    expect(timeouts({ DB_STATEMENT_TIMEOUT_MS: '5000' }).app).toBe(5000);
    expect((await getAppPool().query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('15s');
    expect((await getOwnerPool().query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('2min');
    expect((await getAppPool().query('SHOW idle_in_transaction_session_timeout')).rows[0].idle_in_transaction_session_timeout).toBe('1min');
  });

  it('integrity: a clean restaurant passes; gaps, wrong totals, payment mismatches and foreign links are found', async () => {
    const x = await restaurant();
    const db = getOwnerPool();
    const clean = await checkRestaurant(db, x.id);
    expect(clean.filter((c) => !c.ok), JSON.stringify(clean)).toEqual([]);
    expect(clean.map((c) => c.name)).toEqual([
      'Rows belong to this restaurant', 'No orphan orders or bills', 'Invoice numbers have no gaps',
      'Invoice counters are ahead of the last bill', 'Bill totals add up', 'Payments match bills',
    ]);

    const other = await restaurant();
    const [first, , third] = x.bills;
    await db.query('BEGIN');
    try {
      // A missing invoice number, a total that does not add up, a payment that does not match, a line pointing elsewhere.
      await db.query(`UPDATE bills SET seq = seq + 10 WHERE id = $1`, [third.id]);
      await db.query(`UPDATE bills SET total_paise = total_paise + 100 WHERE id = $1`, [first.id]);
      await db.query(`UPDATE bills SET paid_paise = paid_paise - 1 WHERE id = $1`, [third.id]);
      await db.query(`UPDATE bill_lines SET bill_id = (SELECT id FROM bills WHERE restaurant_id = $2 LIMIT 1) WHERE id = (SELECT id FROM bill_lines WHERE bill_id = $1 LIMIT 1)`, [first.id, other.id]);
      const bad = Object.fromEntries((await checkRestaurant(db, x.id)).map((c) => [c.name, c]));
      expect(bad['Rows belong to this restaurant'].ok).toBe(false);
      expect(bad['Rows belong to this restaurant'].samples).toEqual([{ table: 'bill_lines', column: 'bill_id', rows: 1 }]);
      expect(bad['No orphan orders or bills'].ok).toBe(false);
      expect(bad['Invoice numbers have no gaps'].samples).toEqual([expect.objectContaining({ outlet: x.code, missing: 10 })]);
      expect(bad['Invoice counters are ahead of the last bill'].ok).toBe(false);
      expect(bad['Bill totals add up'].samples).toContainEqual({ invoice: first.invoice });
      expect(bad['Payments match bills'].samples).toContainEqual(expect.objectContaining({ invoice: third.invoice }));
    } finally {
      await db.query('ROLLBACK');
    }
  });

  it('admin data check and DB health: super admins see query text, support admins see figures only', async () => {
    const x = await restaurant();
    const r = await x.a.post(`/api/admin/restaurants/${x.id}/integrity`);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ ok: true, message: 'No problems found.' });
    const run = await getOwnerPool().query(`SELECT status, location FROM backup_runs WHERE kind = 'integrity' ORDER BY started_at DESC LIMIT 1`);
    expect(run.rows[0]).toEqual({ status: 'ok', location: `Health ${x.code} Cafe` });

    const h = await x.a.get('/api/admin/db-health');
    expect(h.status).toBe(200);
    expect(h.body.connections.max).toBeGreaterThan(0);
    expect(h.body.connections.inUse).toBeGreaterThan(0);
    expect(h.body.tables.length).toBeGreaterThan(5);
    expect(h.body.tables[0]).toEqual(expect.objectContaining({ name: expect.any(String), bytes: expect.any(Number), dead: expect.any(Number) }));
    expect(h.body.migrations.latest).toMatch(/^\d{3}_/);
    expect(['green', 'amber', 'red']).toContain(h.body.level);
    const sup = await admin('support@tableos.test', 'demo-support-pass');
    const hs = await sup.get('/api/admin/db-health');
    expect(hs.status).toBe(200);
    expect(hs.body.longest.every((q: { query: string }) => q.query === '')).toBe(true);
    // Anyone else is refused.
    expect((await createClient(s.url).get('/api/admin/db-health')).status).toBe(401);
  });

  it('break glass: a super admin records why before direct database access; support admins cannot', async () => {
    const a = await admin();
    expect((await a.post('/api/admin/break-glass', { reason: 'short' })).status).toBe(422);
    const r = await a.post('/api/admin/break-glass', { reason: 'Fix invoice counter for outlet DEMO after a restore' });
    expect(r.status, r.text).toBe(200);
    expect(r.body.message).toContain('never the app password');
    const row = await getOwnerPool().query(`SELECT actor_email, summary FROM admin_audit_log WHERE action = 'database.break_glass' ORDER BY created_at DESC LIMIT 1`);
    expect(row.rows[0]).toEqual({ actor_email: 'admin@tableos.test', summary: 'Direct database access: Fix invoice counter for outlet DEMO after a restore' });
    const sup = await admin('support@tableos.test', 'demo-support-pass');
    expect((await sup.post('/api/admin/break-glass', { reason: 'I would like to look around please' })).status).toBe(403);
  });

  it('retention removes only rows past their age, in batches, and a dry run removes nothing', async () => {
    const db = await getOwnerPool().connect();
    const now = new Date();
    try {
      await db.query('BEGIN');
      const key = `ret-${rnd(8)}`;
      await db.query(`INSERT INTO idempotency_keys(id, created_at) VALUES ($1, now() - interval '2 days'), ($2, now())`, [`${key}-old`, `${key}-new`]);
      await db.query(
        `INSERT INTO email_outbox(to_email, subject, body, created_at, sent_at) VALUES
           ('a@example.test', 'old', 'x', now() - interval '100 days', now() - interval '100 days'),
           ('a@example.test', 'unsent', 'x', now() - interval '100 days', NULL),
           ('a@example.test', 'new', 'x', now(), now())`,
      );
      const dry = await applyRetention(db, now, { dryRun: true });
      expect(dry.counts.idempotency_keys).toBeGreaterThanOrEqual(1);
      expect(dry.counts.email_outbox).toBeGreaterThanOrEqual(1);
      expect((await db.query(`SELECT count(*)::int AS n FROM idempotency_keys WHERE id LIKE $1`, [`${key}%`])).rows[0].n).toBe(2);
      const out = await applyRetention(db, now, { batch: 1 });
      expect(out.skipped).toEqual({});
      expect((await db.query(`SELECT id FROM idempotency_keys WHERE id LIKE $1`, [`${key}%`])).rows).toEqual([{ id: `${key}-new` }]);
      const mail = (await db.query(`SELECT subject FROM email_outbox WHERE to_email = 'a@example.test' ORDER BY subject`)).rows.map((r) => r.subject);
      expect(mail).toEqual(['new', 'unsent']);
      // Bills and payments are never in the rules (kept 8 years by law).
      expect(RULES.map((r) => r.table)).not.toContain('bills');
      await db.query('ROLLBACK');
    } finally {
      db.release();
    }
  });
});
