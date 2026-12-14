import { expect, test, type Page } from '@playwright/test';
import { adminSignIn, axeViolations as axe, sidewaysScroll as sideways } from './helpers.ts';

/** Feature switches and live pricing screens (docs/features, Wave 0 task 0.2), at 360 px and desktop. */

const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[^A-Z]/g, 'Q');
const sizes = [360, 1366];
const size = (page: Page, width: number) => page.setViewportSize({ width, height: width < 500 ? 740 : 900 });

async function quick(page: Page, extra: Record<string, unknown> = {}) {
  const c = tag();
  const email = `feat-${c.toLowerCase()}@example.test`;
  const r = await page.request.post('/api/admin/restaurants', { data: { name: `Feat ${c} Cafe`, ownerEmail: email, city: 'Surat', planId: 'chain', templateKey: 'cafe', ...extra } });
  expect(r.status(), await r.text()).toBe(201);
  const b = await r.json();
  return { id: b.restaurant.id as string, email, link: b.inviteLink as string };
}

async function ownerTill(page: Page, r: { email: string; link: string }) {
  const pw = 'feat-owner-pass-1';
  expect((await page.request.post(`/api/invites/${r.link.split('/invite/')[1]}/accept`, { data: { password: pw, confirmPassword: pw, pin: '5317' } })).status()).toBe(201);
  await page.goto('/login');
  await page.getByLabel('Email').fill(r.email);
  await page.getByLabel('Password').fill(pw);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/(tables|setup)/);
}

test('super admin changes a price from a date with a reason; the history shows it', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  for (const width of sizes) {
    await size(page, width);
    await page.goto('/admin/plans');
    const list = page.getByRole('region', { name: 'Price list' });
    await expect(list).toContainText('Level Automated');
    await expect(list).toContainText('Bar pack');
    expect(await sideways(page), `plans at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `plans at ${width}`).toEqual([]);
  }
  const list = page.getByRole('region', { name: 'Price list' });
  await list.getByRole('button', { name: 'Change price of Bar pack' }).click();
  const form = page.getByRole('form', { name: 'Change price of Bar pack' });
  await form.getByLabel('Price a month (₹)').fill('1499');
  await form.getByRole('button', { name: 'Save price' }).click();
  await expect(form).toContainText('Write why the price changes');
  const future = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  await form.getByLabel('Starts on').fill(future);
  await form.getByLabel('Why the price changes').fill('New bar menu tools');
  expect(await axe(page), 'price form').toEqual([]);
  await form.getByRole('button', { name: 'Save price' }).click();
  await expect(page.getByRole('status').filter({ hasText: `Price saved from ${future}` })).toBeVisible();
  await expect(list).toContainText('₹1,499.00 a month');
  await list.getByRole('button', { name: 'History of Bar pack' }).click();
  await expect(list).toContainText('New bar menu tools');
});

test('restaurant page: features by level with a preview, packs, custom price and the invoice preview', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const r = await quick(page, { level: 5, packs: ['cafe', 'bar'] });
  for (const width of sizes) {
    await size(page, width);
    await page.goto(`/restaurants/${r.id}`);
    const card = page.getByRole('region', { name: 'Features', exact: true });
    await expect(card).toContainText('Level Automated');
    await expect(card).toContainText('Cafe pack');
    await expect(page.getByRole('region', { name: 'Prices and invoice' })).toContainText('Invoice preview');
    expect(await sideways(page), `restaurant at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `restaurant at ${width}`).toEqual([]);
  }
  await size(page, 360);
  const card = page.getByRole('region', { name: 'Features', exact: true });
  await card.getByLabel('Level').selectOption('1');
  await card.getByRole('button', { name: 'Preview change' }).click();
  await expect(card).toContainText('Turns off: Kitchen screen and stations');
  expect(await axe(page), 'level preview').toEqual([]);
  await card.getByRole('button', { name: 'Apply' }).click();
  await expect(card).toContainText('Level Basic');
  await card.getByText(/^Kitchen, printing and cash/).click();
  await expect(card).toContainText('Kitchen screen and stations is not part of your plan');

  const prices = page.getByRole('region', { name: 'Prices and invoice' });
  await prices.getByRole('button', { name: 'Custom price' }).click();
  const form = page.getByRole('form', { name: 'Custom price' });
  await form.getByLabel('For').selectOption({ label: 'Cafe pack' });
  await form.getByLabel('Price a month (₹)').fill('299');
  await form.getByLabel('Reason').fill('Launch offer for Surat');
  await form.getByRole('button', { name: 'Save custom price' }).click();
  await expect(prices).toContainText('Price saved from');
  await prices.getByText('Price history').click();
  await expect(prices).toContainText('Launch offer for Surat');
  expect(await axe(page), 'prices card').toEqual([]);
});

test('pause a feature and the request inbox (360 px and desktop)', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  for (const width of sizes) {
    await size(page, width);
    await page.goto('/admin/features');
    await expect(page.getByRole('heading', { name: 'Pause a feature' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Features' })).toContainText('Kitchen screen and stations');
    expect(await sideways(page), `pause at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `pause at ${width}`).toEqual([]);
    await page.goto('/admin/feature-requests');
    await expect(page.getByRole('heading', { name: 'Feature requests' })).toBeVisible();
    expect(await sideways(page), `requests at ${width}`).toBeLessThanOrEqual(0);
    expect(await axe(page), `requests at ${width}`).toEqual([]);
  }
  await page.goto('/admin/features');
  const row = page.getByRole('button', { name: 'Pause Photo menu import' });
  await row.click();
  await page.getByLabel('Why pause it').fill('Reader fault, fixing');
  await page.getByRole('button', { name: 'Pause for everyone' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Paused for every restaurant.' })).toBeVisible();
  await page.getByRole('button', { name: 'Run again Photo menu import' }).click();
  await page.getByLabel('Why it runs again').fill('Fixed');
  await page.getByRole('button', { name: 'Run again for everyone' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Running again for every restaurant.' })).toBeVisible();
});

test('an owner at Level 1 sees bigger features hidden, asks for one, and support switches it on', async ({ page, browser }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const r = await quick(page, { level: 1 });
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const owner = await ctx.newPage();
  await ownerTill(owner, r);
  await owner.goto('/tables');
  const nav = owner.getByRole('navigation', { name: 'Main' });
  // Without tables at Level 1, orders are taken by number on the Orders page.
  await expect(owner).toHaveURL(/\/orders$/);
  await expect(nav.getByRole('link', { name: 'Orders' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Tables' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Features' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Kitchen' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'QR orders' })).toHaveCount(0);
  await owner.goto('/kds');
  await expect(owner.getByRole('heading', { name: 'Not switched on' })).toBeVisible();
  await expect(owner.getByText('Kitchen screen and stations is not part of your plan. Ask TableOS support to add it.')).toBeVisible();

  await owner.goto('/features');
  await expect(owner.getByRole('heading', { name: 'Features' })).toBeVisible();
  expect(await sideways(owner), 'owner features at 360').toBeLessThanOrEqual(0);
  expect(await axe(owner), 'owner features at 360').toEqual([]);
  await owner.getByRole('button', { name: 'Ask for Kitchen screen and stations' }).click();
  await owner.getByLabel('Anything support should know (optional)').fill('Two cooks want a screen');
  await owner.getByRole('button', { name: 'Send request' }).click();
  await expect(owner.getByText('Request sent. TableOS support will call you about Kitchen screen and stations.')).toBeVisible();
  await expect(owner.getByRole('region', { name: 'Your requests' })).toContainText('Asked; support will call you');

  await page.goto('/admin/feature-requests');
  const item = page.getByRole('listitem').filter({ hasText: 'Two cooks want a screen' });
  await item.getByLabel('Quote a month (₹)').fill('499');
  await item.getByRole('button', { name: 'Save quote' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Quote saved.' })).toBeVisible();
  await item.getByLabel('Who said yes').fill('Owner on the phone');
  await item.getByRole('button', { name: 'Record yes' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Owner approval recorded.' })).toBeVisible();
  await item.getByRole('button', { name: 'Switch on' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Switched on.' })).toBeVisible();

  await owner.goto('/tables');
  await expect(owner.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Kitchen' })).toBeVisible();
  await ctx.close();
});
