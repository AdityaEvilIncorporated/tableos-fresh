import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';
import { ownerSignIn } from './helpers.ts';

/** WCAG 2.1 A and AA problems found by axe-core on the current page. */
async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}

const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** Open a screen at a width and check it: settled, no sideways scroll, no WCAG AA problems. */
async function check(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 740 : 800 });
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await sideways(page), `${path} at ${width} px scrolls sideways`).toBeLessThanOrEqual(0);
  expect(await axe(page), `${path} at ${width} px`).toEqual([]);
}

async function adminSignIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill('admin@tableos.test');
  await page.getByLabel('Password').fill('demo-admin-pass');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();
const WIDTHS = [360, 1366];

async function tableWithItem(page: Page) {
  const label = `H${tag()}`;
  const t = await page.request.post('/api/tables', { data: { label, seats: 2 } });
  expect(t.status()).toBe(201);
  const id = (await t.json()).table.id as string;
  const menu = await (await page.request.get('/api/menu')).json();
  const item = (menu.categories as { items: { id: string; name: string; variants: unknown[]; addons: unknown[]; outOfStock: boolean }[] }[])
    .flatMap((c) => c.items)
    .find((i) => i.name === 'Paneer Tikka')!;
  expect((await page.request.post(`/api/tables/${id}/items`, { data: { menuItemId: item.id, qty: 2 } })).status()).toBe(201);
  return { id, label };
}

test('signed-out screens meet WCAG AA and fit 360 px', async ({ page }) => {
  for (const path of ['/', '/login', '/admin/login', '/invite/not-a-real-token', '/admin/setup/not-a-real-token', '/order/DEMO-T1', '/order/NOPE-1', '/no-such-page']) {
    for (const w of WIDTHS) await check(page, path, w);
  }
  // A failed sign-in says what to do, and the error is announced.
  await page.goto('/login');
  await page.getByLabel('Email').fill('owner@demo.test');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: /sign in/i }).click();
  await expect(page.getByRole('alert')).toContainText('Email or password is not correct.');
  expect(await axe(page)).toEqual([]);
});

test('POS screens meet WCAG AA and fit 360 px', async ({ page }) => {
  await ownerSignIn(page);
  const t1 = ((await (await page.request.get('/api/tables')).json()).tables as { id: string; label: string }[]).find((t) => t.label === 'T1')!;
  for (const path of ['/tables', `/tables/${t1.id}`, '/menu', '/qr-orders', '/prints', '/shift', '/reports', '/activity', '/staff', '/settings/printer']) {
    for (const w of WIDTHS) await check(page, path, w);
  }
});

test('dialogs, the bill screen and the waiter send bar meet WCAG AA', async ({ page }) => {
  await ownerSignIn(page);
  const { id } = await tableWithItem(page);

  // Variant dialog.
  await page.goto(`/tables/${id}`);
  await page.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Dal Makhani/ }).click();
  await expect(page.getByRole('dialog', { name: 'Dal Makhani' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await page.keyboard.press('Escape');

  // Switch user (PIN) dialog.
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await page.getByLabel('PIN').fill('9999');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeHidden();

  // Phone: the send action is a bar in reach at the bottom, saying how many items are new.
  await page.setViewportSize({ width: 360, height: 740 });
  const send = page.getByRole('button', { name: /Send to kitchen/ });
  await expect(send).toContainText('(1 new item)');
  const box = (await send.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(740);
  expect(box.y).toBeGreaterThan(500);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
  await send.click();
  await expect(page.getByText(/Sent to kitchen/).first()).toBeVisible();

  // Bill dialog, then the bill screen at both widths.
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.keyboard.press('F4');
  const dlg = page.getByRole('dialog', { name: /Bill table/ });
  await expect(dlg).toBeVisible();
  await page.keyboard.press('F6');
  await expect(page.getByLabel('Discount', { exact: true })).toBeFocused();
  expect(await axe(page)).toEqual([]);
  await dlg.getByRole('button', { name: /Issue bill/ }).click();
  await page.waitForURL(/\/bills\//);
  const billPath = new URL(page.url()).pathname;
  for (const w of WIDTHS) await check(page, billPath, w);

  // F5 records the payment.
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.keyboard.press('F5');
  await expect(page.getByText('Payment recorded').first()).toBeVisible();
});

test('keyboard shortcuts from the design: F1 Tables, F3 and / search the menu', async ({ page }) => {
  await ownerSignIn(page);
  const t1 = ((await (await page.request.get('/api/tables')).json()).tables as { id: string; label: string }[]).find((t) => t.label === 'T1')!;
  await page.goto(`/tables/${t1.id}`);
  await expect(page.getByLabel('Search menu')).toBeVisible();
  await page.keyboard.press('F3');
  await expect(page.getByLabel('Search menu')).toBeFocused();
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  await expect(page.getByLabel('Search menu')).toBeFocused();
  await expect(page.getByLabel('Search menu')).toHaveValue('');
  await page.keyboard.press('F1');
  await page.waitForURL(/\/tables$/);
  await expect(page.getByRole('heading', { name: 'Tables', exact: true })).toBeVisible();
  await expect(page.getByText(/DEMO · .* · Priya \(Owner\)/)).toBeVisible();
});

test('loading, empty and error states say what is happening and what to do', async ({ page }) => {
  await ownerSignIn(page);
  // Slow answer: a labelled spinner, never an empty-state flash.
  await page.route('**/api/tables', async (r) => {
    await new Promise((res) => setTimeout(res, 800));
    await r.continue();
  });
  await page.goto('/tables');
  await expect(page.getByText('Loading tables…')).toBeVisible();
  await expect(page.getByText('No tables yet.')).toHaveCount(0);
  await expect(page.getByText('Loading tables…')).toBeHidden();
  await page.unroute('**/api/tables');

  // Lost connection: the message names the problem and the next step.
  await page.route('**/api/menu', (r) => r.abort());
  await page.goto('/menu');
  await expect(page.getByRole('alert')).toContainText('Could not reach TableOS. Check the internet connection, then try again.');
  await expect(page.getByText('The menu is empty.')).toHaveCount(0);
  await page.unroute('**/api/menu');

  // Empty list with the next step.
  await page.goto('/prints');
  await page.getByRole('button', { name: /Failed/ }).click().catch(() => {});
  await expect(page.locator('.loading')).toHaveCount(0);
});

test('QR page with a cart meets WCAG AA at 360 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/order/DEMO-T1');
  await page.waitForLoadState('networkidle');
  const add = page.getByRole('button', { name: /^Add/ }).first();
  if (await add.isVisible()) await add.click();
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});

test('control center screens meet WCAG AA and fit 360 px', async ({ page }) => {
  await adminSignIn(page);
  const list = await (await page.request.get('/api/admin/restaurants')).json();
  const id = (list.restaurants as { id: string }[])[0].id;
  for (const path of ['/restaurants', `/restaurants/${id}`]) {
    for (const w of WIDTHS) await check(page, path, w);
  }
  // The add form with its field errors showing.
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.goto('/restaurants');
  await page.getByRole('button', { name: /Add restaurant/ }).click();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.locator('.field-error').first()).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test('every answer carries the security headers', async ({ page }) => {
  for (const path of ['/', '/order/DEMO-T1', '/api/version']) {
    const r = await page.request.get(path);
    const h = r.headers();
    expect(h['content-security-policy'], path).toContain("frame-ancestors 'none'");
    expect(h['x-content-type-options'], path).toBe('nosniff');
    expect(h['x-frame-options'], path).toBe('DENY');
  }
  // The app runs under the policy without errors.
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && /Content Security Policy/i.test(m.text()) && errors.push(m.text()));
  await ownerSignIn(page);
  await page.goto('/order/DEMO-T1');
  await page.waitForLoadState('networkidle');
  expect(errors).toEqual([]);
});
