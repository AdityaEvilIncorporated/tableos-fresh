import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

export async function signInAdmin(page: Page, email = 'admin@tableos.test', password = 'demo-admin-pass') {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}

export async function checkPage(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width < 500 ? 740 : 800 });
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await sideways(page), `${path} at ${width} px scrolls sideways`).toBeLessThanOrEqual(0);
  expect(await axe(page), `${path} at ${width} px`).toEqual([]);
}

async function sql(q: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query(q);
  } finally {
    await c.end();
  }
}

test('backups page shows the last export, the check results and alerts, at desktop and 360 px', async ({ page }) => {
  await sql(`INSERT INTO backup_runs(kind, status, finished_at, size_bytes, location, checks)
             VALUES ('export', 'ok', now(), 5242880, 'gs://example-tableos-backups/daily/app-20261213T2230.sql.gz', '[]'),
                    ('verify', 'failed', now(), NULL, '', '[{"name":"Invoice counters","ok":false,"detail":"1 outlet/year counters are behind their highest invoice."}]')`);
  await signInAdmin(page);
  await page.getByRole('link', { name: 'Backups' }).click();
  await expect(page.getByRole('heading', { name: 'Backups' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Off-site export' })).toContainText('5.0 MB');
  await expect(page.getByRole('region', { name: 'Backup check' })).toContainText('Invoice counters');
  await expect(page.getByRole('alert').filter({ hasText: 'The last backup check failed' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Recent backup runs' })).toContainText('Off-site export');
  await checkPage(page, '/admin/backups', 1366);
  await checkPage(page, '/admin/backups', 360);
});
