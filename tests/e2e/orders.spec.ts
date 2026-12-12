import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();

async function newTable(page: import('@playwright/test').Page) {
  const label = `W${tag()}`;
  const r = await page.request.post('/api/tables', { data: { label, seats: 4 } });
  expect(r.status()).toBe(201);
  return label;
}

test('order with a variant, add-on and note; send; cancel a sent item with a reason', async ({ page }) => {
  await ownerSignIn(page);
  const label = await newTable(page);
  await page.goto('/tables');
  await page.getByRole('link', { name: `Open table ${label}` }).click();
  await expect(page.getByRole('heading', { name: `${label} · Order` })).toBeVisible();

  const menu = page.getByRole('region', { name: 'Menu' });
  await expect(menu.getByRole('button', { name: /Gulab Jamun/ })).toBeDisabled();
  await menu.getByRole('button', { name: /Dal Makhani/ }).click();
  const dlg = page.getByRole('dialog', { name: 'Dal Makhani' });
  await dlg.getByRole('button', { name: /^Add 1/ }).click();
  await expect(dlg.getByText('Choose a variant for Dal Makhani.')).toBeVisible();
  await dlg.getByLabel(/Full/).check();
  await dlg.getByLabel('Note (optional)').fill('less oil');
  await dlg.getByRole('button', { name: 'Add 1 · ₹300.00' }).click();
  await expect(dlg).toBeHidden();

  await menu.getByRole('button', { name: /Butter Naan/ }).click();
  await page.getByRole('dialog', { name: 'Butter Naan' }).getByLabel(/Extra butter/).check();
  await page.getByRole('dialog', { name: 'Butter Naan' }).getByRole('button', { name: 'One more' }).click();
  await page.getByRole('dialog', { name: 'Butter Naan' }).getByRole('button', { name: 'Add 2 · ₹150.00' }).click();

  const panel = page.getByRole('complementary', { name: 'Order panel' });
  await expect(panel).toContainText('Dal Makhani (Full)');
  await expect(panel).toContainText('Note: less oil');
  await expect(panel).toContainText('Butter Naan + Extra butter');
  await expect(panel).toContainText('₹450.00');
  await page.keyboard.press('F2');
  await expect(panel.getByText(/Sent to kitchen\. KOT #\d+\./)).toBeVisible();
  await expect(panel.getByRole('button', { name: /Send to kitchen/ })).toBeDisabled();

  await panel.getByRole('button', { name: 'Cancel item' }).first().click();
  await panel.getByRole('button', { name: 'Cancel item' }).first().click();
  await expect(panel.getByText('Enter a reason to cancel a sent item.').first()).toBeVisible();
  await panel.getByLabel('Reason to cancel Dal Makhani').fill('Customer left');
  await panel.getByRole('button', { name: 'Cancel item' }).first().click();
  await expect(panel).toContainText('Dal Makhani cancelled. A cancel ticket was sent to the kitchen. Reason: Customer left');
  await expect(panel).toContainText('₹150.00');
});

test('move an order to a free table from the order screen', async ({ page }) => {
  await ownerSignIn(page);
  const a = await newTable(page);
  const b = await newTable(page);
  await page.goto('/tables');
  await page.getByRole('link', { name: `Open table ${a}` }).click();
  await page.getByRole('region', { name: 'Menu' }).getByRole('button', { name: /Paneer Tikka/ }).click();
  await page.getByRole('button', { name: 'Move table' }).click();
  const dlg = page.getByRole('dialog', { name: `Move ${a} to a free table` });
  await dlg.getByLabel('Free table').selectOption({ label: b });
  await dlg.getByRole('button', { name: 'Move' }).click();
  await expect(page.getByRole('heading', { name: `${b} · Order` })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Order panel' })).toContainText('Paneer Tikka');
  await page.getByRole('link', { name: 'Tables' }).first().click();
  await expect(page.getByRole('article', { name: `Table ${a}`, exact: true })).toContainText('Free');
  await expect(page.getByRole('article', { name: `Table ${b}`, exact: true })).toContainText('Occupied');
});
