import { test, expect } from '@playwright/test';
import { newApi } from '../fixtures/api.ts';

const accept = (api: any, token: string, password: string, pin: string) =>
  api.post(`/api/invites/${token}/accept`, { password, confirmPassword: password, pin });

test('invite validation errors', async ({ page }) => {
  await page.goto('/invite/seed-invite-token-0001');
  await expect(page.getByRole('heading', { name: 'Set your password' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill('short');
  await page.getByLabel('Confirm password').fill('short');
  await page.getByLabel('PIN (4 digits)').fill('12');
  await page.getByRole('button', { name: /create|continue|save|set/i }).click();
  await expect(page.getByText('Use at least 10 characters.')).toBeVisible();
  await expect(page.getByText('PIN must be 4 digits.')).toBeVisible();
});

test('expired invite shows the expiry message', async () => {
  const api = await newApi();
  try {
    const r = await accept(api, 'seed-invite-token-expired', 'new-owner-pass-1', '5555');
    expect(r.status).toBe(409);
    expect(r.body.error.message).toBe('This invite link has expired. Ask TableOS support for a new one.');
  } finally { await api.dispose(); }
});

test('accepting the Fresh Bowl invite creates the owner; reuse is refused', async () => {
  const api = await newApi();
  try {
    const r = await accept(api, 'seed-invite-token-0001', 'new-owner-pass-1', '5555');
    expect(r.status, r.text).toBeLessThan(300);
    const again = await accept(api, 'seed-invite-token-0001', 'new-owner-pass-1', '5555');
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This invite link has already been used. Sign in instead.');

    const s = await api.post('/api/auth/sign-in/email', { email: 'new-owner@fresh.test', password: 'new-owner-pass-1' });
    expect(s.status).toBeLessThan(300);
    expect((await api.post('/api/pos/terminals', { name: 'fresh-term' })).status).toBeLessThan(300);
    expect((await api.post('/api/pos/switch-user', { pin: '5555' })).status).toBeLessThan(300);
    const me = JSON.stringify((await api.get('/api/me')).body);
    expect(me).toContain('owner');
    expect(me).toContain('FRSH');
  } finally { await api.dispose(); }
});
