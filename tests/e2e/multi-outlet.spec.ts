import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function clean(page: Page, what: string) {
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await sideways(page), `${what} scrolls sideways`).toBeLessThanOrEqual(0);
  expect(await axe(page), what).toEqual([]);
}

const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
const PASSWORD = 'chain-owner-pass-1';

async function adminSignIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill('admin@tableos.test');
  await page.getByLabel('Password').fill('demo-admin-pass');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}

/** A restaurant whose owner has accepted the invite (PIN 4321). */
async function chainRestaurant(api: APIRequestContext) {
  const code = letters(4);
  const email = `chain-${code.toLowerCase()}${digits(3)}@example.test`;
  const r = await api.post('/api/admin/restaurants', {
    data: { name: `Chain ${code} Kitchen`, address: '7 MG Road, Bengaluru 560001', gstin: `29${letters(5)}${digits(4)}${letters(1)}1Z${digits(1)}`, fssai: digits(14), ownerEmail: email, outletCode: code },
  });
  expect(r.status(), await r.text()).toBe(201);
  const body = await r.json();
  const token = String(body.inviteLink).split('/invite/')[1];
  const acc = await api.post(`/api/invites/${token}/accept`, { data: { password: PASSWORD, confirmPassword: PASSWORD, pin: '4321' } });
  expect(acc.status(), await acc.text()).toBe(201);
  return { id: body.restaurant.id as string, name: `Chain ${code} Kitchen`, code, email };
}

async function ownerPage(browser: Browser, email: string, width: number) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 500 ? 740 : 800 } });
  const page = await ctx.newPage();
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /sign in/i }).click();
  return page;
}

test('admin adds an outlet; owner picks an outlet, sets a chain menu with an outlet price, sees all outlets and switches outlet (desktop)', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1366, height: 800 });
  await adminSignIn(page);
  const rest = await chainRestaurant(page.request);
  const second = letters(4);

  // Control center: Add outlet on the restaurant page.
  await page.goto(`/restaurants/${rest.id}`);
  await page.getByRole('button', { name: 'Add outlet' }).click();
  const form = page.getByRole('form', { name: 'Add outlet' });
  await form.getByLabel('Outlet name').fill('Indiranagar');
  await form.getByLabel('Outlet code').fill(second.toLowerCase());
  await clean(page, 'add outlet form');
  await form.getByRole('button', { name: 'Add outlet' }).click();
  await expect(page.getByText(`Outlet Indiranagar (${second}) added to ${rest.name}.`)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Outlets' }).getByRole('cell', { name: `${second} · Indiranagar` })).toBeVisible();

  // Owner sign-in asks which outlet this till is at.
  const o = await ownerPage(browser, rest.email, 1366);
  await expect(o.getByRole('heading', { name: 'Choose outlet' })).toBeVisible();
  await clean(o, 'choose outlet');
  await o.getByRole('button', { name: new RegExp(`${rest.name} · ${rest.code}`) }).click();
  await o.waitForURL(/\/tables/);
  await expect(o.getByRole('status')).toContainText(`(Owner) · ${rest.code}`);

  // Chain menu: a category for all outlets and an item in it.
  await o.goto('/menu');
  await o.getByRole('button', { name: 'Add category' }).click();
  const cat = o.getByRole('form', { name: 'Add category' });
  await cat.getByLabel('Category name').fill('Biryani');
  await cat.getByLabel('All outlets (chain menu)').check();
  await cat.getByRole('button', { name: 'Save category' }).click();
  await expect(o.getByText('Biryani added.')).toBeVisible();
  await o.getByRole('button', { name: 'Add item' }).click();
  const item = o.getByRole('form', { name: 'Add item' });
  await item.getByLabel('Item name').fill('Chicken Biryani');
  await item.getByLabel('Price (₹)').first().fill('300');
  await item.getByRole('button', { name: 'Add item' }).click();
  await expect(o.getByText('Chicken Biryani added.')).toBeVisible();
  const section = o.getByRole('region', { name: 'Biryani' });
  await expect(section.getByText('All outlets')).toBeVisible();

  // This outlet sells it for ₹320.
  await section.getByRole('button', { name: 'Outlet price for Chicken Biryani' }).click();
  const ov = o.getByRole('form', { name: 'Outlet price for Chicken Biryani' });
  await expect(ov).toContainText('Chain price ₹300.00');
  await ov.getByLabel('Outlet price (₹)').fill('320');
  await clean(o, 'outlet price form');
  await ov.getByRole('button', { name: 'Save for this outlet' }).click();
  await expect(o.getByText('Chicken Biryani saved for this outlet.')).toBeVisible();
  await expect(section).toContainText('₹320.00');
  await expect(section).toContainText('Outlet price · chain ₹300.00');
  await clean(o, 'menu with chain items');

  // Owner dashboard across outlets.
  await o.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Outlets' }).click();
  await expect(o.getByRole('heading', { name: `Outlets · ${rest.name}` })).toBeVisible();
  const cards = o.getByRole('list', { name: 'Outlets today' });
  await expect(cards.getByRole('listitem')).toHaveCount(2);
  await expect(cards.getByRole('listitem', { name: `Indiranagar (${second})` })).toContainText('Never');
  await expect(o.getByRole('region', { name: 'All outlets today' })).toContainText('2 outlets');
  await clean(o, 'owner dashboard');
  await o.getByRole('navigation', { name: 'Outlets' }).getByRole('link', { name: 'Reports' }).click();
  await expect(o.getByRole('heading', { name: /Reports across outlets/ })).toBeVisible();
  await expect(o.getByRole('table', { name: 'Tax by outlet' })).toContainText('Indiranagar');
  await clean(o, 'owner reports');
  await o.getByRole('navigation', { name: 'Outlets' }).getByRole('link', { name: 'Compare' }).click();
  await expect(o.getByRole('table', { name: 'Outlet comparison' })).toContainText(`Indiranagar (${second})`);
  await clean(o, 'compare outlets');
  await o.getByRole('navigation', { name: 'Outlets' }).getByRole('link', { name: 'Menus' }).click();
  await expect(o.getByRole('form', { name: 'Copy menu' })).toBeVisible();
  await clean(o, 'menus across outlets');

  // Switch outlet: the owner's PIN works at the new outlet.
  await o.getByRole('button', { name: 'Switch outlet' }).click();
  const dlg = o.getByRole('dialog', { name: 'Switch outlet' });
  await expect(dlg.getByLabel(/Indiranagar/)).toBeChecked();
  await clean(o, 'switch outlet dialog');
  await dlg.getByLabel('PIN at that outlet').fill('9999');
  await dlg.getByRole('button', { name: 'Switch outlet' }).click();
  await expect(dlg.getByText(/Wrong PIN/)).toBeVisible();
  await dlg.getByLabel('PIN at that outlet').fill('4321');
  await dlg.getByRole('button', { name: 'Switch outlet' }).click();
  await o.waitForURL(/\/tables/);
  await expect(o.getByRole('status')).toContainText(`(Owner) · ${second}`);
  // The chain item is on this outlet's menu at the chain price.
  await o.goto('/menu');
  await expect(o.getByRole('region', { name: 'Biryani' })).toContainText('₹300.00');
  await o.context().close();
});

test('owner dashboard, reports, compare and switch outlet fit a 360 px phone', async ({ page, browser }) => {
  await adminSignIn(page);
  const rest = await chainRestaurant(page.request);
  const add = await page.request.post(`/api/admin/restaurants/${rest.id}/outlets`, { data: { name: 'Second Street', code: letters(4) } });
  expect(add.status(), await add.text()).toBe(201);
  const o = await ownerPage(browser, rest.email, 360);
  await o.getByRole('button', { name: new RegExp(`${rest.name} · ${rest.code}`) }).click();
  await o.waitForURL(/\/tables/);
  for (const path of ['/owner', '/owner/reports', '/owner/compare', '/owner/menu']) {
    await o.goto(path);
    await o.waitForLoadState('networkidle');
    await expect(o.getByRole('navigation', { name: 'Outlets' })).toBeVisible();
    await clean(o, `${path} at 360 px`);
  }
  await o.goto('/owner');
  await expect(o.getByRole('list', { name: 'Outlets today' }).getByRole('listitem')).toHaveCount(2);
  await o.getByRole('button', { name: 'Switch outlet' }).click();
  await clean(o, 'switch outlet dialog at 360 px');
  await o.context().close();
});

test('managers and cashiers do not see the owner view; the till menu hides it', async ({ page, browser }) => {
  await adminSignIn(page);
  const rest = await chainRestaurant(page.request);
  await page.request.post(`/api/admin/restaurants/${rest.id}/outlets`, { data: { name: 'Branch', code: letters(4) } });
  const o = await ownerPage(browser, rest.email, 1366);
  await o.getByRole('button', { name: new RegExp(`${rest.name} · ${rest.code}`) }).click();
  await o.waitForURL(/\/tables/);
  const add = await o.request.post('/api/staff', { data: { name: 'Leela', role: 'cashier', pin: '7071' } });
  expect(add.status(), await add.text()).toBe(201);
  const sw = await o.request.post('/api/pos/switch-user', { data: { pin: '7071' } });
  expect(sw.status()).toBe(200);
  await o.goto('/owner');
  await expect(o.getByText('Only the owner can see all outlets together.')).toBeVisible();
  await expect(o.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Outlets' })).toHaveCount(0);
  await expect(o.getByRole('button', { name: 'Switch outlet' })).toHaveCount(0);
  await o.context().close();
});
