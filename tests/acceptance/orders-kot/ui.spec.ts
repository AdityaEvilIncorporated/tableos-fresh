import { test, expect } from '@playwright/test';
import { uiSignIn, owner, newTable } from '../fixtures/api.ts';

test('Tables -> table -> Paneer Tikka -> Send to kitchen, and offline banner', async ({ page, context }) => {
  const o = await owner();
  const t = await newTable(o);
  await o.dispose();
  await uiSignIn(page, '3333');
  await page.goto('/tables');
  await page.getByText(t.label, { exact: true }).first().click();
  await page.getByText('Paneer Tikka').first().click();
  await page.getByRole('button', { name: 'Send to kitchen' }).click();
  await expect(page.getByText('Sent to kitchen')).toBeVisible();

  await page.getByText('Paneer Tikka').first().click();
  await context.setOffline(true);
  try {
    await expect(page.getByText('No internet connection. Saving is paused until you are back online.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send to kitchen' })).toBeDisabled();
  } finally { await context.setOffline(false); }
});
