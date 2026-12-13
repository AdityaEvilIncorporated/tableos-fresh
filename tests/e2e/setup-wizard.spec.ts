import { expect, test, type Browser, type Page } from '@playwright/test';
import { adminSignIn, axeViolations as axe, ownerSignIn, sidewaysScroll as sideways } from './helpers.ts';

const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');

/** A new restaurant from the control center, with its owner signed in at a till in a fresh browser context. */
async function newOwner(page: Page, browser: Browser, width: number) {
  await adminSignIn(page, 'admin@tableos.test', 'demo-admin-pass');
  const c = letters(4);
  const email = `setup-${c.toLowerCase()}@example.test`;
  const r = await page.request.post('/api/admin/restaurants', { data: { name: `Setup ${c} Cafe`, ownerEmail: email, city: 'Pune', planId: 'growth', outletCode: c } });
  expect(r.status()).toBe(201);
  const body = await r.json();
  const ctx = await browser.newContext({ viewport: { width, height: 800 } });
  const owner = await ctx.newPage();
  const token = body.inviteLink.split('/').pop();
  const req = owner.request;
  expect((await req.post(`/api/invites/${token}/accept`, { data: { password: 'setup-owner-pass-1', confirmPassword: 'setup-owner-pass-1', pin: '8642' } })).status()).toBe(201);
  expect((await req.post('/api/auth/sign-in/email', { data: { email, password: 'setup-owner-pass-1' } })).status()).toBe(200);
  expect((await req.post('/api/pos/terminals', { data: { name: 'Till 1' } })).status()).toBe(201);
  expect((await req.post('/api/pos/switch-user', { data: { pin: '8642' } })).status()).toBe(200);
  return { owner, id: body.restaurant.id as string, code: c, admin: page };
}

for (const width of [1366, 360]) {
  test(`owner sets up the restaurant with the wizard and goes live (${width} px)`, async ({ page, browser }) => {
    const { owner, id, code, admin } = await newOwner(page, browser, width);
    const req = owner.request;
    const cat = await (await req.post('/api/categories', { data: { name: 'Mains' } })).json();
    await req.post('/api/menu/items', { data: { categoryId: cat.category.id, name: `Thali ${code}`, pricePaise: 20000, gstRate: 5 } });
    await req.post('/api/menu/items', { data: { categoryId: cat.category.id, name: `Water ${code}`, pricePaise: 0, gstRate: 0 } });
    await req.post('/api/tables', { data: { label: 'T1', seats: 4 } });

    await owner.goto('/tables');
    await expect(owner.getByRole('note', { name: 'Setup' })).toContainText('Setup is not finished (step 1 of 8)');
    await owner.getByRole('link', { name: 'Continue setup' }).click();
    await expect(owner.getByRole('heading', { name: `Set up Setup ${code} Cafe` })).toBeVisible();

    const details = owner.getByRole('form', { name: 'Restaurant details' });
    await details.getByLabel('Address on bills').fill('1 MG Road, Pune');
    await details.getByLabel('FSSAI licence number').fill('123');
    await details.getByLabel('GSTIN').fill('NOPE');
    await details.getByRole('button', { name: 'Save and continue' }).click();
    await expect(details.getByText('FSSAI licence number must be 14 digits.')).toBeVisible();
    expect(await axe(owner), `details step with errors at ${width} px`).toEqual([]);
    expect(await sideways(owner)).toBeLessThanOrEqual(0);
    await details.getByLabel('Not registered for GST').check();
    await details.getByLabel('FSSAI licence number').fill('12345678901234');
    await details.getByRole('button', { name: 'Save and continue' }).click();

    await expect(owner.getByRole('region', { name: 'Step 2 of 8: Tax' })).toContainText('BILL OF SUPPLY');
    await owner.getByRole('button', { name: 'This is right' }).click();
    const menu = owner.getByRole('region', { name: 'Step 3 of 8: Menu' });
    await expect(menu.getByRole('region', { name: 'Items to check' })).toContainText(`Water ${code}`);
    await menu.getByRole('button', { name: 'Menu checked' }).click();
    await owner.getByRole('button', { name: 'Tables checked' }).click();
    await owner.getByRole('button', { name: 'Staff checked' }).click();
    await owner.getByRole('button', { name: 'Use virtual printer for now' }).click();

    const testStep = owner.getByRole('region', { name: 'Step 7 of 8: Test bill' });
    await testStep.getByRole('button', { name: 'Make a test bill' }).click();
    await expect(testStep.getByText('Test bill TEST-000001 made.')).toBeVisible();
    await expect(testStep.getByRole('figure', { name: '80 mm print preview' })).toContainText('TEST - NOT A TAX INVOICE');
    expect(await axe(owner), `test bill step at ${width} px`).toEqual([]);
    expect(await sideways(owner)).toBeLessThanOrEqual(0);

    await owner.getByRole('button', { name: /8\. Go live/ }).click();
    const gate = owner.getByRole('region', { name: 'Before you go live' });
    await expect(gate).toContainText('Test bill done');
    expect(await axe(owner), `go-live step at ${width} px`).toEqual([]);
    expect(await sideways(owner)).toBeLessThanOrEqual(0);

    // The agent sees the same checks on the restaurant page before go-live.
    await admin.goto(`/restaurants/${id}`);
    await expect(admin.getByRole('region', { name: 'Go-live checks' })).toContainText('Owner PIN set');

    await owner.getByRole('button', { name: 'Go live', exact: true }).click();
    await expect(owner.getByText('You are live. Your next bill is a real tax invoice, numbered from 1.')).toBeVisible();
    await owner.goto('/tables');
    await expect(owner.getByRole('note', { name: 'Setup' })).toHaveCount(0);
    await owner.context().close();
  });
}

test('readiness page checks the printer, the QR camera and the browser (360 px)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await ownerSignIn(page);
  await page.goto('/setup/ready');
  await expect(page.getByRole('heading', { name: 'Check printer, phone and network' })).toBeVisible();
  await page.getByRole('region', { name: 'Printer check' }).getByRole('button', { name: 'Test print' }).click();
  await expect(page.getByRole('region', { name: 'Printer check' }).getByRole('status')).toContainText('Test print sent');
  await expect(page.getByRole('img', { name: 'Test QR code. Scan it with a phone camera.' })).toBeVisible();
  const svg = await page.request.get('/api/setup/qr-test.svg');
  expect(svg.headers()['content-type']).toContain('image/svg+xml');
  await expect(page.getByRole('region', { name: 'Browser check' })).toContainText('Browser is supported.');
  expect(await axe(page), 'readiness page at 360 px').toEqual([]);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await page.goto('/qr-ok');
  await expect(page.getByRole('heading', { name: 'QR works' })).toBeVisible();
  // A seeded restaurant (made before onboarding) has no setup left.
  await page.goto('/setup');
  await expect(page.getByText('This restaurant is already set up.')).toBeVisible();
});
