import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();

test('bill with a 10 % discount, split, pay cash with change and UPI; table becomes free', async ({ page }) => {
  await ownerSignIn(page);
  const label = `P${tag()}`;
  expect((await page.request.post('/api/tables', { data: { label } })).status()).toBe(201);
  await page.goto('/tables');
  await page.getByRole('link', { name: `Open table ${label}` }).click();
  const menu = page.getByRole('region', { name: 'Menu' });
  await menu.getByRole('button', { name: /Paneer Tikka/ }).click();
  await menu.getByRole('button', { name: /Paneer Tikka/ }).click();
  await menu.getByRole('button', { name: /Butter Naan/ }).click();
  const naan = page.getByRole('dialog', { name: 'Butter Naan' });
  await naan.getByLabel(/Extra butter/).check();
  await naan.getByRole('button', { name: /^Add 1/ }).click();

  await page.getByRole('button', { name: /^Bill/ }).click();
  const dlg = page.getByRole('dialog', { name: `Bill table ${label}` });
  await dlg.getByLabel('Discount', { exact: true }).selectOption('percent');
  await dlg.getByLabel('Discount (%)').fill('10');
  await expect(dlg).toContainText('₹543.00');
  await expect(dlg).toContainText('CGST 2.5%');
  await dlg.getByRole('button', { name: 'Issue bill' }).click();

  await expect(page.getByRole('heading', { name: /^Bill DEMO\/\d{4}\/\d{6}$/ })).toBeVisible();
  const receipt = page.getByRole('figure', { name: '80 mm print preview' });
  await expect(receipt).toContainText('TAX INVOICE');
  await expect(receipt).toContainText('Rs. 543.00');

  const pay = page.getByRole('complementary', { name: 'Payment panel' });
  await pay.getByLabel('Split into').fill('2');
  await pay.getByRole('button', { name: 'Split' }).click();
  await expect(pay.getByLabel('Amount (₹)')).toHaveValue('271.50');
  await pay.getByLabel('Amount received (₹)').fill('300');
  await expect(pay.getByText('Change to return: ₹28.50')).toBeVisible();
  await pay.getByRole('button', { name: 'Record payment' }).click();
  await expect(pay.getByText('Payment recorded. Change to return: ₹28.50.')).toBeVisible();
  await pay.getByRole('tab', { name: 'UPI' }).click();
  await pay.getByLabel('Reference (optional)').fill('UPI-777');
  await pay.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Paid', { exact: true })).toBeVisible();
  await expect(receipt).toContainText('Paid by UPI');

  await page.goto('/tables');
  await expect(page.getByRole('article', { name: `Table ${label}`, exact: true })).toContainText('Free');
});

test('a cashier needs a manager PIN for a discount', async ({ page }) => {
  await ownerSignIn(page);
  const label = `Q${tag()}`;
  expect((await page.request.post('/api/tables', { data: { label } })).status()).toBe(201);
  const dialog = page.getByRole('dialog', { name: 'Switch user' });
  await expect(async () => {
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible({ timeout: 1000 });
  }).toPass();
  await dialog.getByLabel('Enter your 4-digit PIN').fill('1111');
  await expect(dialog).toBeHidden();
  await page.goto('/tables');
  await page.getByRole('link', { name: `Open table ${label}` }).click();
  await page.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Paneer Tikka/ }).click();
  await expect(page.getByRole('complementary', { name: 'Order panel' })).toContainText('₹250.00');
  await page.keyboard.press('F4');
  const dlg = page.getByRole('dialog', { name: `Bill table ${label}` });
  await dlg.getByLabel('Discount', { exact: true }).selectOption('amount');
  await dlg.getByLabel('Discount (₹)').fill('13');
  await dlg.getByLabel('Manager or owner PIN').fill('3333');
  await dlg.getByRole('button', { name: 'Issue bill' }).click();
  await expect(dlg.getByText('That PIN does not belong to a manager or owner of this outlet.')).toBeVisible();
  await dlg.getByLabel('Manager or owner PIN').fill('2222');
  await dlg.getByRole('button', { name: 'Issue bill' }).click();
  await expect(page.getByRole('figure', { name: '80 mm print preview' })).toContainText('Rs. 249.00');
});
