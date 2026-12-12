import { test, expect } from '@playwright/test';
import { owner, uniq } from '../fixtures/api.ts';

test('create table gets code, duplicate label (any case) is 409, rename keeps code', async () => {
  const o = await owner();
  try {
    const label = uniq('T').slice(0, 8);
    const before = (await o.get('/api/tables')).body;
    const nBefore = (before.tables ?? before).length;
    const c = await o.post('/api/tables', { label, seats: 4 });
    expect(c.status, c.text).toBeLessThan(300);
    const t = c.body.table ?? c.body;
    expect(t.code).toBe(`DEMO-${label.toUpperCase()}`);
    const list = (await o.get('/api/tables')).body;
    const rows = list.tables ?? list;
    expect(rows.length).toBe(nBefore + 1);
    expect(rows.find((x: any) => x.id === t.id).status).toBe('free');

    const dup = await o.post('/api/tables', { label: label.toLowerCase(), seats: 2 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe(`A table named ${label} already exists.`);

    const newLabel = uniq('P').slice(0, 8);
    const ren = await o.patch(`/api/tables/${t.id}`, { label: newLabel });
    expect(ren.status, ren.text).toBeLessThan(300);
    const after = ((await o.get('/api/tables')).body.tables ?? (await o.get('/api/tables')).body).find((x: any) => x.id === t.id);
    expect(after.label).toBe(newLabel);
    expect(after.code).toBe(`DEMO-${label.toUpperCase()}`);
  } finally { await o.dispose(); }
});

test('seeded tables: 30 DEMO tables with codes DEMO-T1..', async () => {
  const o = await owner();
  try {
    const rows = (await o.get('/api/tables')).body;
    const list: any[] = rows.tables ?? rows;
    const codes = list.map((t) => t.code);
    for (let i = 1; i <= 30; i++) expect(codes).toContain(`DEMO-T${i}`);
  } finally { await o.dispose(); }
});
