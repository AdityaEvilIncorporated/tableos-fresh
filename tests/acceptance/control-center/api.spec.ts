import { test, expect } from '@playwright/test';
import { adminApi, newApi, owner, OWNERS, uniq } from '../fixtures/api.ts';
import { createRestaurant, restaurantPayload, checklist, findRestaurant, tokenOf } from '../fixtures/restaurant.ts';

test('create restaurant returns an invite link and the email note', async () => {
  const admin = await adminApi();
  try {
    const p = restaurantPayload();
    const r = await admin.post('/api/admin/restaurants', p);
    expect(r.status, r.text).toBeLessThan(300);
    expect(r.text).toContain('Restaurant created');
    expect(r.text).toMatch(/\/invite\/[A-Za-z0-9_-]+/);
    expect(r.text).toContain('Email is not set up. Copy the invite link and send it to the owner.');
    const row = await findRestaurant(admin, p.outletCode);
    expect(row).toBeTruthy();
  } finally { await admin.dispose(); }
});

test('validation and conflicts', async () => {
  const admin = await adminApi();
  try {
    const bad = await admin.post('/api/admin/restaurants', restaurantPayload({ gstin: '29ABC' }));
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('GSTIN must be 15 characters, like 29ABCDE1234F1Z5.');
    const fssai = await admin.post('/api/admin/restaurants', restaurantPayload({ fssai: '123' }));
    expect(fssai.status).toBe(422);
    expect(fssai.text).toContain('FSSAI number must be 14 digits.');
    const email = await admin.post('/api/admin/restaurants', restaurantPayload({ ownerEmail: 'nope' }));
    expect(email.status).toBe(422);
    expect(email.text).toContain('Enter a valid email address.');
    const code = await admin.post('/api/admin/restaurants', restaurantPayload({ outletCode: 'DEMO' }));
    expect(code.status).toBe(409);
    expect(code.body.error.message).toBe('Outlet code DEMO is already in use. Choose another.');
    const gst = await admin.post('/api/admin/restaurants', restaurantPayload({ gstin: '29ABCDE1234F1Z5' }));
    expect(gst.status).toBe(409);
    expect(gst.body.error.message).toBe('A restaurant with this GSTIN already exists.');
  } finally { await admin.dispose(); }
});

test('checklist is live: a new restaurant starts at 0 of 5 and Tables turns Done by itself', async () => {
  const admin = await adminApi();
  const owner = await newApi();
  try {
    const r = await createRestaurant(admin);
    const start = await checklist(admin, r.id);
    expect(Object.keys(start)).toEqual(expect.arrayContaining(['Menu', 'Tables', 'Staff', 'Printer', 'First bill']));
    expect(Object.values(start).every((v) => v === 'Pending')).toBe(true);
    const detail = await admin.get(`/api/admin/restaurants/${r.id}`);
    expect(detail.text).toContain('0 of 5 done');

    const pw = 'fresh-owner-pass-1';
    const acc = await owner.post(`/api/invites/${tokenOf(r.inviteLink)}/accept`, { password: pw, confirmPassword: pw, pin: '6161' });
    expect(acc.status, acc.text).toBeLessThan(300);
    expect((await owner.post('/api/auth/sign-in/email', { email: r.payload.ownerEmail, password: pw })).status).toBeLessThan(300);
    expect((await owner.post('/api/pos/terminals', { name: 't' })).status).toBeLessThan(300);
    expect((await owner.post('/api/pos/switch-user', { pin: '6161' })).status).toBeLessThan(300);
    expect((await owner.post('/api/tables', { label: 'F1', seats: 2 })).status).toBeLessThan(300);
    const after = await checklist(admin, r.id);
    expect(after['Tables']).toBe('Done');
    expect(after['Menu']).toBe('Pending');
  } finally { await admin.dispose(); await owner.dispose(); }
});

test('Demo Dhaba checklist shows Menu, Tables and Staff Done', async () => {
  const admin = await adminApi();
  try {
    const row = await findRestaurant(admin, 'DEMO');
    const c = await checklist(admin, row.id);
    expect([c['Menu'], c['Tables'], c['Staff']]).toEqual(['Done', 'Done', 'Done']);
  } finally { await admin.dispose(); }
});

test('suspend blocks owner sign-in, reactivate restores it; owners cannot use admin routes', async () => {
  const admin = await adminApi();
  const api = await newApi();
  try {
    const row = await findRestaurant(admin, 'CAFE');
    expect((await admin.post(`/api/admin/restaurants/${row.id}/suspend`)).status).toBeLessThan(300);
    try {
      const s = await api.post('/api/auth/sign-in/email', OWNERS.CAFE);
      expect(s.status).toBe(409);
      expect(s.body.error.message).toBe('This restaurant is suspended. Contact TableOS support to reactivate it.');
    } finally {
      expect((await admin.post(`/api/admin/restaurants/${row.id}/reactivate`)).status).toBeLessThan(300);
    }
    expect((await api.post('/api/auth/sign-in/email', OWNERS.CAFE)).status).toBeLessThan(300);
    const o = await owner();
    try {
      const r = await o.get('/api/admin/restaurants');
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Only TableOS admins can do this.');
    } finally { await o.dispose(); }
  } finally { await admin.dispose(); await api.dispose(); }
  void uniq;
});
