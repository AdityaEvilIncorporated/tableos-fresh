import { test, expect } from '@playwright/test';
import { startDemoHub } from '../fixtures/hub.ts';

// Browser journeys against the Windows app's local server: the billing PC's window and a waiter's phone.
test('billing PC takes an order offline-capable; a phone pairs with the code and signs in by PIN', async ({ browser }) => {
  const h = await startDemoHub();
  try {
    const pc = await browser.newContext({ baseURL: h.url, extraHTTPHeaders: { 'x-tableos-local-key': h.localKey } });
    const page = await pc.newPage();
    await page.goto('/tables');
    const pin = page.getByRole('dialog', { name: 'Switch user' });
    await pin.getByLabel('Enter your 4-digit PIN').fill('1111');
    await expect(page.getByRole('status')).toContainText('Arjun (Cashier)');
    await expect(page.getByRole('status')).toContainText(`code ${h.pairingCode}`);
    await expect(page.getByRole('status')).toContainText(/All changes synced|Syncing \d+ changes?…/);

    const free = page.getByRole('article').filter({ hasText: 'Free' }).last();
    const label = (await free.getAttribute('aria-label'))!.replace('Table ', '');
    await free.getByRole('link', { name: `Open table ${label}` }).click();
    await page.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Paneer Tikka/ }).click();
    await page.getByRole('button', { name: /Send to kitchen/ }).click();
    await expect(page.getByText(/Sent to kitchen\. KOT #\d+\./)).toBeVisible();

    await page.goto('/menu');
    await expect(page.getByText('Menu changes are made in the browser POS while online.')).toBeVisible();
    await pc.close();

    const phone = await browser.newContext({ baseURL: h.url, viewport: { width: 390, height: 800 } });
    const p = await phone.newPage();
    await p.goto('/tables');
    await expect(p).toHaveURL(/\/pair$/);
    await p.getByLabel('Pairing code').fill(h.pairingCode === '000000' ? '111111' : '000000');
    await p.getByRole('button', { name: 'Pair' }).click();
    await expect(p.getByText('That pairing code is not correct. Check the code on the billing PC.')).toBeVisible();
    await p.getByLabel('Pairing code').fill(h.pairingCode);
    await p.getByRole('button', { name: 'Pair' }).click();
    await p.getByRole('dialog', { name: 'Switch user' }).getByLabel('Enter your 4-digit PIN').fill('3333');
    await expect(p.getByRole('status')).toContainText('Ravi (Waiter)');
    await phone.close();
  } finally {
    await h.stop();
  }
});

// Brief journeys 3, 4 and 6 on the Windows app's own window: order, bill and cash payment, shift close.
test('billing PC: send to kitchen, bill, record a cash payment and close the shift', async ({ browser }) => {
  const h = await startDemoHub();
  try {
    const pc = await browser.newContext({ baseURL: h.url, extraHTTPHeaders: { 'x-tableos-local-key': h.localKey } });
    const page = await pc.newPage();
    await page.goto('/shift');
    await page.getByRole('dialog', { name: 'Switch user' }).getByLabel('Enter your 4-digit PIN').fill('1111');
    await expect(page.getByRole('status')).toContainText('Arjun (Cashier)');
    const open = page.getByRole('form', { name: 'Open shift' });
    await expect(open.or(page.getByRole('button', { name: 'Close shift' }))).toBeVisible();
    if (await open.isVisible()) {
      await open.getByLabel('Opening cash (₹)').fill('1000');
      await open.getByRole('button', { name: 'Open shift' }).click();
      await expect(page.getByRole('button', { name: 'Close shift' })).toBeVisible();
    }

    await page.goto('/tables');
    const free = page.getByRole('article').filter({ hasText: 'Free' }).last();
    const label = (await free.getAttribute('aria-label'))!.replace('Table ', '');
    await free.getByRole('link', { name: `Open table ${label}` }).click();
    await page.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Paneer Tikka/ }).click();
    await page.getByRole('button', { name: /Send to kitchen/ }).click();
    await expect(page.getByText(/Sent to kitchen\. KOT #\d+\./)).toBeVisible();

    await page.getByRole('button', { name: /^Bill/ }).click();
    await page.getByRole('dialog', { name: `Bill table ${label}` }).getByRole('button', { name: 'Issue bill' }).click();
    await expect(page.getByRole('heading', { name: /^Bill DEMO\/\d{4}\/\d{6}$/ })).toBeVisible();
    const pay = page.getByRole('complementary', { name: 'Payment panel' });
    await pay.getByRole('tab', { name: 'Cash' }).click();
    await pay.getByRole('button', { name: 'Record payment' }).click();
    await expect(pay.getByText(/Payment recorded/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Bill' }).getByText('Paid', { exact: true })).toBeVisible();

    await page.goto('/shift');
    await page.getByRole('button', { name: 'Close shift' }).click();
    const close = page.getByRole('form', { name: 'Close this shift' });
    await close.getByLabel('Counted cash (₹)').fill('1263');
    await close.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Shift closed' })).toBeVisible();
    await pc.close();
  } finally {
    await h.stop();
  }
});
