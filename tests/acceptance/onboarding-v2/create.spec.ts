import { test, expect } from '@playwright/test';
import { adminApi, newApi } from '../fixtures/api.ts';
import { agentApi, joinAsOwner, quickPayload, supportAdminApi } from '../fixtures/onboarding.ts';

test('one-click create: restaurant, outlet, template menu and tables, plan, invite with QR and WhatsApp link', async () => {
  const agent = await agentApi();
  try {
    const p = quickPayload();
    const r = await agent.post('/api/admin/restaurants', p);
    expect(r.status, r.text).toBe(201);
    expect(r.body.message).toBe('Restaurant created');
    expect(r.body.inviteLink).toMatch(/\/invite\/[A-Za-z0-9_-]+$/);
    expect(r.body.invite.qrSvg).toContain('<svg');
    expect(r.body.invite.whatsappLink).toMatch(/^https:\/\/wa\.me\/91\d{10}\?text=/);
    expect(r.body.onboarding).toMatchObject({ stage: 'created', templateKey: 'dhaba', planId: 'starter' });
    expect(r.body.applied.tables).toBe(20);

    const owner = await joinAsOwner(r.body.inviteLink, p.ownerEmail);
    try {
      const tables = await owner.get('/api/tables');
      expect(tables.body.tables).toHaveLength(20);
      const menu = await owner.get('/api/menu');
      expect(JSON.stringify(menu.body)).toContain('Dal Makhani');
    } finally { await owner.dispose(); }
    const ob = await agent.get(`/api/admin/restaurants/${r.body.restaurant.id}/onboarding`);
    expect(ob.body.onboarding.stage).toBe('owner_joined');
  } finally { await agent.dispose(); }
});

test('drafts are prepared before the visit and invite nobody until Create', async () => {
  const agent = await agentApi();
  const support = await supportAdminApi();
  try {
    const d = await agent.post('/api/admin/restaurants', quickPayload({ draft: true, templateKey: 'cafe' }));
    expect(d.status, d.text).toBe(201);
    expect(d.body.restaurant.status).toBe('draft');
    expect(d.body.inviteLink).toBeUndefined();
    const id = d.body.restaurant.id;
    const refused = await support.post(`/api/admin/restaurants/${id}/create`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('Only super admins can do this. Ask a super admin.');
    const made = await agent.post(`/api/admin/restaurants/${id}/create`);
    expect(made.status, made.text).toBe(201);
    expect(made.body.restaurant.status).toBe('active');
    expect(made.body.emailNote).toBe('Email is not set up. Copy the invite link and send it to the owner.');
  } finally { await agent.dispose(); await support.dispose(); }
});

test('resend keeps the link; regenerate stops the old one; both are in the admin audit log', async () => {
  const admin = await adminApi();
  const anon = await newApi();
  try {
    const r = await admin.post('/api/admin/restaurants', quickPayload({ templateKey: '' }));
    const id = r.body.restaurant.id;
    const again = await admin.post(`/api/admin/restaurants/${id}/invites/resend`);
    expect(again.body.inviteLink).toBe(r.body.inviteLink);
    const fresh = await admin.post(`/api/admin/restaurants/${id}/invites`);
    expect(fresh.body.inviteLink).not.toBe(r.body.inviteLink);
    expect((await anon.get(`/api/invites/${r.body.inviteLink.split('/invite/')[1]}`)).status).toBe(409);
    const log = await admin.get(`/api/admin/audit?restaurant=${id}`);
    const actions = log.body.entries.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['restaurant.created', 'restaurant.invite_resent', 'restaurant.invite_created']));
  } finally { await admin.dispose(); await anon.dispose(); }
});

test('templates: five built in with sample menus; only super admins change them', async () => {
  const agent = await agentApi();
  try {
    const list = await agent.get('/api/admin/templates');
    const keys = list.body.templates.map((t: { key: string }) => t.key);
    expect(keys).toEqual(expect.arrayContaining(['cafe', 'dhaba', 'fine_dining', 'qsr', 'bar']));
    for (const t of list.body.templates.filter((x: { builtin: boolean }) => x.builtin)) {
      expect(t.summary.items, t.key).toBeGreaterThan(15);
      expect(t.summary.tables, t.key).toBeGreaterThan(0);
    }
    const cafe = list.body.templates.find((t: { key: string }) => t.key === 'cafe');
    const r = await agent.patch('/api/admin/templates/cafe', { name: 'Cafe', data: cafe.data });
    expect(r.status).toBe(403);
  } finally { await agent.dispose(); }
});
