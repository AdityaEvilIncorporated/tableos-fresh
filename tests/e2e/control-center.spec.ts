import { expect, test, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function adminSignIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill('admin@tableos.test');
  await page.getByLabel('Password').fill('demo-admin-pass');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}

const code = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

test('restaurants page needs an admin', async ({ page }) => {
  await page.goto('/restaurants');
  await page.waitForURL(/\/admin\/login/);
  await expect(page.getByRole('heading', { name: 'Admin sign in' })).toBeVisible();
});

test('admin adds a restaurant, sees errors by the fields, then follows its checklist and suspends it', async ({ page }) => {
  await adminSignIn(page);
  await expect(page.getByRole('row', { name: /Demo Dhaba/ })).toContainText('DEMO');
  await page.getByRole('button', { name: 'Add restaurant' }).click();
  const c = code();
  await page.getByLabel('Name').fill(`Spice ${c} Court`);
  await expect(page.getByLabel('Outlet code')).toHaveValue(`S${c[0]}C`);
  await page.getByLabel('Outlet code').fill('DEMO');
  await page.getByLabel('Address').fill('12 MG Road, Bengaluru 560001');
  await page.getByLabel('GSTIN').fill('29ABC');
  await page.getByLabel('FSSAI number').fill(String(Math.floor(Math.random() * 1e14)).padStart(14, '1'));
  await page.getByLabel('Owner email').fill(`owner-${c.toLowerCase()}@example.test`);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('GSTIN must be 15 characters, like 29ABCDE1234F1Z5.')).toBeVisible();
  await page.getByLabel('GSTIN').fill(`29${c}A1234F1Z5`);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Outlet code DEMO is already in use. Choose another.')).toBeVisible();
  await page.getByLabel('Outlet code').fill(c);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Restaurant created')).toBeVisible();
  await expect(page.getByLabel('Owner invite link (valid 7 days)')).toHaveValue(/\/invite\/[A-Za-z0-9_-]+$/);

  await page.getByRole('link', { name: `Spice ${c} Court` }).click();
  const checklist = page.getByRole('region', { name: 'Setup checklist' });
  await expect(checklist).toContainText('0 of 5 done');
  for (const row of ['Menu', 'Tables', 'Staff', 'Printer', 'First bill']) await expect(checklist).toContainText(row);

  await page.getByRole('button', { name: 'Suspend' }).click();
  await page.getByRole('button', { name: 'Yes, suspend' }).click();
  await expect(page.getByText(`Spice ${c} Court is suspended.`)).toBeVisible();
  await page.getByRole('button', { name: 'Reactivate' }).click();
  await expect(page.getByText(`Spice ${c} Court is active again.`)).toBeVisible();
});
