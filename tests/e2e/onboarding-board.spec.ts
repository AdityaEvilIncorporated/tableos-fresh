import { expect, test } from '@playwright/test';
import { adminSignIn, axeViolations as axe, sidewaysScroll as sideways } from './helpers.ts';

const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

for (const width of [1366, 360]) {
  test(`onboarding board shows time per stage, marks a restaurant blocked and gives the welcome kit (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
    const c = letters(4);
    const r = await page.request.post('/api/admin/restaurants', { data: { name: `Board ${c} Cafe`, ownerEmail: `boarde2e-${c.toLowerCase()}@example.test`, city: 'Pune', planId: 'growth', outletCode: c } });
    expect(r.status()).toBe(201);
    await page.goto('/restaurants');
    await page.getByRole('navigation', { name: 'Control center' }).getByRole('link', { name: 'Onboarding board' }).click();
    await expect(page.getByRole('heading', { name: 'Onboarding board' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Onboarding summary' })).toContainText('In onboarding');
    const card = page.getByRole('article', { name: `Board ${c} Cafe (${c})` });
    await expect(card).toContainText('In this stage');
    await expect(card.getByRole('link', { name: 'Welcome kit (PDF)' })).toBeVisible();
    await card.getByRole('button', { name: 'Mark blocked' }).click();
    await card.getByLabel('What is blocking it').fill('Waiting for the menu photo');
    expect(await axe(page), `board with the block form at ${width} px`).toEqual([]);
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Marked blocked.')).toBeVisible();
    await expect(card).toContainText('Waiting for the menu photo');
    await card.getByRole('button', { name: 'Unblock' }).click();
    await expect(page.getByText('No longer blocked.')).toBeVisible();
    const href = await card.getByRole('link', { name: 'Welcome kit (PDF)' }).getAttribute('href');
    const pdf = await page.request.get(href!);
    expect(pdf.headers()['content-type']).toBe('application/pdf');
  });
}
