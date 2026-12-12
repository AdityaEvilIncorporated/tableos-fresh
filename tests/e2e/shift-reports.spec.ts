import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

test('open a shift, close it against counted cash, then read the reports', async ({ page }) => {
  await ownerSignIn(page);
  await page.request.post('/api/shifts/close', { data: { countedCash: 0 } });
  await page.goto('/shift');
  const open = page.getByRole('form', { name: 'Open shift' });
  await open.getByLabel('Opening cash (₹)').fill('2,000');
  await open.getByRole('button', { name: 'Open shift' }).click();
  await expect(page.getByText(/Priya · started/)).toBeVisible();
  const expected = (await (await page.request.get('/api/shifts/current')).json()).shift.expected as number;
  expect(expected).toBe(200000);

  await page.getByRole('button', { name: 'Close shift' }).click();
  const close = page.getByRole('form', { name: 'Close this shift' });
  await close.getByLabel('Counted cash (₹)').fill('1990');
  await expect(close.getByText('Difference: −₹10.00 (short).', { exact: false })).toBeVisible();
  await close.getByRole('button', { name: 'Confirm' }).click();
  const done = page.getByRole('status').filter({ hasText: 'Shift closed' });
  await expect(done).toContainText('Expected ₹2,000.00');
  await expect(done).toContainText('Counted ₹1,990.00');
  await expect(done).toContainText('Difference −₹10.00');
  await expect(page.getByRole('form', { name: 'Open shift' })).toBeVisible();

  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: /^Reports · / })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Daily sales' })).toBeVisible();
  await page.getByLabel('From', { exact: true }).fill('2026-10-01');
  await page.getByLabel('To', { exact: true }).fill('2026-10-03');
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(page.getByRole('table', { name: 'Daily sales' }).getByRole('row')).toHaveCount(4);
});
