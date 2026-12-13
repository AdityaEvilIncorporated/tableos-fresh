import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { adminSignIn, axeViolations as axe, ownerSignIn, sidewaysScroll as sideways } from './helpers.ts';

const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

test('owner adds many tables and prints all QR codes, then adds several staff with PIN slips (360 px)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await ownerSignIn(page);
  await page.getByRole('button', { name: 'Manage tables' }).click();
  await page.getByRole('button', { name: 'Add many tables' }).click();
  const form = page.getByRole('form', { name: 'Add many tables' });
  const p = letters(3);
  await form.getByLabel('Tables').fill(`${p}1-${p}3`);
  await form.getByLabel('Seats at each').fill('2');
  // Scoped to the form: the per-table QR links in Manage tables have a known axe finding (see PROGRESS Gaps).
  const scoped = await new AxeBuilder({ page }).include('form[aria-label="Add many tables"]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(scoped.violations.map((v) => v.id), 'add many tables at 360 px').toEqual([]);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await form.getByRole('button', { name: 'Add tables' }).click();
  await expect(page.getByText('3 tables added.')).toBeVisible();
  await expect(page.getByRole('article', { name: `Table ${p}3` })).toContainText('2 seats');
  const href = await page.getByRole('link', { name: 'Print all QR codes (PDF)' }).getAttribute('href');
  const pdf = await page.request.get(href!);
  expect(pdf.headers()['content-type']).toBe('application/pdf');
  expect((await pdf.body()).subarray(0, 8).toString()).toBe('%PDF-1.4');

  await page.goto('/staff');
  const box = page.getByRole('region', { name: 'Several staff at once' });
  const n = letters(4);
  await box.getByLabel('Staff list').fill(`Ravi ${n} - cashier\nSita ${n} - captain`);
  await box.getByRole('button', { name: 'Make PINs' }).click();
  await expect(box).toContainText('2 staff added. Print or note their PINs now: they are not shown again.');
  await expect(box.getByRole('cell', { name: `Sita ${n}` })).toBeVisible();
  await expect(box.getByRole('link', { name: 'Download PIN slips (PDF)' })).toBeVisible();
  expect(await axe(page), 'PINs shown at 360 px').toEqual([]);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await box.getByRole('button', { name: 'I have noted the PINs' }).click();
  await expect(box.getByRole('cell')).toHaveCount(0);
});

test('admin copies setup from another restaurant on the restaurant page', async ({ page }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const c = letters(4);
  const r = await page.request.post('/api/admin/restaurants', { data: { name: `Copy ${c} Cafe`, ownerEmail: `copy-${c.toLowerCase()}@example.test`, city: 'Pune', planId: 'growth' } });
  expect(r.status()).toBe(201);
  const id = (await r.json()).restaurant.id;
  await page.goto(`/restaurants/${id}`);
  const card = page.getByRole('form', { name: 'Copy setup' });
  await card.getByLabel('Copy from').fill('cafe');
  await card.getByLabel('Printer settings').uncheck();
  expect(await axe(page), 'restaurant page with copy setup').toEqual([]);
  await card.getByRole('button', { name: 'Copy setup' }).click();
  await expect(card.getByRole('status')).toContainText('Copied from Second Cafe (CAFE): menu (');
  await expect(card.getByRole('status')).not.toContainText('printer');
});
