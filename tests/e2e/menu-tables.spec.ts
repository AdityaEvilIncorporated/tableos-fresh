import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();

test('owner adds a category and an item with variants and an add-on', async ({ page }) => {
  await ownerSignIn(page);
  await page.getByRole('link', { name: 'Menu' }).click();
  await expect(page.getByRole('heading', { name: 'Menu', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Starters' })).toContainText('Paneer Tikka');

  const cat = `Soups ${tag()}`;
  await page.getByRole('button', { name: 'Add category' }).click();
  await page.getByLabel('Category name').fill(cat);
  await page.getByRole('button', { name: 'Save category' }).click();
  await expect(page.getByText(`${cat} added.`)).toBeVisible();

  await page.getByRole('button', { name: 'Add item' }).click();
  const form = page.getByRole('form', { name: 'Add item' });
  await form.getByLabel('Item name').fill('Tomato Soup');
  await form.getByLabel('Category').selectOption({ label: cat });
  await form.getByRole('button', { name: 'Add item' }).click();
  await expect(form.getByText('Enter a price like 250 or 250.50.')).toBeVisible();

  await form.getByRole('button', { name: 'Add variant' }).click();
  await form.getByLabel('Variants 1 name').fill('Small');
  await form.getByLabel('Price (₹)').nth(1).fill('90');
  await form.getByRole('button', { name: 'Add variant' }).click();
  await form.getByLabel('Variants 2 name').fill('Large');
  await form.getByLabel('Price (₹)').nth(2).fill('120.50');
  await form.getByRole('button', { name: 'Add add-on' }).click();
  await form.getByLabel('Add-ons 1 name').fill('Croutons');
  await form.getByLabel('Price (₹)').nth(3).fill('20');
  await form.getByRole('button', { name: 'Add item' }).click();

  await expect(page.getByText('Tomato Soup added.')).toBeVisible();
  const section = page.getByRole('region', { name: cat });
  await expect(section).toContainText('Small ₹90.00 / Large ₹120.50');
  await expect(section).toContainText('Croutons +₹20.00');
});

test('waiter marks an item out of stock but sees no menu editing', async ({ page }) => {
  await ownerSignIn(page);
  const dialog = page.getByRole('dialog', { name: 'Switch user' });
  await expect(async () => {
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible({ timeout: 1000 });
  }).toPass();
  await dialog.getByLabel('Enter your 4-digit PIN').fill('3333');
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.getByRole('link', { name: 'Menu' }).click();
  await expect(page.getByRole('button', { name: 'Import CSV' })).toHaveCount(0);
  // Seeded out of stock: bring it back, then mark it out again.
  await page.getByRole('button', { name: 'Mark Gulab Jamun in stock' }).click();
  await expect(page.getByText('Gulab Jamun marked in stock.')).toBeVisible();
  await page.getByRole('button', { name: 'Mark Gulab Jamun out of stock' }).click();
  await expect(page.getByText('Gulab Jamun marked out of stock.')).toBeVisible();
});

test('CSV import shows every row error and imports nothing', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/menu');
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const csv = 'category,item,variant,price,gst_rate,addons\nTmp,A,,abc,5,\nTmp,B,,10,7,\n';
  await page.locator('input[type=file]').setInputFiles({ name: 'menu.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('2 problems need fixing.');
  await expect(alert).toContainText('Row 2: price must be a number like 250 or 250.50.');
  await expect(alert).toContainText('Row 3: gst_rate must be 0, 5, 12 or 18.');
  await expect(page.getByRole('region', { name: 'Tmp' })).toHaveCount(0);
});

test('owner adds and renames a table; the code stays and duplicates are refused', async ({ page }) => {
  await ownerSignIn(page);
  await expect(page.getByRole('article', { name: 'Table T1', exact: true })).toContainText('DEMO-T1');
  const label = `E${tag()}`;
  await page.getByRole('button', { name: 'Add table' }).click();
  await page.getByLabel('Table label').fill('t1');
  await page.getByRole('form', { name: 'Add table' }).getByRole('button', { name: 'Add table' }).click();
  await expect(page.getByText('A table named T1 already exists.')).toBeVisible();
  await page.getByLabel('Table label').fill(label);
  await page.getByLabel('Seats').fill('6');
  await page.getByRole('form', { name: 'Add table' }).getByRole('button', { name: 'Add table' }).click();
  await expect(page.getByText(`Table ${label} added.`)).toBeVisible();
  const card = page.getByRole('article', { name: `Table ${label}` });
  await expect(card).toContainText(`DEMO-${label}`);
  await expect(card).toContainText('6 seats');
  await expect(card).toContainText('Free');

  await page.getByRole('button', { name: 'Manage tables' }).click();
  await card.getByRole('button', { name: `Edit table ${label}` }).click();
  const renamed = `F${tag()}`;
  await page.getByLabel('Table label').fill(renamed);
  await page.getByRole('button', { name: 'Save table' }).click();
  const again = page.getByRole('article', { name: `Table ${renamed}` });
  await expect(again).toContainText(`DEMO-${label}`);

  await again.getByRole('button', { name: `Delete table ${renamed}` }).click();
  await again.getByRole('button', { name: `Confirm delete table ${renamed}` }).click();
  await expect(page.getByText(`Table ${renamed} deleted.`)).toBeVisible();
  await expect(again).toHaveCount(0);
});

test('journey 2: a valid CSV imports and the menu shows the new items', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/menu');
  const cat = `Imported ${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const csv = `category,item,variant,price,gst_rate,addons\n${cat},Masala Chai,,30,5,\n${cat},Lassi,Sweet,60,5,\n${cat},Lassi,Salted,55,5,\n`;
  await page.locator('input[type=file]').setInputFiles({ name: 'menu.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('Menu imported: 1 categories, 2 items.')).toBeVisible();
  const region = page.getByRole('region', { name: cat });
  await expect(region).toContainText('Masala Chai');
  await expect(region).toContainText('Lassi');
});
