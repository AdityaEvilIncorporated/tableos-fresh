import { test, expect } from '@playwright/test';
import { owner, waiter, newTable, addItem, send, tableStatus, findByName } from '../fixtures/api.ts';

const ticketOf = (r: any) => r.body.ticket ?? r.body.kot ?? r.body;

test('waiter orders 2 x Paneer Tikka with a note; table occupied; KOT sent', async () => {
  const o = await owner(), w = await waiter();
  try {
    const t = await newTable(o);
    expect(await tableStatus(w, t.id)).toBe('free');
    const a = await addItem(w, t.id, 'Paneer Tikka', { qty: 2, note: 'less spicy' });
    expect(a.status, a.text).toBeLessThan(300);
    expect(await tableStatus(w, t.id)).toBe('occupied');
    const s = await send(w, t.id);
    expect(s.status, s.text).toBeLessThan(300);
    expect(s.text).toContain('Sent to kitchen');
    const k = JSON.stringify(ticketOf(s));
    expect(k).toContain('Paneer Tikka');
    expect(k).toContain('less spicy');
    const n1 = ticketOf(s).number;

    const b = await addItem(w, t.id, 'Butter Naan', { addons: ['Extra butter'] });
    expect(b.status, b.text).toBeLessThan(300);
    const s2 = await send(w, t.id);
    expect(s2.status).toBeLessThan(300);
    expect(ticketOf(s2).number).toBe(n1 + 1);
    const k2 = JSON.stringify(ticketOf(s2));
    expect(k2).toContain('Butter Naan');
    expect(k2).not.toContain('Paneer Tikka');

    const none = await send(w, t.id);
    expect(none.status).toBe(409);
    expect(none.body.error.message).toBe('There are no new items to send.');
  } finally { await o.dispose(); await w.dispose(); }
});

test('item errors: out of stock and missing variant', async () => {
  const o = await owner(), w = await waiter();
  try {
    const t = await newTable(o);
    const g = await addItem(w, t.id, 'Gulab Jamun');
    expect(g.status).toBe(409);
    expect(g.body.error.message).toBe('Gulab Jamun is out of stock. Choose another item.');
    const d = await addItem(w, t.id, 'Dal Makhani');
    expect(d.status).toBe(422);
    expect(d.body.error.message).toBe('Choose a variant for Dal Makhani: Half or Full.');
    expect(await tableStatus(w, t.id)).toBe('free');
  } finally { await o.dispose(); await w.dispose(); }
});

async function firstItemId(api: any, tableId: string, name: string) {
  const r = await api.get(`/api/tables/${tableId}/order`);
  expect(r.status, r.text).toBe(200);
  return findByName(r.body, name).id as string;
}

test('cancelling a sent item needs a reason, prints a cancel ticket and frees an emptied table', async () => {
  const o = await owner(), w = await waiter();
  try {
    const t = await newTable(o);
    await addItem(w, t.id, 'Paneer Tikka');
    await send(w, t.id);
    const id = await firstItemId(w, t.id, 'Paneer Tikka');
    const no = await w.post(`/api/order-items/${id}/cancel`, {});
    expect(no.status).toBe(422);
    expect(no.body.error.message).toBe('Enter a reason to cancel a sent item.');
    const ok = await w.post(`/api/order-items/${id}/cancel`, { reason: 'Customer changed mind' });
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(ok.text).toContain('cancel');
    expect(ok.text).toContain('Customer changed mind');
    expect(await tableStatus(w, t.id)).toBe('free');
  } finally { await o.dispose(); await w.dispose(); }
});

test('move and merge', async () => {
  const o = await owner(), w = await waiter();
  try {
    const a = await newTable(o), b = await newTable(o), c = await newTable(o);
    await addItem(w, a.id, 'Paneer Tikka'); await send(w, a.id);
    const mv = await w.post(`/api/tables/${a.id}/move`, { toTableId: b.id });
    expect(mv.status, mv.text).toBeLessThan(300);
    expect(await tableStatus(w, a.id)).toBe('free');
    expect(await tableStatus(w, b.id)).toBe('occupied');
    expect(JSON.stringify((await w.get(`/api/tables/${b.id}/order`)).body)).toContain('Paneer Tikka');

    await addItem(w, c.id, 'Veg Biryani');
    const bad = await w.post(`/api/tables/${a.id}/move`, { toTableId: b.id }); // a is free: nothing to move
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const occ = await w.post(`/api/tables/${c.id}/move`, { toTableId: b.id });
    expect(occ.status).toBe(409);
    expect(occ.body.error.message).toBe(`Table ${b.label} is occupied. Use Merge to combine the orders.`);

    const mg = await w.post(`/api/tables/${c.id}/merge`, { intoTableId: b.id });
    expect(mg.status, mg.text).toBeLessThan(300);
    expect(await tableStatus(w, c.id)).toBe('free');
    const items = JSON.stringify((await w.get(`/api/tables/${b.id}/order`)).body);
    expect(items).toContain('Paneer Tikka');
    expect(items).toContain('Veg Biryani');
  } finally { await o.dispose(); await w.dispose(); }
});
