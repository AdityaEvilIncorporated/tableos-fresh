import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

/**
 * The whole flow in the browser, on one business day of the Demo Dhaba:
 * QR order on a 360 px phone → accept → kitchen ticket → GST bill → cash payment → receipt →
 * shift close → owner report and day summary.
 *
 * Every request (till and phone) carries the same X-TableOS-Now test clock on a random date of
 * 2025, so this day holds only this test's bill and the report totals are exact.
 */
test('QR order to kitchen ticket, GST bill, payment, receipt, shift close and owner report', async ({ browser }) => {
  test.setTimeout(120_000);
  const day = new Date(Date.UTC(2025, 0, 1) + Math.floor(Math.random() * 360) * 86_400_000).toISOString().slice(0, 10);
  const now = `${day}T06:30:00Z`; // 12:00 IST
  const weekday = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'Asia/Kolkata' });
  const label = `Z${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

  const till = await browser.newContext({ extraHTTPHeaders: { 'x-tableos-now': now } });
  const page = await till.newPage();
  await ownerSignIn(page);
  const t = (await (await page.request.post('/api/tables', { data: { label } })).json()).table as { id: string; code: string };
  await page.request.post('/api/shifts/close', { data: { countedCash: 0 } }); // leave no shift open from other tests

  // 1. Open the shift with ₹2,000 in the drawer.
  await page.goto('/shift');
  const open = page.getByRole('form', { name: 'Open shift' });
  await open.getByLabel('Opening cash (₹)').fill('2,000');
  await open.getByRole('button', { name: 'Open shift' }).click();
  await expect(page.getByText(/Priya · started/)).toBeVisible();

  // 2. A guest orders from the table's QR code on a phone.
  expect((await page.request.post('/api/pos/heartbeat', { data: {} })).status()).toBe(200);
  const phone = await browser.newContext({ viewport: { width: 360, height: 740 }, extraHTTPHeaders: { 'x-tableos-now': now } });
  const guest = await phone.newPage();
  await guest.goto(`/order/${t.code}`);
  await expect(guest.getByRole('heading', { name: `Demo Dhaba · Table ${label}` })).toBeVisible();
  await guest.getByRole('button', { name: 'Starters' }).click();
  await guest.getByRole('button', { name: 'Add Paneer Tikka' }).click();
  await guest.getByRole('button', { name: 'One more Paneer Tikka' }).click();
  await guest.getByRole('button', { name: 'Beverages' }).click();
  await guest.getByRole('button', { name: 'Add Fresh Lime Soda' }).click();
  await expect(guest.getByText('3 items in cart')).toBeVisible();
  await expect(guest.getByText('₹590.00')).toBeVisible();
  await guest.getByRole('button', { name: 'Place order' }).click();
  await expect(guest.getByText('Order sent. Waiting for staff to accept.')).toBeVisible();

  // 3. The till accepts it; the kitchen ticket prints.
  await page.goto('/qr-orders');
  const card = page.getByRole('article', { name: `QR order for table ${label}` });
  await expect(card).toContainText('Paneer Tikka');
  await expect(card).toContainText('Fresh Lime Soda');
  await card.getByRole('button', { name: 'Accept' }).click();
  await expect(card).toHaveCount(0);
  await guest.reload();
  await expect(guest.getByText('Your order was accepted and sent to the kitchen.')).toBeVisible();

  await page.goto('/prints');
  const kot = page.getByRole('article', { name: new RegExp(`Print KOT #\\d+ · Table ${label}$`) });
  await expect(kot).toContainText('Printed');

  // 4. Issue the GST bill: 2 x 250.00 at 5 % and 90.00 at 18 % = 631.20, rounded to 631.00.
  await page.goto('/tables');
  await expect(page.getByRole('article', { name: `Table ${label}`, exact: true })).toContainText('₹590.00');
  await page.getByRole('link', { name: `Open table ${label}` }).click();
  await page.getByRole('button', { name: /^Bill/ }).click();
  const dlg = page.getByRole('dialog', { name: `Bill table ${label}` });
  await expect(dlg).toContainText('CGST 2.5%');
  await expect(dlg).toContainText('CGST 9%');
  await expect(dlg).toContainText('₹631.00');
  await dlg.getByRole('button', { name: 'Issue bill' }).click();

  await expect(page.getByRole('heading', { name: /^Bill DEMO\/\d{4}\/\d{6}$/ })).toBeVisible();
  const receipt = page.getByRole('figure', { name: '80 mm print preview' });
  for (const s of ['TAX INVOICE', 'GSTIN: 29ABCDE1234F1Z5', 'CGST 2.5%', 'SGST 2.5%', 'CGST 9%', 'SGST 9%', 'Rs. 631.00']) await expect(receipt).toContainText(s);

  // 5. Cash payment with change; the receipt shows it and the table is free again.
  const pay = page.getByRole('complementary', { name: 'Payment panel' });
  await pay.getByLabel('Amount received (₹)').fill('700');
  await expect(pay.getByText('Change to return: ₹69.00')).toBeVisible();
  await pay.getByRole('button', { name: 'Record payment' }).click();
  await expect(pay.getByText('Payment recorded. Change to return: ₹69.00.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Bill' }).getByText('Paid', { exact: true })).toBeVisible();
  await expect(receipt).toContainText('Paid by Cash');
  await page.goto('/tables');
  await expect(page.getByRole('article', { name: `Table ${label}`, exact: true })).toContainText('Free');

  // 6. Close the shift: ₹2,000 + ₹631 in the drawer, no difference.
  await page.goto('/shift');
  await page.getByRole('button', { name: 'Close shift' }).click();
  const close = page.getByRole('form', { name: 'Close this shift' });
  await close.getByLabel('Counted cash (₹)').fill('2631');
  await close.getByRole('button', { name: 'Confirm' }).click();
  const done = page.getByRole('status').filter({ hasText: 'Shift closed' });
  await expect(done).toContainText('Expected ₹2,631.00');
  await expect(done).toContainText('Counted ₹2,631.00');
  await expect(done).toContainText('Difference ₹0.00');

  // 7. The owner reads the day.
  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: /^Reports · / })).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill(day);
  await page.getByLabel('To', { exact: true }).fill(day);
  await page.getByRole('button', { name: 'Show' }).click();
  const summary = page.getByLabel('Day summary');
  await expect(summary.getByRole('heading', { name: `Day summary · ${weekday}` })).toBeVisible();
  await expect(summary).toContainText('Net sales ₹631.00 from 1 bill');
  await expect(summary).toContainText('Top seller: Paneer Tikka (2 sold).');
  const daily = page.getByRole('table', { name: 'Daily sales' });
  await expect(daily.getByRole('row')).toHaveCount(2);
  await expect(daily).toContainText('₹631.00');
  await expect(page.getByRole('table', { name: 'Tax totals' })).toContainText('18%');
  await expect(page.getByRole('table', { name: 'Top items' })).toContainText('Fresh Lime Soda');

  await phone.close();
  await till.close();
});
