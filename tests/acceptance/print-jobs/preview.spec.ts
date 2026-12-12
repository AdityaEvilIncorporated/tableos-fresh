import { test, expect } from '@playwright/test';
import { uiSignIn, owner, newTable, addItem, send } from '../fixtures/api.ts';

// ReceiptPreview observed through a print job's preview on /prints.
test('print job preview exposes "80 mm print preview" with the job lines', async ({ page }) => {
  const o = await owner();
  try {
    const t = await newTable(o);
    expect((await addItem(o, t.id, 'Paneer Tikka', { qty: 2 })).status).toBeLessThan(300);
    expect((await send(o, t.id)).status).toBeLessThan(300);
  } finally { await o.dispose(); }
  await uiSignIn(page, '9999');
  await page.goto('/prints');
  const preview = page.getByLabel('80 mm print preview').first();
  await expect(preview).toBeVisible({ timeout: 15000 });
  await expect(preview).toContainText('KOT #');
  expect((await preview.boundingBox())!.width).toBeGreaterThan(200);
});
