import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

test('POS shell renders nav, status bar and design tokens', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));

  await ownerSignIn(page);
  await expect(page).toHaveTitle('TableOS');
  const nav = page.getByRole('navigation', { name: 'Main' });
  await expect(nav.getByRole('link', { name: /Tables/ })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('status')).toContainText('All changes synced');

  const font = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(font).toContain('Public Sans');
  const primary = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toLowerCase(),
  );
  expect(primary).toBe('#0b6b5d');
  expect(errors).toEqual([]);
});

test('no sideways scroll at 360 px', async ({ page }) => {
  await ownerSignIn(page);
  await page.setViewportSize({ width: 360, height: 740 });
  const t1 = ((await (await page.request.get('/api/tables')).json()).tables as { id: string; label: string }[]).find((t) => t.label === 'T1')!;
  // Waiter screens (tables, order, QR orders) and the QR page.
  for (const path of ['/', '/tables', `/tables/${t1.id}`, '/qr-orders', '/order/DEMO-T1', '/restaurants']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});

test('keyboard: nav links are reachable with Tab and show a focus ring', async ({ page }) => {
  await ownerSignIn(page);
  await page.keyboard.press('Tab');
  const outline = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    return { tag: el.tagName, style: getComputedStyle(el).outlineStyle };
  });
  expect(outline.tag).toBe('A');
  expect(outline.style).toBe('solid');
});
