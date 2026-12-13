import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalisePhone, parseRanges } from '../core/ranges.ts';
import { base32Decode, totp } from '../core/totp.ts';
import { getOwnerPool } from '../db/pg.ts';
import { ADMIN_TOTP_BASE32 } from '../db/seed-data.ts';
import { seed } from '../db/seed.ts';
import { planImport } from '../services/menu-import.ts';
import { BUILTIN_TEMPLATES } from '../services/templates-data.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';
import { resetAdminLimits } from './routes/admin.ts';
import { resetSignInLimits } from './routes/auth.ts';

const hasDb = Boolean(process.env.DATABASE_URL);
const rnd = (n: number, a = 'ABCDEFGHJKLMNPQRSTUVWXYZ') => Array.from({ length: n }, () => a[Math.floor(Math.random() * a.length)]).join('');
const tokenOf = (link: string) => link.split('/').pop()!;

describe('table ranges and phone numbers', () => {
  it('expands ranges and lists, and explains mistakes', () => {
    expect(parseRanges('T1-T3, f1, P1-P2')).toEqual({ ok: true, labels: ['T1', 'T2', 'T3', 'F1', 'P1', 'P2'] });
    expect(parseRanges('1-3')).toEqual({ ok: true, labels: ['1', '2', '3'] });
    expect(parseRanges('T5-T1')).toMatchObject({ ok: false, error: 'T5-T1: the second number must be bigger, like T1-T20.' });
    expect(parseRanges('T1-P3')).toMatchObject({ ok: false });
    expect(parseRanges('T1, T1')).toMatchObject({ ok: false, error: 'T1 is listed twice.' });
    expect(parseRanges('T1-T500')).toMatchObject({ ok: false, error: 'Add at most 200 tables at once.' });
    expect(parseRanges('')).toMatchObject({ ok: false });
  });
  it('normalises Indian mobile numbers', () => {
    expect(normalisePhone('98765 43210')).toBe('+919876543210');
    expect(normalisePhone('+91-98765-43210')).toBe('+919876543210');
    expect(normalisePhone('09876543210')).toBe('+919876543210');
    expect(normalisePhone('12345 67890')).toBeNull();
    expect(normalisePhone('98765')).toBeNull();
  });
  it('every built-in template menu passes the import checks', () => {
    expect(BUILTIN_TEMPLATES.map((t) => t.key)).toEqual(['cafe', 'dhaba', 'fine_dining', 'qsr', 'bar']);
    for (const t of BUILTIN_TEMPLATES) {
      const plan = planImport(t.data.menuCsv);
      expect(plan.ok, `${t.key}: ${JSON.stringify(plan)}`).toBe(true);
      expect(parseRanges(t.data.tables).ok).toBe(true);
    }
    const counts = BUILTIN_TEMPLATES.map((t) => { const p = planImport(t.data.menuCsv); return p.ok ? p.items.length : 0; });
    expect(counts[0]).toBeGreaterThanOrEqual(20); // cafe ~25
    expect(counts[2]).toBeGreaterThanOrEqual(40); // fine dining ~50
  });
});

describe.skipIf(!hasDb)('fast onboarding: one-click create, drafts, invites, templates', () => {
  let s: TestServer;
  beforeAll(async () => {
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  async function signIn(email: string, password: string): Promise<TestClient> {
    resetSignInLimits();
    resetAdminLimits();
    const api = createClient(s.url);
    const r = await api.post('/api/auth/sign-in/email', { email, password });
    expect(r.status, r.text).toBe(200);
    const v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) });
    expect(v.status, v.text).toBe(200);
    return api;
  }
  const superAdmin = () => signIn('admin@tableos.test', 'demo-admin-pass');
  const agent = () => signIn('agent@tableos.test', 'demo-agent-pass');
  const support = () => signIn('support@tableos.test', 'demo-support-pass');
  const quick = (extra: Record<string, unknown> = {}) => {
    const c = rnd(4);
    return { name: `Quick ${c} Cafe`, ownerName: 'Meera Shah', ownerPhone: `98${rnd(8, '0123456789')}`, ownerEmail: `quick-${c.toLowerCase()}@example.test`, city: 'Pune', outletName: 'Koregaon Park', planId: 'starter', templateKey: 'cafe', ...extra };
  };

  it('creates restaurant, outlet, plan, template menu and tables, and an invite with QR and WhatsApp link', async () => {
    const a = await agent();
    const p = quick();
    const r = await a.post('/api/admin/restaurants', p);
    expect(r.status, r.text).toBe(201);
    expect(r.body.message).toBe('Restaurant created');
    expect(r.body.restaurant).toMatchObject({ status: 'active', city: 'Pune', ownerName: 'Meera Shah', gstin: null, ownerPhone: expect.stringMatching(/^\+9198\d{8}$/) });
    expect(r.body.restaurant.outletCode).toMatch(/^[A-Z0-9]{1,4}$/);
    expect(r.body.applied).toEqual({ items: 23, tables: 10 });
    expect(r.body.invite.qrSvg).toContain('<svg');
    expect(r.body.invite.whatsappLink).toMatch(/^https:\/\/wa\.me\/9198\d{8}\?text=/);
    expect(decodeURIComponent(r.body.invite.whatsappLink)).toContain(r.body.inviteLink);
    expect(r.body.onboarding).toMatchObject({ stage: 'created', templateKey: 'cafe', templateVersion: 1, planId: 'starter' });
    const id = r.body.restaurant.id;
    const db = getOwnerPool();
    expect((await db.query(`SELECT status, plan_id, trial_ends_at FROM subscriptions WHERE restaurant_id = $1`, [id])).rows[0]).toEqual({ status: 'trial', plan_id: 'starter', trial_ends_at: null });
    expect((await db.query(`SELECT assigned_agent_id IS NOT NULL AS assigned FROM onboarding WHERE restaurant_id = $1`, [id])).rows[0].assigned).toBe(true);
    const detail = await a.get(`/api/admin/restaurants/${id}`);
    expect(detail.body.checklist.find((c: { key: string }) => c.key === 'menu').done).toBe(true);
    expect(detail.body.checklist.find((c: { key: string }) => c.key === 'tables').done).toBe(true);
    const sa = await superAdmin();
    const log = await sa.get(`/api/admin/audit?action=restaurant.created&restaurant=${id}`);
    expect(log.body.entries[0]).toMatchObject({ adminEmail: 'agent@tableos.test' });
  });

  it('phone-only owner types an email on the invite page and joins; stage moves to owner joined', async () => {
    const a = await superAdmin();
    const r = await a.post('/api/admin/restaurants', quick({ ownerEmail: '', templateKey: '' }));
    expect(r.status, r.text).toBe(201);
    expect(r.body.emailNote).toBe('Email is not set up. Copy the invite link and send it to the owner.');
    const token = tokenOf(r.body.inviteLink);
    const owner = createClient(s.url);
    expect((await owner.get(`/api/invites/${token}`)).body).toMatchObject({ email: null, needsEmail: true });
    const pw = 'phone-owner-pass-1';
    const bad = await owner.post(`/api/invites/${token}/accept`, { password: pw, confirmPassword: pw, pin: '4826' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields.email).toBe('Enter a valid email address. You will sign in with it.');
    const email = `phone-${rnd(5).toLowerCase()}@example.test`;
    const ok = await owner.post(`/api/invites/${token}/accept`, { password: pw, confirmPassword: pw, pin: '4826', email });
    expect(ok.status, ok.text).toBe(201);
    expect((await owner.post('/api/auth/sign-in/email', { email, password: pw })).status).toBe(200);
    const ob = await a.get(`/api/admin/restaurants/${r.body.restaurant.id}/onboarding`);
    expect(ob.body.onboarding.stage).toBe('owner_joined');
    expect(ob.body.restaurant.ownerEmail).toBe(email);
  });

  it('validates the quick form with plain messages', async () => {
    const a = await superAdmin();
    const r = await a.post('/api/admin/restaurants', { name: '', ownerPhone: '12345', planId: 'nope', templateKey: 'cafe' });
    expect(r.status).toBe(422);
    expect(r.body.error.fields).toMatchObject({
      name: 'Enter the restaurant name (up to 80 characters).',
      address: 'Enter the address or at least the city.',
      ownerPhone: 'Enter a 10-digit Indian mobile number, like 98765 43210.',
    });
    const plan = await a.post('/api/admin/restaurants', quick({ planId: 'platinum' }));
    expect(plan.status).toBe(422);
    expect(plan.body.error.fields.planId).toBe('Choose a plan from the list.');
    const tpl = await a.post('/api/admin/restaurants', quick({ templateKey: 'space_station' }));
    expect(tpl.status).toBe(404);
  });

  it('drafts send nothing; Create restaurant invites the owner; agents see only their own drafts', async () => {
    const a = await agent();
    const p = quick({ draft: true, templateKey: 'dhaba' });
    const d = await a.post('/api/admin/restaurants', p);
    expect(d.status, d.text).toBe(201);
    expect(d.body.message).toBe('Draft saved. Nothing was sent to the owner.');
    expect(d.body.inviteLink).toBeUndefined();
    expect(d.body.restaurant.status).toBe('draft');
    expect(d.body.onboarding.stage).toBe('draft');
    expect(d.body.applied.tables).toBe(20);
    const id = d.body.restaurant.id;
    expect((await getOwnerPool().query(`SELECT count(*)::int AS n FROM invitations WHERE restaurant_id = $1`, [id])).rows[0].n).toBe(0);

    const sa = await superAdmin();
    expect((await sa.post(`/api/admin/restaurants/${id}/invites`)).status).toBe(409);
    expect((await sa.post(`/api/admin/restaurants/${id}/suspend`)).status).toBe(409);

    const edit = await a.patch(`/api/admin/restaurants/${id}/draft`, { ...p, name: `${p.name} Two`, gstin: '27ABCDE1234F1Z5x'.slice(0, 15) });
    expect(edit.status, edit.text).toBe(200);
    expect(edit.body.restaurant.name).toBe(`${p.name} Two`);

    const sup = await support();
    const refused = await sup.post(`/api/admin/restaurants/${id}/create`);
    expect(refused.status).toBe(403);

    const made = await a.post(`/api/admin/restaurants/${id}/create`);
    expect(made.status, made.text).toBe(201);
    expect(made.body.restaurant.status).toBe('active');
    expect(made.body.inviteLink).toMatch(/\/invite\//);
    expect((await a.get(`/api/admin/restaurants/${id}/onboarding`)).body.onboarding.stageTimes).toHaveProperty('created');
    expect((await a.post(`/api/admin/restaurants/${id}/create`)).status).toBe(409);

    // Another agent's restaurant: an agent cannot view it as owner.
    const other = await sa.post('/api/admin/restaurants', quick({ templateKey: '' }));
    const v = await a.post(`/api/admin/restaurants/${other.body.restaurant.id}/view-as`, { reason: 'Checking the menu' });
    expect(v.status).toBe(403);
    expect(v.body.error.message).toBe('This restaurant is assigned to another onboarding agent. Ask a super admin.');
  });

  it('resend keeps the link; a new link stops the old one', async () => {
    const a = await superAdmin();
    const r = await a.post('/api/admin/restaurants', quick({ templateKey: '' }));
    const id = r.body.restaurant.id;
    const again = await a.post(`/api/admin/restaurants/${id}/invites/resend`);
    expect(again.status, again.text).toBe(200);
    expect(again.body.inviteLink).toBe(r.body.inviteLink);
    const fresh = await a.post(`/api/admin/restaurants/${id}/invites`);
    expect(fresh.status).toBe(201);
    expect(fresh.body.inviteLink).not.toBe(r.body.inviteLink);
    const anon = createClient(s.url);
    expect((await anon.get(`/api/invites/${tokenOf(r.body.inviteLink)}`)).status).toBe(409);
    expect((await anon.get(`/api/invites/${tokenOf(fresh.body.inviteLink)}`)).status).toBe(200);
    expect((await a.post(`/api/admin/restaurants/${id}/invites/resend`)).body.inviteLink).toBe(fresh.body.inviteLink);
    const log = await a.get(`/api/admin/audit?action=restaurant.invite_resent&restaurant=${id}`);
    expect(log.body.entries.length).toBe(2);
  });

  it('templates: five built in; super admins edit (new version) and add; others read only', async () => {
    const a = await superAdmin();
    const list = await a.get('/api/admin/templates');
    expect(list.body.templates.map((t: { key: string }) => t.key)).toEqual(expect.arrayContaining(['cafe', 'dhaba', 'fine_dining', 'qsr', 'bar']));
    const bar = list.body.templates.find((t: { key: string }) => t.key === 'bar');
    expect(bar.data.outsideGst.length).toBeGreaterThan(5);
    expect(list.body.templates.find((t: { key: string }) => t.key === 'qsr').summary.printerWidth).toBe(58);

    const key = `t_${rnd(6).toLowerCase()}`;
    const qsr = list.body.templates.find((t: { key: string }) => t.key === 'qsr');
    const add = await a.post('/api/admin/templates', { key, name: 'Cloud kitchen', description: 'Delivery only', data: { ...qsr.data, tables: 'D1-D2' } });
    expect(add.status, add.text).toBe(201);
    expect(add.body.template).toMatchObject({ key, version: 1, builtin: false });
    const bad = await a.patch(`/api/admin/templates/${key}`, { name: 'Cloud kitchen', data: { ...qsr.data, menuCsv: 'category,item\nx,y', tables: 'Z9-Z1' } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.fields.menuCsv).toContain('The sample menu has problems');
    expect(bad.body.error.fields.tables).toBe('Z9-Z1: the second number must be bigger, like T1-T20.');
    const edit = await a.patch(`/api/admin/templates/${key}`, { name: 'Cloud kitchen', data: { ...qsr.data, tables: 'D1-D3' } });
    expect(edit.status, edit.text).toBe(200);
    expect(edit.body.template.version).toBe(2);
    const made = await a.post('/api/admin/restaurants', quick({ templateKey: key }));
    expect(made.body.onboarding).toMatchObject({ templateKey: key, templateVersion: 2 });
    expect(made.body.applied.tables).toBe(3);

    const ag = await agent();
    expect((await ag.get('/api/admin/templates')).status).toBe(200);
    const no = await ag.patch(`/api/admin/templates/${key}`, { name: 'x', data: qsr.data });
    expect(no.status).toBe(403);
    const plans = await ag.get('/api/admin/plans');
    expect(plans.body.plans.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(['starter', 'growth', 'chain']));
  });
});
