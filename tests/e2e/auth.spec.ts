import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

test('owner signs in, switches to a waiter with Ctrl+K, and the waiter sees no staff screen', async ({ page }) => {
  await ownerSignIn(page);
  await page.getByRole('link', { name: 'Staff' }).click();
  await expect(page.getByRole('heading', { name: 'Staff', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Priya', exact: true })).toBeVisible();

  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Switch user' });
  await dialog.getByLabel('Enter your 4-digit PIN').fill('0000');
  await expect(dialog.getByRole('alert')).toHaveText(/Wrong PIN\. 4 attempts left\./);
  await dialog.getByLabel('Enter your 4-digit PIN').fill('3333');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status')).toContainText('Ravi (Waiter)');
  await expect(page.getByRole('link', { name: 'Staff' })).toHaveCount(0);
});

test('owner adds a staff member and sees PIN errors next to the field', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/staff');
  await page.getByLabel('Name').fill('Kiran');
  await page.getByLabel('PIN (4 digits)').fill('1111');
  await page.getByRole('button', { name: 'Add staff' }).click();
  await expect(page.getByText('This PIN is already used by another staff member. Choose a different PIN.')).toBeVisible();
  await page.getByLabel('PIN (4 digits)').fill(String(7000 + Math.floor(Math.random() * 999)));
  await page.getByRole('button', { name: 'Add staff' }).click();
  await expect(page.getByText('Kiran added.')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Kiran', exact: true }).first()).toBeVisible();
});

test('wrong owner password shows the message', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill('owner@demo.test');
  await page.getByLabel('Password').fill('wrong-password-1');
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page.getByRole('alert')).toHaveText(/Email or password is not correct\./);
});

test('admin signs in with password and code; the setup page refuses a bad link', async ({ page }) => {
  const { totp, base32Decode } = await import('../../src/core/totp.ts');
  const { ADMIN_TOTP_BASE32 } = await import('../../src/db/seed-data.ts');
  await page.goto('/admin/login');
  await expect(page.getByRole('heading', { name: 'Admin sign in' })).toBeVisible();
  await page.getByLabel('Email').fill('admin@tableos.test');
  await page.getByLabel('Password').fill('demo-admin-pass');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill('000000' === totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) ? '111111' : '000000');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('alert')).toHaveText(/That code is not correct\./);
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants/);
  await page.goto('/admin/setup/not-a-real-token');
  await expect(page.getByText('This setup link is no longer valid. Ask for a new one.')).toBeVisible();
});
