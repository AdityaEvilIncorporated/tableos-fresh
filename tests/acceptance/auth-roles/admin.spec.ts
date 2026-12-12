import { test, expect } from '@playwright/test';
import { newApi, totp, ADMIN_SECRET, uniq } from '../fixtures/api.ts';

test('password alone gives no session; a valid TOTP does', async () => {
  const api = await newApi();
  try {
    const r = await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' });
    expect(r.status).toBeLessThan(300);
    expect((await api.get('/api/me')).status).toBe(401);
    let v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
    if (v.status >= 300) v = await api.post('/api/auth/two-factor/verify-totp', { code: totp(ADMIN_SECRET) });
    expect(v.status, v.text).toBeLessThan(300);
    const me = await api.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body.role ?? me.body.user?.role).toBe('admin');
  } finally { await api.dispose(); }
});

test('wrong TOTP code and wrong password show the specified messages', async () => {
  const api = await newApi();
  try {
    await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'demo-admin-pass' });
    const bad = await api.post('/api/auth/two-factor/verify-totp', { code: '000000' === totp(ADMIN_SECRET) ? '111111' : '000000' });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.body.error.message).toBe('That code is not correct. Enter the current 6-digit code from your authenticator app.');
    const wrong = await api.post('/api/auth/sign-in/email', { email: 'admin@tableos.test', password: 'nope-nope-nope' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.message).toBe('Email or password is not correct.');
  } finally { await api.dispose(); }
});

test('public sign-up is refused and creates no account', async () => {
  const api = await newApi();
  try {
    const email = `${uniq('nobody')}@example.test`;
    const r = await api.post('/api/auth/sign-up/email', { email, password: 'long-enough-pass-1', name: 'Nobody' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const s = await api.post('/api/auth/sign-in/email', { email, password: 'long-enough-pass-1' });
    expect(s.status).toBe(401);
  } finally { await api.dispose(); }
});

test('unknown admin setup link shows the invalid-link message', async ({ page }) => {
  await page.goto('/admin/setup/not-a-real-token');
  await expect(page.getByText('This setup link is no longer valid. Ask for a new one.')).toBeVisible();
});
