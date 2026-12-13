import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { CARE_CHECKS, alertStuck } from '../services/onboarding-board.ts';
import { welcomeEmail, welcomeKit, wrapText } from '../services/welcome-kit.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');

describe('welcome kit', () => {
  const kit = {
    restaurant: 'Café Sunrise', outletCode: 'SUN', ownerEmail: 'owner@example.test', baseUrl: 'https://pos.example.in',
    supportPhone: '+91 98765 43210', supportEmail: null, tables: [{ label: 'T1', code: 'SUN-T1' }],
  };
  it('wraps text to the page width', () => {
    expect(wrapText('one two three four five six seven', 11, 60).length).toBeGreaterThan(1);
    expect(wrapText('short', 11, 400)).toEqual(['short']);
  });
  it('makes a PDF with sign-in steps, the staff guide and the QR cards, and never a password', () => {
    const pdf = welcomeKit(kit).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/Count 3');
    expect(pdf).toContain('(Welcome to TableOS) Tj');
    expect(pdf).toContain('(Staff quick guide) Tj');
    expect(pdf).toContain('(Table T1) Tj');
    expect(pdf).toContain('Phone +91 98765 43210');
    const mail = welcomeEmail(kit);
    expect(mail.body).toContain('https://pos.example.in/login');
    expect(mail.body).toContain('TableOS never sends or asks for your password.');
  });
});

describe.skipIf(!hasDb)('onboarding board', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function adminAs(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    expect((await api.post('/api/auth/sign-in/email', { email, password })).status).toBe(200);
    expect((await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) })).status).toBe(200);
    return api;
  }

  async function created() {
    const a = await adminAs('admin@tableos.test', 'demo-admin-pass');
    const c = rnd(4);
    const r = await a.post('/api/admin/restaurants', { name: `Board ${c} Cafe`, ownerEmail: `board-${c.toLowerCase()}@example.test`, city: 'Pune', planId: 'growth', outletCode: c });
    expect(r.status, r.text).toBe(201);
    return { a, id: r.body.restaurant.id as string, code: c };
  }

  it('lists onboarding restaurants with time in stage, blocks and unblocks with audit, and gives the welcome kit', async () => {
    const { a, id, code } = await created();
    let board = (await a.get('/api/admin/onboarding/board')).body;
    let row = board.rows.find((r: { id: string }) => r.id === id);
    expect(row).toMatchObject({ outletCode: code, stage: 'created', stageName: expect.any(String), stuck: false, care: null });
    expect(board.tiles.inOnboarding).toBeGreaterThan(0);

    expect((await a.post(`/api/admin/restaurants/${id}/onboarding/block`, { reason: '' })).status).toBe(422);
    const b = await a.post(`/api/admin/restaurants/${id}/onboarding/block`, { reason: 'Owner travelling till Monday' });
    expect(b.status, b.text).toBe(200);
    board = (await a.get('/api/admin/onboarding/board')).body;
    row = board.rows.find((r: { id: string }) => r.id === id);
    expect(row.blockedReason).toBe('Owner travelling till Monday');
    expect(board.tiles.topBlockedStep).toMatch(/\(\d+\)$/);
    expect((await a.post(`/api/admin/restaurants/${id}/onboarding/unblock`)).status).toBe(200);
    const audit = (await getOwnerPool().query(`SELECT action FROM admin_audit_log WHERE target_restaurant_id = $1 AND action LIKE 'restaurant.onboarding_%' ORDER BY created_at`, [id])).rows;
    expect(audit.map((x) => x.action)).toEqual(['restaurant.onboarding_blocked', 'restaurant.onboarding_unblocked']);

    const pdf = await a.get(`/api/admin/restaurants/${id}/welcome-kit.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.text.startsWith('%PDF-1.4')).toBe(true);
  });

  it('alerts once per stage when a restaurant has had no stage change for 24 hours', async () => {
    const { a, id } = await created();
    const pool = getOwnerPool();
    const later = new Date(Date.now() + 25 * 3600_000);
    const first = await alertStuck(pool, later, true);
    expect(first.stuck).toBeGreaterThan(0);
    expect((await pool.query(`SELECT stuck_alerted_at FROM onboarding WHERE restaurant_id = $1`, [id])).rows[0].stuck_alerted_at).not.toBeNull();
    const again = await alertStuck(pool, later, true);
    expect(again.stuck).toBe(0);
    const row = (await a.get('/api/admin/onboarding/board', { 'x-tableos-now': later.toISOString() })).body.rows.find((r: { id: string }) => r.id === id);
    expect(row.stuck).toBe(true);
  });

  it('first-week care: data checks, agent ticks, then Go-live confirmed', async () => {
    const { a, id } = await created();
    const pool = getOwnerPool();
    expect((await a.post(`/api/admin/restaurants/${id}/care/d7_reports`, { done: true })).status).toBe(409);
    await pool.query(
      `UPDATE onboarding SET stage = 'live', stage_started_at = now(), stage_times = stage_times || jsonb_build_object('live', now()::text) WHERE restaurant_id = $1`,
      [id],
    );
    let row = (await a.get('/api/admin/onboarding/board')).body.rows.find((r: { id: string }) => r.id === id);
    expect(row.care.map((c: { key: string }) => c.key)).toEqual(CARE_CHECKS.map((c) => c.key));
    expect(row.care.find((c: { key: string }) => c.key === 'd1_first_bill').ok).toBe(false);
    const early = await a.post(`/api/admin/restaurants/${id}/confirm`);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('care_open');
    expect((await a.post(`/api/admin/restaurants/${id}/care/nope`, { done: true })).status).toBe(422);
    for (const c of CARE_CHECKS) expect((await a.post(`/api/admin/restaurants/${id}/care/${c.key}`, { done: true })).status).toBe(200);
    row = (await a.get('/api/admin/onboarding/board')).body.rows.find((r: { id: string }) => r.id === id);
    expect(row.care.every((c: { ok: boolean; source: string }) => c.ok && c.source === 'agent')).toBe(true);
    expect((await a.post(`/api/admin/restaurants/${id}/care/d7_tickets`, { done: false })).status).toBe(200);
    expect((await a.post(`/api/admin/restaurants/${id}/confirm`)).status).toBe(409);
    expect((await a.post(`/api/admin/restaurants/${id}/care/d7_tickets`, { done: true })).status).toBe(200);
    const ok = await a.post(`/api/admin/restaurants/${id}/confirm`);
    expect(ok.status, ok.text).toBe(200);
    expect((await pool.query(`SELECT stage FROM onboarding WHERE restaurant_id = $1`, [id])).rows[0].stage).toBe('confirmed');
    row = (await a.get('/api/admin/onboarding/board')).body.rows.find((r: { id: string }) => r.id === id);
    expect(row.stage).toBe('confirmed');
  });

  it('agents act only on restaurants assigned to them', async () => {
    const { id } = await created();
    const agent = await adminAs('agent@tableos.test', 'demo-agent-pass');
    expect((await agent.get('/api/admin/onboarding/board')).status).toBe(200);
    const r = await agent.post(`/api/admin/restaurants/${id}/onboarding/block`, { reason: 'x' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('not_assigned');
  });
});
