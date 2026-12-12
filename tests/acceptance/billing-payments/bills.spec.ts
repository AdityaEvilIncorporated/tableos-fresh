import { test, expect } from '@playwright/test';
import { getBill, voidBill, refundBill } from '../fixtures/bills.ts';
import { owner, cashier, waiter, manager, newTable, addItem, billTable, billOf, billedTable, pay, tableStatus, setClock } from '../fixtures/api.ts';

const seq = (inv: string) => Number(inv.split('/')[2]);

test('simple GST bill: totals, invoice number, billed table is locked', async () => {
  const o = await owner();
  try {
    await setClock(o, '2026-12-14T06:30:00Z');
    const { table, bill } = await billedTable(o);
    expect(bill.subtotal).toBe(25000);
    expect(bill.discount).toBe(0);
    expect(bill.cgst).toBe(625);
    expect(bill.sgst).toBe(625);
    expect(bill.roundOff).toBe(50);
    expect(bill.total).toBe(26300);
    expect(bill.invoice ?? bill.invoiceNumber).toMatch(/^DEMO\/2627\/\d{6}$/);
    expect(await tableStatus(o, table.id)).toBe('billed');
    const add = await addItem(o, table.id, 'Veg Biryani');
    expect(add.status).toBe(409);
    expect(add.body.error.message).toBe(`Table ${table.label} has a bill issued. Void the bill to change the order.`);
  } finally { await setClock(o, null); await o.dispose(); }
});

test('10 % discount with approval; cashier alone is refused', async () => {
  const o = await owner(), c = await cashier();
  try {
    const t = await newTable(o);
    await addItem(c, t.id, 'Paneer Tikka', { qty: 2 });
    await addItem(c, t.id, 'Butter Naan', { addons: ['Extra butter'] });
    const noAppr = await billTable(c, t.id, { discount: { type: 'percent', value: 10 } });
    expect(noAppr.status).toBe(403);
    expect(noAppr.body.error.message).toBe('A manager or owner must approve this discount. Enter their PIN.');
    const wrong = await billTable(c, t.id, { discount: { type: 'percent', value: 10 }, approverPin: '3333' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.message).toBe('That PIN does not belong to a manager or owner of this outlet.');
    const r = await billTable(c, t.id, { discount: { type: 'percent', value: 10 }, approverPin: '2222' });
    expect(r.status, r.text).toBeLessThan(300);
    const b = billOf(r);
    expect([b.subtotal, b.discount, b.cgst, b.sgst, b.roundOff, b.total]).toEqual([57500, 5750, 1294, 1294, -38, 54300]);
  } finally { await o.dispose(); await c.dispose(); }
});

test('waiter cannot issue bills', async () => {
  const o = await owner(), w = await waiter();
  try {
    const t = await newTable(o);
    await addItem(w, t.id, 'Paneer Tikka');
    expect((await billTable(w, t.id)).status).toBe(403);
  } finally { await o.dispose(); await w.dispose(); }
});

test('ten simultaneous bills get consecutive invoice numbers; FY restarts in April', async () => {
  const o = await owner();
  try {
    await setClock(o, '2026-12-14T06:30:00Z');
    const tables = await Promise.all(Array.from({ length: 10 }, () => newTable(o)));
    for (const t of tables) await addItem(o, t.id, 'Paneer Tikka');
    const rs = await Promise.all(tables.map((t) => billTable(o, t.id)));
    for (const r of rs) expect(r.status, r.text).toBeLessThan(300);
    const nums = rs.map((r) => seq(billOf(r).invoice ?? billOf(r).invoiceNumber)).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(10);
    for (let i = 1; i < 10; i++) expect(nums[i]).toBe(nums[i - 1] + 1);

    await setClock(o, '2027-04-01T06:30:00Z');
    const a = await billedTable(o), b = await billedTable(o);
    const ia = a.bill.invoice ?? a.bill.invoiceNumber, ib = b.bill.invoice ?? b.bill.invoiceNumber;
    expect(ia).toMatch(/^DEMO\/2728\/\d{6}$/);
    expect(seq(ib)).toBe(seq(ia) + 1);
  } finally { await setClock(o, null); await o.dispose(); }
});

test('split cash + UPI payment pays the bill and frees the table; overpayment refused', async () => {
  const o = await owner();
  try {
    const { table, bill } = await billedTable(o);
    const over = await pay(o, bill.id, 'cash', 30000);
    expect(over.status).toBe(409);
    expect(over.body.error.message).toBe('Amount is more than the balance due of ₹263.00. Enter ₹263.00 or less.');
    const p1 = await pay(o, bill.id, 'cash', 13000);
    expect(p1.text).toContain('Payment recorded');
    expect(await tableStatus(o, table.id)).toBe('billed');
    const p2 = await pay(o, bill.id, 'upi', 13300, { reference: 'UPI123' });
    expect(p2.text).toContain('Payment recorded');
    const b = (await getBill(o, bill.id)).body;
    expect((b.bill ?? b).status).toBe('paid');
    expect(await tableStatus(o, table.id)).toBe('free');
  } finally { await o.dispose(); }
});

test('void rules and renumbering', async () => {
  const o = await owner(), c = await cashier();
  try {
    const { table, bill } = await billedTable(o);
    const noReason = await voidBill(c, bill.id, { approverPin: '2222' });
    expect(noReason.status).toBe(422);
    const v = await voidBill(c, bill.id, { reason: 'Wrong order', approverPin: '2222' });
    expect(v.status, v.text).toBeLessThan(300);
    const got = (await getBill(o, bill.id)).body;
    expect((got.bill ?? got).status).toBe('void');
    expect((got.bill ?? got).invoice ?? (got.bill ?? got).invoiceNumber).toBe(bill.invoice ?? bill.invoiceNumber);
    expect(await tableStatus(o, table.id)).toBe('occupied');
    const again = billOf(await billTable(o, table.id));
    expect(seq(again.invoice ?? again.invoiceNumber)).toBeGreaterThan(seq(bill.invoice ?? bill.invoiceNumber));

    await pay(o, again.id, 'cash', 10000);
    const partial = await voidBill(o, again.id, { reason: 'x', approverPin: '2222' });
    expect(partial.status).toBe(409);
    expect(partial.body.error.message).toBe('This bill has payments recorded. Record the remaining payment, then record a refund.');
    const ref = await refundBill(o, again.id, { amount: 1000, method: 'cash', reason: 'x', approverPin: '2222' });
    expect(ref.status).toBe(409);
    expect(ref.body.error.message).toMatch(/^Refunds are only for fully paid bills\./);
  } finally { await o.dispose(); await c.dispose(); }
});

test('refund limits and the approvals log', async () => {
  const o = await owner(), c = await cashier(), m = await manager();
  try {
    // Tables are owner-only (spec 3), so the owner adds the table and the cashier bills it.
    const t = await newTable(o);
    await addItem(c, t.id, 'Paneer Tikka');
    const bill = billOf(await billTable(c, t.id, { discount: { type: 'percent', value: 0 }, approverPin: '2222' }));
    await pay(c, bill.id, 'cash', 26300);
    const r1 = await refundBill(c, bill.id, { amount: 5000, method: 'cash', reason: 'Cold food', approverPin: '2222' });
    expect(r1.status, r1.text).toBeLessThan(300);
    const r2 = await refundBill(c, bill.id, { amount: 30000, method: 'cash', reason: 'Too much', approverPin: '2222' });
    expect(r2.status).toBe(409);
    expect(r2.body.error.message).toBe('Refund cannot be more than ₹213.00 (the amount paid and not yet refunded).');
    const noAppr = await refundBill(c, bill.id, { amount: 100, method: 'cash', reason: 'x' });
    expect(noAppr.status).toBe(403);

    const log = await m.get('/api/approvals');
    expect(log.status).toBe(200);
    expect(log.text).toContain('Cold food');
    expect(log.text).toContain('Arjun');
    expect(log.text).toContain('Meera');
    expect(log.text).toContain('refund');
    const denied = await (await waiter()).get('/api/approvals');
    expect(denied.status).toBe(403);
  } finally { await o.dispose(); await c.dispose(); await m.dispose(); }
});
