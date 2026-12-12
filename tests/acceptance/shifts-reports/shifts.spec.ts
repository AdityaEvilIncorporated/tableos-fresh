import { test, expect } from '@playwright/test';
import { refundBill } from '../fixtures/bills.ts';
import { cashier, owner, billedTable, pay, Api, uiSignIn } from '../fixtures/api.ts';

export async function closeAnyShift(api: Api) {
  await api.post('/api/shifts/close', { countedCash: 0 });
}

test('open once, payments and refunds feed the expected cash, close shows the difference', async () => {
  const c = await cashier(); const o = await owner();
  try {
    await closeAnyShift(c);
    const open = await c.post('/api/shifts/open', { openingCash: 500000 });
    expect(open.status, open.text).toBeLessThan(300);
    const second = await c.post('/api/shifts/open', { openingCash: 100 });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toMatch(/^A shift is already open \(opened by Arjun at /);

    const a = await billedTable(o);
    expect((await pay(c, a.bill.id, 'cash', 26300)).status).toBeLessThan(300);
    const b = await billedTable(o);
    expect((await pay(c, b.bill.id, 'upi', 10000, { reference: 'U1' })).status).toBeLessThan(300);
    const ref = await refundBill(c, a.bill.id, { amount: 5000, method: 'cash', reason: 'Spill', approverPin: '2222' });
    expect(ref.status, ref.text).toBeLessThan(300);

    const close = await c.post('/api/shifts/close', { countedCash: 520000 });
    expect(close.status, close.text).toBeLessThan(300);
    expect(close.text).toContain('Shift closed');
    const s = close.body.shift ?? close.body;
    expect(s.expected ?? s.expectedCash).toBe(521300);
    expect(s.difference).toBe(-1300);
    const again = await c.post('/api/shifts/close', { countedCash: 1 });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('No shift is open. Open a shift first.');
  } finally { await c.dispose(); await o.dispose(); }
});

test('Shift screen: close shift shows Shift closed', async ({ page }) => {
  const c = await cashier();
  try {
    await closeAnyShift(c);
    expect((await c.post('/api/shifts/open', { openingCash: 100000 })).status).toBeLessThan(300);
    await uiSignIn(page, '1111');
    await page.goto('/shift');
    await page.getByRole('button', { name: 'Close shift' }).click();
    await page.getByLabel(/counted cash|cash/i).first().fill('1000');
    await page.getByRole('button', { name: 'Confirm' }).click();
    await expect(page.getByText('Shift closed')).toBeVisible();
    await expect(page.getByText(/Expected ₹/)).toBeVisible();
    await expect(page.getByText(/Counted ₹/)).toBeVisible();
    await expect(page.getByText(/Difference ₹/)).toBeVisible();
  } finally { await c.dispose(); }
});
