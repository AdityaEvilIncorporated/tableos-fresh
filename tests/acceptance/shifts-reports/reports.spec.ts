import { test, expect } from '@playwright/test';
import { voidBill, refundBill } from '../fixtures/bills.ts';
import { owner, manager, waiter, billedTable, pay, setClock, newTable, addItem, billTable, billOf } from '../fixtures/api.ts';

// Dates chosen so no other spec file's bills land in the range.
const D1 = '2026-10-20', D2 = '2026-10-21';
const at = (d: string) => `${d}T06:30:00Z`; // 12:00 IST

const day = (rep: any, d: string) => (rep.days ?? rep.daily ?? []).find((x: any) => x.date === d);

test('daily sales, payment mix, tax totals and top items over a range', async () => {
  const o = await owner();
  try {
    await setClock(o, at(D1));
    const a = await billedTable(o, [['Paneer Tikka']]);
    await pay(o, a.bill.id, 'cash', 26300);
    const b = await billedTable(o, [['Fresh Lime Soda']]);
    await pay(o, b.bill.id, 'upi', 10600, { reference: 'U9' });
    const c = await billedTable(o, [['Dal Makhani', { variant: 'Full' }], ['Dal Makhani', { variant: 'Half' }]]);
    const v = await voidBill(o, c.bill.id, { reason: 'Test void', approverPin: '2222' });
    expect(v.status, v.text).toBeLessThan(300);

    await setClock(o, at(D2));
    const ref = await refundBill(o, a.bill.id, { amount: 5000, method: 'cash', reason: 'Spill', approverPin: '2222' });
    expect(ref.status, ref.text).toBeLessThan(300);

    const r = await o.get(`/api/reports/daily?from=${D1}&to=${D2}`);
    expect(r.status, r.text).toBe(200);
    const d1 = day(r.body, D1), d2 = day(r.body, D2);
    expect(d1, 'row for first date').toBeTruthy();
    expect([d1.bills, d1.subtotal, d1.cgst, d1.sgst, d1.roundOff, d1.total, d1.refunds, d1.net]).toEqual([2, 34000, 1435, 1435, 30, 36900, 0, 36900]);
    expect([d2.bills, d2.refunds, d2.net]).toEqual([0, 5000, -5000]);

    const mix = r.body.paymentMix ?? r.body.payment_mix;
    expect([mix.cash, mix.upi, mix.card]).toEqual([21300, 10600, 0]);
    const taxes: any[] = r.body.taxTotals ?? r.body.tax_totals;
    const t5 = taxes.find((x) => x.rate === 5), t18 = taxes.find((x) => x.rate === 18);
    expect([t5.taxable, t5.cgst, t5.sgst]).toEqual([25000, 625, 625]);
    expect([t18.taxable, t18.cgst, t18.sgst]).toEqual([9000, 810, 810]);

    const top: any[] = r.body.topItems ?? r.body.top_items;
    expect(JSON.stringify(top)).not.toContain('Dal Makhani'); // the only Dal bill was voided
  } finally { await setClock(o, null); await o.dispose(); }
});

test('top items list variants separately', async () => {
  const o = await owner();
  const D = '2026-10-25';
  try {
    await setClock(o, at(D));
    await billedTable(o, [['Dal Makhani', { variant: 'Full', qty: 2 }], ['Dal Makhani', { variant: 'Half' }]]);
    const r = await o.get(`/api/reports/daily?from=${D}&to=${D}`);
    const top: any[] = r.body.topItems ?? r.body.top_items;
    const full = top.find((x) => x.name === 'Dal Makhani (Full)');
    const half = top.find((x) => x.name === 'Dal Makhani (Half)');
    expect([full.quantity ?? full.qty, full.amount]).toEqual([2, 60000]);
    expect([half.quantity ?? half.qty, half.amount]).toEqual([1, 18000]);
    expect(top.length).toBeLessThanOrEqual(10);
  } finally { await setClock(o, null); await o.dispose(); }
});

test('waiter is refused; manager is allowed', async () => {
  const w = await waiter(), m = await manager();
  try {
    const r = await w.get('/api/reports/daily?from=2026-10-20&to=2026-10-21');
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe('Waiters cannot open reports. Ask a manager or owner.');
    expect((await m.get('/api/reports/daily?from=2026-10-20&to=2026-10-21')).status).toBe(200);
  } finally { await w.dispose(); await m.dispose(); }
  void newTable; void addItem; void billTable; void billOf;
});
