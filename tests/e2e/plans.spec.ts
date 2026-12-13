import { expect, test, type Page } from '@playwright/test';
import { adminSignIn, axeViolations as axe, sidewaysScroll as sideways } from './helpers.ts';
import pg from 'pg';

const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[^A-Z]/g, 'Q');

async function quick(page: Page) {
  const c = tag();
  const email = `plans-${c.toLowerCase()}@example.test`;
  const r = await page.request.post('/api/admin/restaurants', { data: { name: `Plans ${c} Cafe`, ownerEmail: email, city: 'Surat', planId: 'starter', templateKey: 'cafe' } });
  expect(r.status(), await r.text()).toBe(201);
  const b = await r.json();
  return { id: b.restaurant.id as string, name: `Plans ${c} Cafe`, email, link: b.inviteLink as string };
}

test('plans screen and the plan card: invoice and Mark paid (360 px and desktop)', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  for (const width of [360, 1366]) {
    await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
    await page.goto('/admin/plans');
    await expect(page.getByRole('table')).toContainText('Starter');
    await expect(page.getByRole('table')).toContainText('Growth');
    expect(await sideways(page), `plans at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `plans at ${width}`).toEqual([]);
  }
  const r = await quick(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/restaurants/${r.id}`);
  const card = page.getByRole('region', { name: 'Plan' });
  await expect(card).toContainText('Starts when the restaurant goes live');
  await expect(card).toContainText('Tills');
  await card.getByRole('button', { name: 'New invoice for 1 month' }).click();
  await expect(card).toContainText('₹999.00');
  await card.getByRole('button', { name: 'Mark paid' }).click();
  await card.getByLabel('Reference').fill('UTR998877');
  expect(await axe(page), 'plan card at 360 px').toEqual([]);
  await card.getByRole('button', { name: 'Record payment' }).click();
  await expect(card).toContainText('Paid by upi (UTR998877)');
  await expect(card.getByText('Active', { exact: true })).toBeVisible();
  expect(await sideways(page), 'restaurant page at 360').toBeLessThanOrEqual(0);
});

test('owner sees the read-only banner at 360 px when the plan has run out', async ({ page, browser }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const r = await quick(page);
  const token = r.link.split('/invite/')[1];
  const pw = 'plans-owner-pass-1';
  expect((await page.request.post(`/api/invites/${token}/accept`, { data: { password: pw, confirmPassword: pw, pin: '5317' } })).status()).toBe(201);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query(`UPDATE subscriptions SET trial_ends_at = now() - interval '30 days' WHERE restaurant_id = $1`, [r.id]);
  } finally {
    await db.end();
  }
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const owner = await ctx.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(r.email);
  await owner.getByLabel('Password').fill(pw);
  await owner.getByRole('button', { name: /sign in/i }).click();
  await owner.waitForURL(/\/tables/);
  const banner = owner.getByRole('alert').filter({ hasText: 'read only because the plan has expired' });
  await expect(banner).toBeVisible();
  expect(await axe(owner), 'POS with plan banner at 360 px').toEqual([]);
  await ctx.close();
});
