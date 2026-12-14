import { expect, test } from '@playwright/test';
import { ownerSignIn } from './helpers.ts';

const tag = () => Math.random().toString(36).slice(2, 6).toUpperCase();

test('printer settings: validation, test print and a reprint from the Prints screen', async ({ page }) => {
  await ownerSignIn(page);
  await page.goto('/settings/printer');
  const form = page.getByRole('form', { name: 'Printer settings' });
  await form.getByLabel('Network').check();
  await expect(form.getByText("Network printing works only from the TableOS Windows app on the outlet's network.")).toBeVisible();
  await form.getByLabel('IP address').fill('300.1.1.1');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Enter an IPv4 address like 192.168.1.50.').first()).toBeVisible();
  await form.getByLabel('IP address').fill('192.168.1.50');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Printer settings saved')).toBeVisible();
  await page.goto('/prints');
  await expect(page.getByRole('status')).toContainText('Printer: Network 192.168.1.50:9100');
  await page.goto('/settings/printer');
  await form.getByLabel('Virtual').check();
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(form.getByText('Printer settings saved')).toBeVisible();
  await page.goto('/tables');
  await expect(page.getByRole('status')).toContainText('Printer: Virtual');
  await page.goto('/settings/printer');
  await form.getByRole('button', { name: 'Test print' }).click();
  await expect(page.getByRole('figure', { name: '80 mm print preview' })).toContainText('TEST PRINT');
  await expect(form.getByText(/Last successful test print/)).toBeVisible();

  const label = `K${tag()}`;
  const t = (await (await page.request.post('/api/tables', { data: { label } })).json()).table;
  const menu = await (await page.request.get('/api/menu')).json();
  const tikka = menu.categories.flatMap((c: { items: { id: string; name: string }[] }) => c.items).find((i: { name: string }) => i.name === 'Paneer Tikka');
  await page.request.post(`/api/tables/${t.id}/items`, { data: { menuItemId: tikka.id, qty: 2 } });
  await page.request.post(`/api/tables/${t.id}/send`, { data: {} });

  await page.goto('/prints');
  const job = page.getByRole('article', { name: new RegExp(`Print KOT #\\d+ · Table ${label}$`) });
  await expect(job).toContainText('Printed');
  // The newest job opens by itself once the list has loaded: open it only if it is still closed.
  const toggle = job.getByRole('button', { name: /preview$/i });
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(job.getByRole('figure', { name: '80 mm print preview' })).toContainText('2 x Paneer Tikka');
  await job.getByRole('button', { name: 'Reprint' }).click();
  await expect(page.getByText('Reprint sent')).toBeVisible();
  const reprint = page.getByRole('article', { name: new RegExp(`Print KOT #\\d+ · Table ${label}$`) }).filter({ hasText: 'Reprint' });
  await expect(reprint.getByRole('figure', { name: '80 mm print preview' })).toContainText('*** REPRINT ***');
});
