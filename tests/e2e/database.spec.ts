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

test('restaurant data: make an export, archive and restore, at desktop and 360 px', async ({ page }) => {
  await signInAdmin(page);
  const c = Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[^A-Z]/g, 'Q');
  const rd = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
  const r = await page.request.post('/api/admin/restaurants', {
    data: { name: `Data ${c} Cafe`, address: '5 Park Street, Kolkata 700016', gstin: `19${c}A${rd(4)}F1Z${rd(1)}`, fssai: rd(14), ownerEmail: `data-${c.toLowerCase()}${rd(3)}@example.test`, outletCode: c },
  });
  expect(r.status(), await r.text()).toBe(201);
  const id = (await r.json()).restaurant.id as string;
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.goto(`/restaurants/${id}`);
  const data = page.getByRole('region', { name: 'Restaurant data' });
  await data.getByRole('button', { name: 'Make export' }).click();
  await expect(data.getByRole('status')).toContainText('Export ready');
  await expect(data.getByRole('link', { name: 'Download' })).toBeVisible();
  await data.getByRole('button', { name: 'Archive' }).click();
  await data.getByRole('button', { name: 'Yes, archive' }).click();
  await expect(data).toContainText('Archived');
  await expect(page.getByRole('region', { name: 'Status' })).toHaveCount(0);
  await checkPage(page, `/restaurants/${id}`, 1366);
  await checkPage(page, `/restaurants/${id}`, 360);
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.goto(`/restaurants/${id}`);
  await page.getByRole('region', { name: 'Restaurant data' }).getByRole('button', { name: 'Restore to active' }).click();
  await expect(page.getByRole('region', { name: 'Restaurant data' }).getByRole('status')).toContainText('restored to active');
  await page.getByRole('region', { name: 'Restaurant data' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('region', { name: 'Restaurant data' })).toContainText('removed for good after 30 days');
});

test('import a restaurant form on Backups at 360 px', async ({ page }) => {
  await signInAdmin(page);
  await checkPage(page, '/admin/backups', 360);
  const imp = page.getByRole('region', { name: 'Import a restaurant' });
  await expect(imp.getByLabel('New outlet code(s), comma separated')).toBeVisible();
  await imp.getByRole('button', { name: 'Import' }).click();
  await expect(imp).toContainText('Choose the export zip to upload.');
});

test('DB health: connections, Windows apps, conflicts and data checks, at desktop and 360 px', async ({ page }) => {
  await signInAdmin(page);
  await page.getByRole('link', { name: 'DB health' }).click();
  await expect(page.getByRole('heading', { name: 'Database health' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Connections' })).toContainText('in use');
  await expect(page.getByRole('region', { name: 'Largest tables' })).toContainText('bills');
  await expect(page.getByRole('region', { name: 'Windows apps summary' })).toContainText('connected');
  await checkPage(page, '/admin/health', 1366);
  await checkPage(page, '/admin/health', 360);

  // Data checks on a restaurant page.
  const c = Math.random().toString(36).slice(2, 6).toUpperCase().replace(/[^A-Z]/g, 'Q');
  const rd = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
  const r = await page.request.post('/api/admin/restaurants', {
    data: { name: `Check ${c} Cafe`, address: '5 Park Street, Kolkata 700016', gstin: `19${c}A${rd(4)}F1Z${rd(1)}`, fssai: rd(14), ownerEmail: `check-${c.toLowerCase()}${rd(3)}@example.test`, outletCode: c },
  });
  expect(r.status(), await r.text()).toBe(201);
  const id = (await r.json()).restaurant.id as string;
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.goto(`/restaurants/${id}`);
  const checks = page.getByRole('region', { name: 'Data checks' });
  await checks.getByRole('button', { name: 'Check data' }).click();
  await expect(checks).toContainText('No problems found.');
  await expect(checks).toContainText('Invoice numbers have no gaps');
  await checkPage(page, `/restaurants/${id}`, 360);
});
