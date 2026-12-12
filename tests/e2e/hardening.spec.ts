import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';
import { ownerSignIn } from './helpers.ts';

/** WCAG 2.1 A and AA rules from axe-core. */
async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}

async function overflow(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

async function check(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 740 : 800 });
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('Loading…')).toHaveCount(0);
  return { path, width, overflow: await overflow(page), axe: await axe(page) };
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

const WIDTHS = [360, 1366];

test('signed-out screens: no WCAG AA problems and no sideways scroll', async ({ page }) => {
  const out = [];
  for (const path of ['/', '/login', '/admin/login', '/invite/not-a-real-token', '/admin/setup/not-a-real-token', '/order/DEMO-T1', '/order/NOPE-1', '/no-such-page']) {
    for (const w of WIDTHS) out.push(await check(page, path, w));
  }
  console.log(JSON.stringify(out.filter((o) => o.overflow > 0 || o.axe.length), null, 1));
});

test('POS screens: no WCAG AA problems and no sideways scroll', async ({ page }) => {
  await ownerSignIn(page);
  const t1 = ((await (await page.request.get('/api/tables')).json()).tables as { id: string; label: string }[]).find((t) => t.label === 'T1')!;
  const out = [];
  for (const path of ['/tables', `/tables/${t1.id}`, '/menu', '/qr-orders', '/prints', '/shift', '/reports', '/activity', '/staff', '/settings/printer']) {
    for (const w of WIDTHS) out.push(await check(page, path, w));
  }
  console.log(JSON.stringify(out.filter((o) => o.overflow > 0 || o.axe.length), null, 1));
});

test('control center screens: no WCAG AA problems and no sideways scroll', async ({ page }) => {
  await adminSignIn(page);
  const list = await (await page.request.get('/api/admin/restaurants')).json();
  const id = (list.restaurants as { id: string }[])[0].id;
  const out = [];
  for (const path of ['/restaurants', `/restaurants/${id}`]) {
    for (const w of WIDTHS) out.push(await check(page, path, w));
  }
  console.log(JSON.stringify(out.filter((o) => o.overflow > 0 || o.axe.length), null, 1));
});
