import { test, expect } from '@playwright/test';
import { adminApi } from '../fixtures/api.ts';
import { restaurantPayload } from '../fixtures/restaurant.ts';

test('admin adds a restaurant through the web app', async ({ page }) => {
  const admin = await adminApi();
  try {
    await page.context().addCookies((await admin.ctx.storageState()).cookies);
  } finally { await admin.dispose(); }
  await page.goto('/restaurants');
  await expect(page.getByText('Demo Dhaba')).toBeVisible();
  await expect(page.getByText(/\d of 5 done/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Add restaurant' }).click();
  const p = restaurantPayload();
  await page.getByLabel('Name').fill(p.name);
  await page.getByLabel('Address').fill(p.address);
  await page.getByLabel('GSTIN').fill(p.gstin);
  await page.getByLabel('FSSAI number').fill(p.fssai);
  await page.getByLabel('Owner email').fill(p.ownerEmail);
  await page.getByLabel('Outlet code').fill(p.outletCode);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Restaurant created')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy invite link' })).toBeVisible();
  await expect(page.getByText('Email is not set up. Copy the invite link and send it to the owner.')).toBeVisible();
});
