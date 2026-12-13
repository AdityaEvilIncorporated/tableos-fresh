import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

export async function adminSignIn(page: Page, email = 'agent@tableos.test', password = 'demo-agent-pass') {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[^A-Z]/g, 'Q');
const mobile = () => `9${Array.from({ length: 9 }, () => Math.floor(Math.random() * 10)).join('')}`;

test('agent creates a restaurant from a template in one go and gets the link, QR and WhatsApp share (desktop)', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await adminSignIn(page);
  await page.getByRole('button', { name: 'Add restaurant' }).click();
  const c = tag();
  await page.getByLabel('Name').fill(`Brew ${c} House`);
  await page.getByLabel('Contact person').fill('Sana Iyer');
  await page.getByLabel('Mobile').fill(mobile());
  await page.getByLabel('City').fill('Pune');
  await page.getByLabel('Template').selectOption('cafe');
  await expect(page.getByText(/sample items, 10 tables/)).toBeVisible();
  expect(await axe(page), 'create form at 1366 px').toEqual([]);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText('Restaurant created')).toBeVisible();
  await expect(page.getByLabel('Owner invite link (valid 7 days)')).toHaveValue(/\/invite\/[A-Za-z0-9_-]+$/);
  await expect(page.getByRole('img', { name: /QR code of the owner invite link/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Share on WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/91\d{10}\?text=/);
  expect(await axe(page), 'invite at 1366 px').toEqual([]);
  await page.getByRole('link', { name: 'Open onboarding' }).click();
  const card = page.getByRole('region', { name: 'Onboarding' });
  await expect(card).toContainText('Invite sent');
  await expect(card).toContainText('cafe (version');
  await expect(page.getByRole('region', { name: 'Setup checklist' })).toContainText('2 of 5 done');
});

test('draft at 360 px: saved without inviting, then Create restaurant invites the owner', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await adminSignIn(page);
  await page.getByRole('button', { name: 'Add restaurant' }).click();
  const c = tag();
  const name = `Tiffin ${c} Point`;
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Mobile').fill(mobile());
  await page.getByLabel('City').fill('Chennai');
  await page.getByLabel('Template').selectOption('qsr');
  expect(await sideways(page), 'create form scrolls sideways at 360 px').toBeLessThanOrEqual(0);
  expect(await axe(page), 'create form at 360 px').toEqual([]);
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page.getByText('Draft saved. Nothing was sent to the owner.')).toBeVisible();
  await page.getByLabel('Search restaurants').fill(c.toLowerCase());
  await page.getByRole('link', { name, exact: true }).click();
  const card = page.getByRole('region', { name: 'Onboarding' });
  await expect(card).toContainText('This is a draft.');
  expect(await sideways(page), 'restaurant page scrolls sideways at 360 px').toBeLessThanOrEqual(0);
  expect(await axe(page), 'draft page at 360 px').toEqual([]);
  await card.getByRole('button', { name: 'Create restaurant and invite owner' }).click();
  await expect(card.getByLabel('Owner invite link (valid 7 days)')).toHaveValue(/\/invite\//);
  await expect(card).toContainText('Invite sent');
});

test('templates screen lists the five templates; super admins can edit (360 px and desktop)', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  for (const width of [360, 1366]) {
    await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
    await page.goto('/admin/templates');
    for (const n of ['Cafe', 'Dhaba', 'Fine dining', 'QSR / counter', 'Bar']) await expect(page.getByRole('region', { name: `Template ${n}` })).toBeVisible();
    expect(await sideways(page), `templates at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `templates at ${width}`).toEqual([]);
  }
  await page.getByRole('button', { name: 'Edit Cafe' }).click();
  await expect(page.getByLabel('Sample menu (CSV)')).toHaveValue(/category,item,variant,price,gst_rate,addons/);
  expect(await axe(page), 'template editor').toEqual([]);
  await page.getByRole('button', { name: 'Cancel' }).click();
});
