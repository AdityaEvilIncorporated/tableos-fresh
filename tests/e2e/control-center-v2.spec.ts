import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function signIn(page: Page, email = 'admin@tableos.test', password = 'demo-admin-pass') {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}

async function check(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 740 : 800 });
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await sideways(page), `${path} at ${width} px scrolls sideways`).toBeLessThanOrEqual(0);
  expect(await axe(page), `${path} at ${width} px`).toEqual([]);
}

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[^A-Z]/g, 'Q');

async function newRestaurant(page: Page) {
  const c = tag();
  const rd = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
  const r = await page.request.post('/api/admin/restaurants', {
    data: { name: `Bulk ${c} Cafe`, address: '5 Park Street, Kolkata 700016', gstin: `19${c}A${rd(4)}F1Z${rd(1)}`, fssai: rd(14), ownerEmail: `bulk-${c.toLowerCase()}${rd(3)}@example.test`, outletCode: c },
  });
  expect(r.status(), await r.text()).toBe(201);
  return { id: (await r.json()).restaurant.id as string, name: `Bulk ${c} Cafe`, code: c };
}

test('dashboard: health columns, search, filter, sort and bulk suspend at desktop', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1366, height: 800 });
  const one = await newRestaurant(page);
  const two = await newRestaurant(page);
  await page.goto('/restaurants');
  for (const h of ['Health', 'Last heartbeat', 'Orders today', 'Sales today', 'Printer', 'Errors (24 h)']) {
    await expect(page.getByRole('columnheader', { name: h, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('region', { name: 'Today across all restaurants' })).toContainText('Sales today');
  const row = page.getByRole('row', { name: new RegExp(one.name) });
  await expect(row).toContainText('Not live');
  await expect(row).toContainText('Never');
  await expect(row).toContainText('Not tested');

  await page.getByLabel('Search restaurants').fill(one.code.toLowerCase());
  await expect(page).toHaveURL(new RegExp(`q=${one.code.toLowerCase()}`));
  await expect(page.getByRole('link', { name: one.name })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Demo Dhaba' })).toHaveCount(0);
  await page.getByLabel('Search restaurants').fill('');
  await expect(page.getByRole('link', { name: 'Demo Dhaba' })).toBeVisible();

  await page.getByLabel('Sort by').selectOption('created');
  await expect(page.locator('tbody tr').first()).toContainText(two.name);

  await page.getByLabel(`Select ${one.name}`).check();
  await page.getByLabel(`Select ${two.name}`).check();
  const bulk = page.getByRole('region', { name: 'Selected restaurants' });
  await expect(bulk).toContainText('2 selected');
  await bulk.getByRole('button', { name: 'Suspend selected' }).click();
  await expect(bulk.getByText('Enter a reason of 3 to 200 characters.')).toBeVisible();
  await bulk.getByLabel('Reason (required)').fill('Closed for Diwali week');
  await bulk.getByRole('button', { name: 'Suspend selected' }).click();
  await expect(page.getByText('2 suspended.')).toBeVisible();
  await page.getByLabel('Status').selectOption('suspended');
  await expect(page.getByRole('row', { name: new RegExp(one.name) })).toContainText('Suspended');
  await page.getByLabel(`Select ${one.name}`).check();
  await page.getByLabel(`Select ${two.name}`).check();
  await page.getByLabel('Reason (required)').fill('Open again');
  await page.getByRole('button', { name: 'Reactivate selected' }).click();
  await expect(page.getByText('2 reactivated.')).toBeVisible();

  // The audit log shows the bulk changes.
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(page.getByText(`${one.name} suspended. Reason: Closed for Diwali week.`)).toBeVisible();
});

test('detail page sections, notes and read-only view as owner', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1366, height: 800 });
  const list = await (await page.request.get('/api/admin/restaurants?q=DEMO')).json();
  const demo = list.restaurants.find((x: { outletCode: string }) => x.outletCode === 'DEMO');
  await page.goto(`/restaurants/${demo.id}`);
  for (const name of ['Health', 'Setup checklist', 'Outlets', 'Staff', 'Invites', 'Notes', 'Activity', 'View as owner']) {
    await expect(page.getByRole('region', { name, exact: true })).toBeVisible();
  }
  const note = `Owner prefers calls after 4 pm ${tag()}`;
  await page.getByLabel('New note').fill(note);
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByText(note)).toBeVisible();

  await page.getByRole('button', { name: 'View as owner' }).click();
  await page.getByRole('button', { name: 'Open read-only view' }).click();
  await expect(page.getByText('Enter a reason of 3 to 200 characters.')).toBeVisible();
  await page.getByLabel('Reason for viewing').fill('Owner reported a wrong price');
  await page.getByRole('button', { name: 'Open read-only view' }).click();
  await page.waitForURL(new RegExp(`/restaurants/${demo.id}/view`));
  await expect(page.getByRole('status').filter({ hasText: 'Viewing Demo Dhaba as owner. Read only. This visit is logged.' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Tables' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Menu' })).toContainText('Paneer Tikka');
  // Read only: no buttons that change anything, only the exit link.
  await expect(page.getByRole('button', { name: /add|save|delete|send|bill|pay/i })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await page.getByRole('link', { name: 'Exit view' }).click();
  await expect(page.getByRole('region', { name: 'Activity' })).toContainText('Viewed Demo Dhaba as owner (read only). Reason: Owner reported a wrong price.');
});

test('admins page: add a support admin and get a setup link', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.getByRole('link', { name: 'Admins' }).click();
  await expect(page.getByRole('heading', { name: 'Admins', exact: true })).toBeVisible();
  const email = `e2e-${tag().toLowerCase()}@tableos.test`;
  await page.getByLabel('Admin email').fill(email);
  await page.getByRole('button', { name: 'Add admin' }).click();
  await expect(page.getByLabel('Admin setup link (valid 24 hours)')).toHaveValue(/\/admin\/setup\/[A-Za-z0-9_-]+$/);
  await expect(page.getByRole('row', { name: new RegExp(email) })).toContainText('Not set up yet');
  await page.getByRole('button', { name: `Turn off ${email}` }).click();
  await expect(page.getByText(`${email}: Saved: turned off.`)).toBeVisible();
  // Yourself: no role select or turn off button.
  await expect(page.getByRole('row', { name: /admin@tableos.test/ })).toContainText('(you)');
  await expect(page.getByRole('button', { name: 'Turn off admin@tableos.test' })).toHaveCount(0);
});

test('support admin sees no super-admin controls', async ({ page }) => {
  await signIn(page, 'support@tableos.test', 'demo-support-pass');
  await expect(page.getByRole('navigation', { name: 'Control center' })).toContainText('support@tableos.test');
  await expect(page.getByRole('navigation', { name: 'Control center' })).toContainText('Support');
  await expect(page.getByRole('button', { name: 'Add restaurant' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Admins' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Audit log' })).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('link', { name: 'Demo Dhaba' }).click();
  await expect(page.getByRole('region', { name: 'Notes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Suspend' })).toHaveCount(0);
});

test('control center v2 screens meet WCAG AA and fit 360 px', async ({ page }) => {
  await signIn(page);
  const list = await (await page.request.get('/api/admin/restaurants?q=DEMO')).json();
  const id = list.restaurants.find((x: { outletCode: string }) => x.outletCode === 'DEMO').id;
  expect((await page.request.post(`/api/admin/restaurants/${id}/view-as`, { data: { reason: 'Accessibility check' } })).status()).toBe(201);
  for (const path of ['/restaurants', '/restaurants?status=active&sort=sales', `/restaurants/${id}`, `/restaurants/${id}/view`, '/admin/admins', '/admin/audit']) {
    for (const w of [360, 1366]) await check(page, path, w);
  }
  // The bulk bar with an error.
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/restaurants');
  await page.getByLabel('Select Demo Dhaba').check();
  await page.getByRole('button', { name: 'Suspend selected' }).click();
  await expect(page.locator('.field-error').first()).toBeVisible();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});
