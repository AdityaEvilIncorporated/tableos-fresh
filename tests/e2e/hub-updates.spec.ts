import { expect, test } from '@playwright/test';
import { adminSignIn, axeViolations as axe, sidewaysScroll as sideways } from './helpers.ts';

/** Control center: staged rollout of Windows app updates (Wave 0 task 0.6), at 360 px and desktop. */

test('super admin starts a rollout, raises it, pauses it and puts a restaurant early', async ({ page }) => {
  const version = `8.${Math.floor(Math.random() * 900) + 100}.0`;
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  try {
    for (const width of [360, 1366]) {
      await page.setViewportSize({ width, height: width < 500 ? 740 : 900 });
      await page.goto('/admin/updates');
      await expect(page.getByRole('heading', { name: 'Windows app updates' })).toBeVisible();
      expect(await sideways(page), `updates at ${width}`).toBeLessThanOrEqual(0);
      expect(await axe(page), `updates at ${width}`).toEqual([]);
    }
    const rollouts = page.getByRole('region', { name: 'Rollouts' });
    await rollouts.getByText('Start a rollout').click();
    await rollouts.getByLabel('Version').fill('soon');
    await rollouts.getByRole('button', { name: 'Save rollout' }).click();
    await expect(rollouts).toContainText('Write the version as released, for example 1.1.0.');
    await rollouts.getByLabel('Version').fill(version);
    await rollouts.getByLabel('Offer it to').selectOption('10');
    expect(await axe(page), 'rollout form').toEqual([]);
    await rollouts.getByRole('button', { name: 'Save rollout' }).click();
    await expect(page.getByText(`Version ${version} is offered to 10% of restaurants.`)).toBeVisible();
    await expect(rollouts.getByRole('row', { name: new RegExp(version.replace(/\./g, '\\.')) })).toContainText('10%');

    await rollouts.getByRole('button', { name: `Change ${version}` }).click();
    await rollouts.getByLabel('State').selectOption('paused');
    await rollouts.getByRole('button', { name: 'Save rollout' }).click();
    await expect(page.getByText(`Version ${version} is paused.`)).toBeVisible();
    await expect(rollouts.getByRole('row', { name: new RegExp(version.replace(/\./g, '\\.')) })).toContainText('Paused');

    const rings = page.getByRole('region', { name: 'Early and held restaurants' });
    await rings.getByLabel('Restaurant').selectOption({ label: 'Demo Dhaba' });
    await rings.getByRole('button', { name: 'Save' }).click();
    await expect(rings).toContainText('Write why, in 3 to 500 characters.');
    await rings.getByLabel('Why').fill('Pilot restaurant');
    await rings.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('This restaurant now gets updates early.')).toBeVisible();
    await expect(rings).toContainText('Pilot restaurant');
    await rings.getByRole('button', { name: 'Back to normal Demo Dhaba' }).click();
    await expect(page.getByText('This restaurant gets updates in the normal order.')).toBeVisible();

    await rollouts.getByRole('button', { name: `Remove ${version}` }).click();
    await expect(page.getByText('Rollout removed.')).toBeVisible();
  } finally {
    await page.request.delete(`/api/admin/hub-updates/${version}`).catch(() => {});
  }
});

test('other admins see rollouts but cannot change them', async ({ page }) => {
  await adminSignIn(page);
  await page.goto('/admin/updates');
  await expect(page.getByRole('heading', { name: 'Windows app updates' })).toBeVisible();
  await expect(page.getByText('Start a rollout')).toHaveCount(0);
  expect((await page.request.put('/api/admin/hub-updates/8.0.1', { data: { percent: 10, paused: false } })).status()).toBe(403);
});
