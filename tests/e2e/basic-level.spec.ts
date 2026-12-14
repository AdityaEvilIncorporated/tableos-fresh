import { expect, test } from '@playwright/test';
import { adminSignIn, axeViolations as axe, sidewaysScroll as sideways } from './helpers.ts';

/**
 * Wave 0 task 0.4: a full day at Level 1 (Basic) in the browser POS at 360 px, with tables, kitchen screen, shifts,
 * printing and QR all off. Orders are taken by number ("Order #1"), billed and paid, and nothing is printed.
 */
const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

test('a Level 1 day without tables: setup, orders by number, bills, no prints (360 px)', async ({ page, browser }) => {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const c = letters(4);
  const email = `basic-${c.toLowerCase()}@example.test`;
  const r = await page.request.post('/api/admin/restaurants', { data: { name: `Basic ${c} Cafe`, ownerEmail: email, city: 'Pune', outletCode: c, level: 1 } });
  expect(r.status(), await r.text()).toBe(201);
  const body = await r.json();
  const id = body.restaurant.id as string;
  // The printed bill is part of Level 1; this counter shows bills on screen only.
  const sw = await page.request.put(`/api/admin/restaurants/${id}/features/switch`, { data: { featureKey: 'printed_bill', enabled: false } });
  expect(sw.status(), await sw.text()).toBe(200);

  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const owner = await ctx.newPage();
  const req = owner.request;
  const token = String(body.inviteLink).split('/').pop();
  expect((await req.post(`/api/invites/${token}/accept`, { data: { password: 'basic-owner-pass-1', confirmPassword: 'basic-owner-pass-1', pin: '7531' } })).status()).toBe(201);
  expect((await req.post('/api/auth/sign-in/email', { data: { email, password: 'basic-owner-pass-1' } })).status()).toBe(200);
  expect((await req.post('/api/pos/terminals', { data: { name: 'Counter' } })).status()).toBe(201);
  expect((await req.post('/api/pos/switch-user', { data: { pin: '7531' } })).status()).toBe(200);
  const cat = await (await req.post('/api/categories', { data: { name: 'Snacks' } })).json();
  await req.post('/api/menu/items', { data: { categoryId: cat.category.id, name: 'Vada Pav', pricePaise: 3000, gstRate: 5 } });
  await req.post('/api/menu/items', { data: { categoryId: cat.category.id, name: 'Cutting Chai', pricePaise: 1500, gstRate: 5 } });

  // Setup has no tables step, and going live needs no table.
  await owner.goto('/orders');
  await expect(owner.getByRole('note', { name: 'Setup' })).toContainText('step 1 of 7');
  await owner.getByRole('link', { name: 'Continue setup' }).click();
  await expect(owner.getByRole('button', { name: /Tables/ })).toHaveCount(0);
  const details = owner.getByRole('form', { name: 'Restaurant details' });
  await details.getByLabel('Address on bills').fill('5 JM Road, Pune');
  await details.getByLabel('FSSAI licence number').fill('12345678901234');
  await details.getByLabel('Not registered for GST').check();
  await details.getByRole('button', { name: 'Save and continue' }).click();
  await owner.getByRole('button', { name: 'This is right' }).click();
  await owner.getByRole('button', { name: 'Menu checked' }).click();
  await owner.getByRole('button', { name: 'Staff checked' }).click();
  const next = owner.getByRole('region', { name: /^Step \d of 7: (Printer|Test bill)$/ });
  await expect(next).toBeVisible();
  if ((await next.getAttribute('aria-label'))?.endsWith('Printer')) await owner.getByRole('button', { name: 'Use virtual printer for now' }).click();
  const testStep = owner.getByRole('region', { name: 'Step 6 of 7: Test bill' });
  await testStep.getByRole('button', { name: 'Make a test bill' }).click();
  await expect(testStep.getByText('Test bill TEST-000001 made.')).toBeVisible();
  await expect(testStep).toContainText('for order #1');
  await owner.getByRole('button', { name: /7\. Go live/ }).click();
  const gate = owner.getByRole('region', { name: 'Before you go live' });
  await expect(gate).not.toContainText('At least one table');
  expect(await axe(owner), 'go-live step').toEqual([]);
  await owner.getByRole('button', { name: 'Go live', exact: true }).click();
  await expect(owner.getByText('You are live. Your next bill is a real tax invoice, numbered from 1.')).toBeVisible();

  // The POS opens on Orders: no Tables, Kitchen, Shift or QR in the menu.
  await owner.goto('/tables');
  await expect(owner).toHaveURL(/\/orders$/);
  const nav = owner.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: 'Orders' })).toBeVisible();
  for (const hidden of ['Tables', 'Kitchen', 'Shift', 'QR orders']) await expect(nav.getByRole('link', { name: hidden })).toHaveCount(0);
  await expect(owner.getByText('No open orders. Tap New order to take one.')).toBeVisible();
  expect(await sideways(owner), 'orders page').toBeLessThanOrEqual(0);
  expect(await axe(owner), 'orders page').toEqual([]);

  // Order #1: two vada pav and a chai, cash.
  await owner.getByRole('button', { name: 'New order' }).click();
  await expect(owner.getByRole('heading', { name: 'Order #1' })).toBeVisible();
  await expect(owner.getByRole('button', { name: 'Move table' })).toHaveCount(0);
  const menu = owner.getByRole('region', { name: 'Menu' });
  await menu.getByRole('button', { name: /Vada Pav/ }).click();
  await menu.getByRole('button', { name: /Vada Pav/ }).click();
  await menu.getByRole('button', { name: /Cutting Chai/ }).click();
  expect(await sideways(owner), 'order screen').toBeLessThanOrEqual(0);
  expect(await axe(owner), 'order screen').toEqual([]);
  await owner.getByRole('button', { name: /Send to kitchen/ }).click();
  await owner.getByRole('button', { name: /^Bill/ }).click();
  const dlg = owner.getByRole('dialog', { name: 'Bill order #1' });
  await dlg.getByRole('button', { name: 'Issue bill' }).click();
  await expect(owner.getByRole('heading', { name: new RegExp(`^Bill ${c}/\\d{4}/000001$`) })).toBeVisible();
  const receipt = owner.getByRole('figure', { name: '80 mm print preview' });
  await expect(receipt).toContainText('Order #1');
  const pay = owner.getByRole('complementary', { name: 'Payment panel' });
  await pay.getByLabel('Amount received (₹)').fill('100');
  await pay.getByRole('button', { name: 'Record payment' }).click();
  await expect(owner.getByText('Paid', { exact: true })).toBeVisible();
  expect(await axe(owner), 'bill page').toEqual([]);
  await owner.getByRole('link', { name: 'Orders' }).first().click();
  await expect(owner.getByRole('region', { name: 'Paid today' }).getByRole('article', { name: 'Order #1' })).toContainText('Paid');

  // Order #2 by UPI; order #3 tapped by mistake and cancelled.
  await owner.getByRole('button', { name: 'New order' }).click();
  await expect(owner.getByRole('heading', { name: 'Order #2' })).toBeVisible();
  await owner.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Cutting Chai/ }).click();
  await owner.getByRole('button', { name: /^Bill/ }).click();
  await owner.getByRole('dialog', { name: 'Bill order #2' }).getByRole('button', { name: 'Issue bill' }).click();
  const pay2 = owner.getByRole('complementary', { name: 'Payment panel' });
  await pay2.getByRole('tab', { name: 'UPI' }).click();
  await pay2.getByRole('button', { name: 'Record payment' }).click();
  await expect(owner.getByText('Paid', { exact: true })).toBeVisible();
  await owner.goto('/orders');
  await owner.getByRole('button', { name: 'New order' }).click();
  await expect(owner.getByRole('heading', { name: 'Order #3' })).toBeVisible();
  await owner.getByRole('button', { name: 'Cancel empty order' }).click();
  await expect(owner).toHaveURL(/\/orders$/);
  const paid = owner.getByRole('region', { name: 'Paid today' });
  await expect(paid.getByRole('article')).toHaveCount(2);
  await expect(owner.getByRole('region', { name: 'Open orders' })).toHaveCount(0);

  // Nothing printed; the day's report counts both bills.
  expect((await (await req.get('/api/print-jobs')).json()).jobs).toEqual([]);
  const report = await (await req.get('/api/reports/daily')).json();
  expect(report.totals.bills).toBe(2);

  // The Features tab says why tables and the rest are off.
  await owner.goto('/features');
  await expect(owner.getByRole('heading', { name: 'Features' })).toBeVisible();
  await expect(owner.getByText('Tables, move and merge is not part of your plan. Ask TableOS support to add it.')).toBeVisible();
  expect(await axe(owner), 'features page').toEqual([]);
  await ctx.close();
});
