import { test, expect } from '@playwright/test';
import { owner, waiter, findByName, paise, uniq } from '../fixtures/api.ts';

test('owner creates a category and an item with variants and add-ons', async () => {
  const o = await owner();
  try {
    const cat = uniq('Soups');
    const c = await o.post('/api/categories', { name: cat, displayOrder: 9 });
    expect(c.status, c.text).toBeLessThan(300);
    const categoryId = (c.body.category ?? c.body).id;
    const name = uniq('Tomato');
    const i = await o.post('/api/menu/items', {
      name, categoryId, pricePaise: 9000, gstRate: 5,
      variants: [{ name: 'Small', pricePaise: 9000 }, { name: 'Large', pricePaise: 12000 }],
      addons: [{ name: 'Croutons', pricePaise: 2000 }],
    });
    expect(i.status, i.text).toBeLessThan(300);
    const m = await o.get('/api/menu');
    const it = findByName(m.body, name);
    expect(it).toBeTruthy();
    expect(it.gstRate ?? it.gst_rate).toBe(5);
    expect(it.variants.map((v: any) => [v.name, paise(v)])).toEqual(expect.arrayContaining([['Small', 9000], ['Large', 12000]]));
    expect(it.addons.map((v: any) => [v.name, paise(v)])).toEqual([['Croutons', 2000]]);
  } finally { await o.dispose(); }
});

test('CSV with bad rows returns 422 listing each error and changes nothing', async () => {
  const o = await owner();
  try {
    const before = JSON.stringify((await o.get('/api/menu')).body);
    const csv = ['category,item,variant,price,gst_rate,addons', 'Tmp,Good,,100,5,', 'Tmp,BadPrice,,abc,5,', 'Tmp,BadGst,,100,7,'].join('\n');
    const r = await o.csv('/api/menu/import', csv);
    expect(r.status).toBe(422);
    expect(r.text).toContain('Row 3: price must be a number like 250 or 250.50.');
    expect(r.text).toContain('Row 4: gst_rate must be 0, 5, 12 or 18.');
    expect(JSON.stringify((await o.get('/api/menu')).body)).toBe(before);
  } finally { await o.dispose(); }
});

test('CSV mixing variant and no-variant rows is rejected', async () => {
  const o = await owner();
  try {
    const csv = ['category,item,variant,price,gst_rate,addons', 'Mains,Dal Makhani,Half,180,5,', 'Mains,Dal Makhani,,300,5,'].join('\n');
    const r = await o.csv('/api/menu/import', csv);
    expect(r.status).toBe(422);
    expect(r.text).toContain('has rows with and without a variant');
  } finally { await o.dispose(); }
});

test('valid CSV imports, stores 250.50 as 25050 and re-import updates in place', async () => {
  const o = await owner();
  try {
    const a = uniq('CatA'), b = uniq('CatB'), item = uniq('Curry'), tikka = uniq('Tikka');
    const csv = ['category,item,variant,price,gst_rate,addons', `${a},${tikka},,250,5,"Extra butter:15; Raita:40"`, `${a},${item},,250.50,5,`, `${b},${uniq('Tea')},,50,12,`].join('\n');
    const r = await o.csv('/api/menu/import', csv);
    expect(r.status, r.text).toBeLessThan(300);
    expect(r.text).toContain('Menu imported: 2 categories, 3 items.');
    const m = await o.get('/api/menu');
    expect(paise(findByName(m.body, item))).toBe(25050);
    const again = await o.csv('/api/menu/import', ['category,item,variant,price,gst_rate,addons', `${a},${tikka.toUpperCase()},,260,5,`].join('\n'));
    expect(again.status, again.text).toBeLessThan(300);
    const m2 = JSON.stringify((await o.get('/api/menu')).body);
    expect(m2.split(`"${tikka}"`).length - 1 + m2.split(`"${tikka.toUpperCase()}"`).length - 1).toBe(1);
    expect(paise(findByName(JSON.parse(m2), tikka))).toBe(26000);
  } finally { await o.dispose(); }
});

test('waiter can mark stock but cannot change the menu', async () => {
  const w = await waiter();
  const o = await owner();
  try {
    const m = await w.get('/api/menu');
    const tikka = findByName(m.body, 'Paneer Tikka');
    const out = await w.patch(`/api/menu/items/${tikka.id}/stock`, { outOfStock: true });
    expect(out.status, out.text).toBeLessThan(300);
    try {
      expect(findByName((await w.get('/api/menu')).body, 'Paneer Tikka').outOfStock).toBe(true);
    } finally {
      await o.patch(`/api/menu/items/${tikka.id}/stock`, { outOfStock: false });
    }
    const denied = await w.post('/api/menu/items', { name: uniq('X'), pricePaise: 100, gstRate: 5 });
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe('Only the owner can change the menu.');
  } finally { await w.dispose(); await o.dispose(); }
});

test('Import CSV button flow in the web app', async ({ page }) => {
  const { uiSignIn } = await import('../fixtures/api.ts');
  await uiSignIn(page, '9999');
  await page.goto('/menu');
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const csv = `category,item,variant,price,gst_rate,addons\n${uniq('UiCat')},${uniq('UiItem')},,99,5,\n`;
  await page.locator('input[type=file]').setInputFiles({ name: 'menu.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('Menu imported: 1 categories, 1 items.')).toBeVisible();
});
