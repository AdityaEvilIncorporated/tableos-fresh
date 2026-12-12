import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();

test('a customer orders from the QR page and the till accepts it', async ({ page, browser }) => {
  await ownerSignIn(page);
  const label = `R${tag()}`;
  const t = (await (await page.request.post('/api/tables', { data: { label } })).json()).table;
  expect((await page.request.post('/api/pos/heartbeat', { data: {} })).status()).toBe(200);

  const phone = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const guest = await phone.newPage();
  await guest.goto(`/order/${t.code}`);
  await expect(guest.getByRole('heading', { name: `Demo Dhaba · Table ${label}` })).toBeVisible();
  await guest.getByRole('button', { name: 'Desserts' }).click();
  await expect(guest.getByText('Out of stock')).toBeVisible();
  await expect(guest.getByRole('button', { name: 'Add Gulab Jamun' })).toHaveCount(0);
  await guest.getByRole('button', { name: 'Main Course' }).click();
  await guest.getByRole('button', { name: 'Add Dal Makhani' }).click();
  const dlg = guest.getByRole('dialog', { name: 'Dal Makhani' });
  await dlg.getByLabel(/Full/).check();
  await dlg.getByLabel('Note for the kitchen (optional)').fill('no cream');
  await dlg.getByRole('button', { name: /^Add 1/ }).click();
  await guest.getByRole('button', { name: 'Starters' }).click();
  await guest.getByRole('button', { name: 'Add Paneer Tikka' }).click();
  await guest.getByRole('button', { name: 'One more Paneer Tikka' }).click();
  await expect(guest.getByText('3 items in cart')).toBeVisible();
  await expect(guest.getByText('₹800.00')).toBeVisible();
  const width = await guest.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(360);
  await guest.getByRole('button', { name: 'Place order' }).click();
  await expect(guest.getByText('Order sent. Waiting for staff to accept.')).toBeVisible();

  await page.goto('/qr-orders');
  const card = page.getByRole('article', { name: `QR order for table ${label}` });
  await expect(card).toContainText('Dal Makhani');
  await expect(card).toContainText('no cream');
  await card.getByRole('button', { name: 'Accept' }).click();
  await expect(card).toHaveCount(0);

  await guest.reload();
  await expect(guest.getByText('Your order was accepted and sent to the kitchen.')).toBeVisible();
  await page.goto('/tables');
  await expect(page.getByRole('article', { name: `Table ${label}`, exact: true })).toContainText('₹800.00');
  await phone.close();
});

test('the QR page says ordering is unavailable for a bad code', async ({ page }) => {
  await page.goto('/order/NOPE-ZZ99');
  await expect(page.getByRole('alert')).toHaveText('This table code is not valid. Please ask the staff.');
});
