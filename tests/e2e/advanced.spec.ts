import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

async function newTable(page: import('@playwright/test').Page) {
  const label = `X${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const r = await page.request.post('/api/tables', { data: { label, seats: 2 } });
  expect(r.status()).toBe(201);
  return (await r.json()).table as { id: string; label: string };
}

test('tables screen warns about out-of-stock items and links to the menu', async ({ page }) => {
  await ownerSignIn(page);
  // Gulab Jamun is seeded out of stock.
  const alert = page.getByRole('note', { name: 'Out of stock' });
  await expect(alert).toContainText('Gulab Jamun');
  await alert.getByRole('link', { name: 'Mark items back in stock' }).click();
  await page.waitForURL(/\/menu$/);
});

test('activity screen lists who voided a bill, with a filter', async ({ page }) => {
  await ownerSignIn(page);
  const free = await newTable(page);
  const menu = await (await page.request.get('/api/menu')).json();
  const soda = menu.categories.flatMap((c: { items: { id: string; name: string }[] }) => c.items).find((i: { name: string }) => i.name === 'Fresh Lime Soda');
  expect((await page.request.post(`/api/tables/${free.id}/items`, { data: { menuItemId: soda.id } })).status()).toBe(201);
  const bill = await (await page.request.post(`/api/tables/${free.id}/bill`, { data: {} })).json();
  expect((await page.request.post(`/api/bills/${bill.bill.id}/void`, { data: { reason: 'E2E activity check' } })).status()).toBe(200);

  await page.getByRole('link', { name: 'Activity' }).click();
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  const log = page.getByRole('table', { name: 'Activity' });
  await expect(log).toContainText(`Bill ${bill.bill.invoice} voided. Reason: E2E activity check.`);
  await expect(log).toContainText('Priya (Owner)');
  await page.getByLabel('Show').selectOption({ label: 'Stock' });
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(log.or(page.getByText('Nothing recorded for these dates.'))).not.toContainText('voided');
});

test('reports show the day summary for a single day', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/reports');
  const card = page.getByLabel('Day summary');
  await expect(card.getByRole('heading', { name: /^Day summary · \w+day$/ })).toBeVisible();
  await expect(card.getByRole('listitem').first()).toBeVisible();
});

test('staff screen explains what each role can do', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/staff');
  const roles = page.getByRole('table', { name: 'Role permissions' });
  const reports = roles.getByRole('row', { name: /See reports, the day summary and the activity log/ });
  await expect(reports.getByRole('cell')).toHaveText(['See reports, the day summary and the activity log', /No$/, /No$/, /Yes$/, /Yes$/]);
});

test('new screens fit 360 px without sideways scroll', async ({ page }) => {
  await ownerSignIn(page);
  await page.setViewportSize({ width: 360, height: 740 });
  for (const path of ['/activity', '/reports', '/staff', '/tables']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});

test('a change whose answer was lost is sent again once, without saving twice', async ({ page }) => {
  await ownerSignIn(page);
  const free = await newTable(page);
  let dropped = 0;
  // The first answer to "add item" is lost on the way back, as on a weak connection.
  await page.route(`**/api/tables/${free.id}/items`, async (route) => {
    const res = await route.fetch();
    if (dropped++ === 0) return route.abort('connectionreset');
    return route.fulfill({ response: res });
  });
  await page.goto(`/tables/${free.id}`);
  await page.getByRole('button', { name: /Fresh Lime Soda/ }).first().click();
  // The page sends the same change again; the server answers it from the first try.
  await expect.poll(() => dropped).toBe(2);
  const o = await (await page.request.get(`/api/tables/${free.id}/order`)).json();
  expect((o.order?.items ?? []).reduce((n: number, l: { qty: number }) => n + l.qty, 0)).toBe(1);
  await expect(page.getByText('Could not reach TableOS')).toHaveCount(0);
});
