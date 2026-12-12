import { test, expect } from '@playwright/test';
import { startDemoHub, startHub, hubPin, type Hub } from '../fixtures/hub.ts';
import { owner, findByName, paise, menuItem } from '../fixtures/api.ts';

test('connect gives the DEMO snapshot; a second hub is refused; cloud turns view-only', async () => {
  const hubs: Hub[] = [];
  const o = await owner();
  try {
    const h = await startDemoHub(); hubs.push(h);
    const t = await h.api.get('/api/tables');
    const rows: any[] = t.body.tables ?? t.body;
    for (let i = 1; i <= 30; i++) expect(rows.map((x) => x.label)).toContain(`T${i}`);
    const m = await h.api.get('/api/menu');
    expect(paise(findByName(m.body, 'Paneer Tikka'))).toBe(25000);

    await expect(startHub({ mode: 'connect' })).rejects.toThrow(
      'This outlet already has a Windows app. Use Restore this outlet on this PC to replace it.');

    const item = await menuItem(o, 'Paneer Tikka');
    const MSG = 'This outlet uses the TableOS Windows app. Orders and bills are view-only here.';
    const tables = (await o.get('/api/tables')).body;
    const tid = (tables.tables ?? tables)[0].id;
    const add = await o.post(`/api/tables/${tid}/items`, { menuItemId: item.id, qty: 1 });
    expect(add.status).toBe(409);
    expect(add.body.error.message).toBe(MSG);
    expect((await o.post('/api/shifts/open', { openingCash: 1000 })).body.error.message).toBe(MSG);
    expect((await o.patch(`/api/menu/items/${item.id}/stock`, { outOfStock: true })).body.error.message).toBe(MSG);
    for (const p of ['/api/menu', '/api/bills', '/api/reports/daily?from=2026-01-01&to=2026-01-02']) expect((await o.get(p)).status, p).toBe(200);
  } finally {
    for (const h of hubs) await h.stop();
    await o.dispose();
  }
});

test('hub verifies PINs offline of the cloud', async () => {
  const h = await startDemoHub();
  try {
    await hubPin(h, '1111');
    expect(JSON.stringify((await h.api.get('/api/me')).body)).toContain('Arjun');
    const bad = await h.api.post('/api/pos/switch-user', { pin: '0000' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.message).toMatch(/^Wrong PIN\. \d attempts? left\.$/);
  } finally { await h.stop(); }
});
