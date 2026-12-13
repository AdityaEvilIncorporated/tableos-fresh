import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function clean(page: Page, what: string) {
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(await sideways(page), `${what} scrolls sideways`).toBeLessThanOrEqual(0);
  expect(await axe(page), what).toEqual([]);
}

const letters = (n: number) => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
const PASSWORD = 'kds-owner-pass-1';

interface Kitchen {
  email: string;
  tableId: string;
  curry: string;
  lassi: string;
}

/** A restaurant of its own: owner PIN 4321, cook Kiran 6666, a bar category, one table. */
async function setUp(browser: Browser): Promise<Kitchen> {
  const ctx = await browser.newContext();
  const api = ctx.request;
  await api.post('/api/auth/sign-in/email', { data: { email: 'admin@tableos.test', password: 'demo-admin-pass' } });
  await api.post('/api/auth/two-factor/verify-totp', { data: { code: totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()) } });
  const code = letters(4);
  const email = `kds-${code.toLowerCase()}${digits(3)}@example.test`;
  const r = await api.post('/api/admin/restaurants', {
    data: { name: `Kitchen ${code} House`, address: '9 Linking Road, Mumbai 400050', gstin: `27${letters(5)}${digits(4)}${letters(1)}1Z${digits(1)}`, fssai: digits(14), ownerEmail: email, outletCode: code },
  });
  expect(r.status(), await r.text()).toBe(201);
  const token = String((await r.json()).inviteLink).split('/invite/')[1];
  const acc = await api.post(`/api/invites/${token}/accept`, { data: { password: PASSWORD, confirmPassword: PASSWORD, pin: '4321' } });
  expect(acc.status(), await acc.text()).toBe(201);
  await ctx.close();
  const owner = await ownerApi(browser, email);
  const ok = async (p: Promise<{ status(): number; json(): Promise<any>; text(): Promise<string> }>) => {
    const res = await p;
    expect(res.status(), await res.text()).toBeLessThan(300);
    return res.json();
  };
  await ok(owner.post('/api/staff', { data: { name: 'Kiran', role: 'kitchen', pin: '6666' } }));
  const curries = (await ok(owner.post('/api/categories', { data: { name: 'Curries' } }))).category.id;
  const drinks = (await ok(owner.post('/api/categories', { data: { name: 'Drinks' } }))).category.id;
  await ok(owner.put(`/api/kds/categories/${drinks}/station`, { data: { station: 'bar' } }));
  const curry = (await ok(owner.post('/api/menu/items', { data: { categoryId: curries, name: 'Chicken Curry', pricePaise: 30000, gstRate: 5 } }))).item.id;
  const lassi = (await ok(owner.post('/api/menu/items', { data: { categoryId: drinks, name: 'Sweet Lassi', pricePaise: 9000, gstRate: 5 } }))).item.id;
  const tableId = (await ok(owner.post('/api/tables', { data: { label: 'T1' } }))).table.id;
  return { email, tableId, curry, lassi };
}

/** A till signed in as the owner (PIN 4321), for API calls. */
async function ownerApi(browser: Browser, email: string): Promise<APIRequestContext> {
  const ctx = await browser.newContext();
  const api = ctx.request;
  expect((await api.post('/api/auth/sign-in/email', { data: { email, password: PASSWORD } })).status()).toBe(200);
  expect((await api.post('/api/pos/terminals', { data: { name: 'Till' } })).status()).toBe(201);
  expect((await api.post('/api/pos/switch-user', { data: { pin: '4321' } })).status()).toBe(200);
  return api;
}

/** A kitchen screen: the owner sets up the till, then the cook enters their PIN. */
async function kitchenPage(browser: Browser, email: string, width: number) {
  const ctx = await browser.newContext({ viewport: { width, height: width < 500 ? 740 : 800 } });
  const page = await ctx.newPage();
  expect((await page.request.post('/api/auth/sign-in/email', { data: { email, password: PASSWORD } })).status()).toBe(200);
  expect((await page.request.post('/api/pos/terminals', { data: { name: 'Kitchen screen' } })).status()).toBe(201);
  await page.goto('/tables');
  await expect(page.getByRole('heading', { name: 'Tables' })).toBeVisible();
  await page.keyboard.press('Control+k');
  const pin = page.getByRole('dialog', { name: 'Switch user' });
  await pin.getByLabel('Enter your 4-digit PIN').fill('6666');
  await expect(pin).toBeHidden();
  // Kitchen staff are taken to the board.
  await page.waitForURL(/\/kds$/);
  await expect(page.getByRole('heading', { name: 'Kitchen display' })).toBeVisible();
  return page;
}

async function send(owner: APIRequestContext, k: Kitchen, items: string[], note = '') {
  for (const id of items) expect((await owner.post(`/api/tables/${k.tableId}/items`, { data: { menuItemId: id, note } })).status()).toBe(201);
  const r = await owner.post(`/api/tables/${k.tableId}/send`, { data: {} });
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).tickets as { id: string; number: number; station: string; createdAt: string }[];
}

test('cook sees new KOTs live per station, taps them through to served, and the waiter sees Ready (desktop)', async ({ browser }) => {
  const k = await setUp(browser);
  const owner = await ownerApi(browser, k.email);
  const page = await kitchenPage(browser, k.email, 1366);
  await expect(page.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /New/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tables' })).toHaveCount(0); // kitchen staff only have the board
  await clean(page, 'empty board at 1366 px');

  const [kot, bar] = await send(owner, k, [k.curry, k.lassi], 'no onion');
  expect([kot.station, bar.station]).toEqual(['kitchen', 'bar']);
  // Arrives over the live stream, without a reload.
  const card = page.getByTestId('kds-ticket').filter({ hasText: `KOT ${kot.number}` });
  await expect(card).toContainText('Chicken Curry');
  await expect(card).toContainText('no onion');
  await expect(card).toContainText('Table T1');
  await expect(page.getByTestId('kds-ticket').filter({ hasText: 'Sweet Lassi' })).toHaveCount(0); // that one is the bar's
  await clean(page, 'board with a KOT at 1366 px');

  await page.getByRole('button', { name: `Start KOT ${kot.number}` }).click();
  await expect(page.getByRole('region', { name: /Preparing/ }).getByTestId('kds-ticket')).toContainText(`KOT ${kot.number}`);
  await page.getByRole('button', { name: `Mark ready KOT ${kot.number}` }).click();
  await expect(page.getByRole('region', { name: /Ready/ }).getByTestId('kds-ticket')).toContainText(`KOT ${kot.number}`);

  // The waiter's order screen shows Ready on that line.
  const waiter = await browser.newContext({ viewport: { width: 1366, height: 800 } });
  const wp = await waiter.newPage();
  await wp.request.post('/api/auth/sign-in/email', { data: { email: k.email, password: PASSWORD } });
  await wp.request.post('/api/pos/terminals', { data: { name: 'Waiter' } });
  await wp.request.post('/api/pos/switch-user', { data: { pin: '4321' } });
  await wp.goto(`/tables/${k.tableId}`);
  await expect(wp.getByRole('group', { name: /Chicken Curry/ }).or(wp.locator('.line', { hasText: 'Chicken Curry' })).getByTestId('kitchen-state')).toHaveText(/Ready/);

  await page.getByRole('button', { name: `Mark served KOT ${kot.number}` }).click();
  await expect(page.getByTestId('kds-ticket').filter({ hasText: `KOT ${kot.number}` })).toHaveCount(0);

  // The bar station has its own KOT.
  await page.getByRole('button', { name: 'Bar', exact: true }).click();
  await expect(page).toHaveURL(/station=bar/);
  await expect(page.getByTestId('kds-ticket').filter({ hasText: `KOT ${bar.number}` })).toContainText('Sweet Lassi');
  await page.getByRole('button', { name: 'Turn on sound' }).click();
  await expect(page.getByRole('button', { name: 'Mute' })).toBeVisible();
  await clean(page, 'bar board at 1366 px');
});

test('a KOT turns Late after the station target (test clock)', async ({ browser }) => {
  const k = await setUp(browser);
  const owner = await ownerApi(browser, k.email);
  const page = await kitchenPage(browser, k.email, 1366);
  const [kot] = await send(owner, k, [k.curry]);
  const card = page.getByTestId('kds-ticket').filter({ hasText: `KOT ${kot.number}` });
  await expect(card).toBeVisible();
  await expect(card.getByText('Late')).toHaveCount(0);
  try {
    await owner.post('/api/test/clock', { data: { now: new Date(Date.parse(kot.createdAt) + 16 * 60_000).toISOString() } });
    await page.reload();
    await expect(card.getByText('Late')).toBeVisible();
    await expect(card).toHaveClass(/late/);
    await expect(card).toContainText('16:');
    await clean(page, 'late KOT at 1366 px');
  } finally {
    await owner.post('/api/test/clock', { data: { now: null } });
  }
});

test('phone-sized kitchen board and station settings (360 px)', async ({ browser }) => {
  const k = await setUp(browser);
  const owner = await ownerApi(browser, k.email);
  const page = await kitchenPage(browser, k.email, 360);
  const [kot] = await send(owner, k, [k.curry]);
  await expect(page.getByRole('tab', { name: 'New (1)' })).toBeVisible();
  await expect(page.getByTestId('kds-ticket').filter({ hasText: `KOT ${kot.number}` })).toBeVisible();
  await clean(page, 'board at 360 px');
  await page.getByRole('button', { name: `Start KOT ${kot.number}` }).click();
  await expect(page.getByRole('tab', { name: 'Preparing (1)' })).toBeVisible();
  await page.getByRole('tab', { name: 'Preparing (1)' }).click();
  await page.getByRole('button', { name: `Undo KOT ${kot.number}` }).click();
  await expect(page.getByRole('tab', { name: 'New (1)' })).toBeVisible();

  // The owner edits stations on a phone.
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const op = await ctx.newPage();
  await op.request.post('/api/auth/sign-in/email', { data: { email: k.email, password: PASSWORD } });
  await op.request.post('/api/pos/terminals', { data: { name: 'Owner phone' } });
  await op.request.post('/api/pos/switch-user', { data: { pin: '4321' } });
  await op.goto('/kds');
  await op.getByRole('link', { name: 'Stations' }).click();
  await expect(op.getByRole('heading', { name: 'Kitchen stations' })).toBeVisible();
  await expect(op.getByLabel('Drinks')).toHaveValue('bar');
  await clean(op, 'stations at 360 px');
  await op.getByRole('button', { name: 'Add station' }).click();
  await op.getByLabel('Name').last().fill('Tandoor');
  await op.getByLabel('Code').last().fill('tandoor');
  await op.getByRole('button', { name: 'Save stations' }).click();
  await expect(op.getByText('Stations saved: Kitchen, Bar, Tandoor.')).toBeVisible();
  await op.getByLabel('Curries').selectOption('tandoor');
  await expect(op.getByText('Curries now goes to Tandoor.')).toBeVisible();
});
