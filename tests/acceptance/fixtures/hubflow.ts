import { expect } from '@playwright/test';
import { Api, addItem, billTable, billOf, owner } from './api.ts';
import { type Hub, hubPin } from './hub.ts';

export async function freeTable(api: Api, skip: string[] = []) {
  const r = await api.get('/api/tables');
  const rows: any[] = r.body.tables ?? r.body;
  const t = rows.filter((x) => x.status === 'free' && !skip.includes(x.label)).reverse()[0];
  expect(t, 'a free table').toBeTruthy();
  return t.id as string;
}

/** Cashier at the hub orders one Paneer Tikka on a free table and bills it. */
export async function hubBill(h: Hub, item = 'Paneer Tikka') {
  await hubPin(h, '1111');
  const tid = await freeTable(h.api, ['T2', 'T7']);
  const a = await addItem(h.api, tid, item);
  expect(a.status, a.text).toBeLessThan(300);
  const r = await billTable(h.api, tid);
  expect(r.status, r.text).toBeLessThan(300);
  const b = billOf(r);
  return { tid, bill: b, invoice: (b.invoice ?? b.invoiceNumber) as string };
}

export async function cloudBills(): Promise<any[]> {
  const o = await owner();
  try {
    const r = await o.get('/api/bills');
    expect(r.status).toBe(200);
    return r.body.bills ?? r.body;
  } finally { await o.dispose(); }
}
export const invOf = (b: any): string => b.invoice ?? b.invoiceNumber;
export const seqOf = (inv: string) => Number(inv.split('/')[2]);
