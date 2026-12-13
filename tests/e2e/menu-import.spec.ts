import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const tag = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

test('fast import from a typed list at 360 px: problems block saving until fixed', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await ownerSignIn(page);
  await page.goto('/menu');
  await page.getByRole('button', { name: 'Fast import' }).click();
  const form = page.getByRole('form', { name: 'Fast import' });
  await form.getByLabel('A typed list').check();
  const cat = `Chaat ${tag()}`;
  await form.getByLabel('Menu list').fill(`${cat}\nPani Puri ₹60\nDahi Bhalla (Half ₹70 / Full ₹120)\nPapdi Chaat`);
  await form.getByRole('button', { name: 'Read menu' }).click();

  const review = page.getByRole('region', { name: 'Check the menu' });
  await expect(review).toContainText('4 rows, 1 to fix, 4 to check');
  await expect(review).toContainText('Add a price.');
  await expect(review.getByRole('button', { name: 'Save menu' })).toBeDisabled();
  expect(await axe(page), 'review screen at 360 px').toEqual([]);
  expect(await sideways(page), 'review screen scrolls sideways at 360 px').toBeLessThanOrEqual(0);

  await review.getByLabel('Price, row 4').fill('80');
  await review.getByLabel('GST, row 1').selectOption('12');
  await expect(review).toContainText('4 rows, 3 to check');
  await review.getByRole('button', { name: 'Save menu' }).click();
  await expect(page.getByText('Menu imported: 1 categories, 3 items.')).toBeVisible();
  await expect(page.getByRole('region', { name: cat })).toContainText('Dahi Bhalla');
});

test('fast import from a file with other column names: columns are matched and can be changed', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/menu');
  await page.getByRole('button', { name: 'Fast import' }).click();
  const cat = `Rolls ${tag()}`;
  const csv = `Dish,Rate,Section,Notes\nPaneer Roll,140,${cat},spicy\nEgg Roll,90,${cat},\n`;
  await page.getByLabel('Menu file').setInputFiles({ name: 'menu.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Read menu' }).click();
  const review = page.getByRole('region', { name: 'Check the menu' });
  await expect(review.getByLabel('Item', { exact: true })).toHaveValue('0');
  await expect(review.getByLabel('Price', { exact: true })).toHaveValue('1');
  await expect(review.getByLabel('Category', { exact: true })).toHaveValue('2');
  await review.getByLabel('Variant', { exact: true }).selectOption({ label: 'Notes' });
  await expect(review.getByLabel('Variant, row 1')).toHaveValue('spicy');
  await review.getByLabel('Variant', { exact: true }).selectOption({ label: '(none)' });
  await expect(review.getByLabel('Variant, row 1')).toHaveValue('');
  expect(await axe(page), 'review screen with column matching').toEqual([]);
  await review.getByRole('button', { name: 'Save menu' }).click();
  await expect(page.getByText('Menu imported: 1 categories, 2 items.')).toBeVisible();
});

test('photo import needs "I checked every row" and flags a likely price typo', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'X-TableOS-Fake-Extract': '1' });
  await ownerSignIn(page);
  await page.goto('/menu');
  await page.getByRole('button', { name: 'Fast import' }).click();
  await page.getByLabel('A photo or PDF').check();
  await page.getByLabel('Photo or PDF of the menu').setInputFiles({ name: 'menu.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]) });
  await page.getByRole('button', { name: 'Read menu' }).click();
  const review = page.getByRole('region', { name: 'Check the menu' });
  await expect(review.getByRole('alert').filter({ hasText: 'These items were read from a photo. Check every name and price before saving.' })).toBeVisible();
  await expect(review).toContainText('Much higher than other items in Main Course');
  const save = review.getByRole('button', { name: 'Save menu' });
  await expect(save).toBeDisabled();
  // The fake rows reuse names already on the demo menu, so give the categories new names to keep this test repeatable.
  const suffix = tag();
  for (let i = 1; i <= 7; i++) await review.getByLabel(`Category, row ${i}`).fill(`Photo ${i <= 3 ? 'First' : 'Second'} ${suffix}`);
  await review.getByLabel('Price, row 4').fill('260');
  await expect(save).toBeDisabled();
  await review.getByLabel('I checked every row').check();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText('Menu imported: 2 categories, 6 items.')).toBeVisible();
});
