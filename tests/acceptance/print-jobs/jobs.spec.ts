import { test, expect } from '@playwright/test';
import { owner, cashier, newTable, addItem, send, billTable, billOf, Api, uiSignIn } from '../fixtures/api.ts';

const linesOf = (j: any): string[] => j.preview?.lines ?? j.preview ?? j.lines ?? [];

async function jobs(api: Api): Promise<any[]> {
  const r = await api.get('/api/print-jobs');
  expect(r.status, r.text).toBe(200);
  return r.body.jobs ?? r.body;
}
async function jobFor(api: Api, type: string, needle: string) {
  const j = (await jobs(api)).find((x) => x.type === type && linesOf(x).join('\n').includes(needle));
  expect(j, `${type} job containing ${needle}`).toBeTruthy();
  return j;
}
async function setPrinter(api: Api, body: any) {
  return api.put('/api/settings/printer', body);
}

test('KOT and bill jobs are printed in virtual mode; reprint is marked', async () => {
  const o = await owner();
  try {
    const t = await newTable(o);
    await addItem(o, t.id, 'Paneer Tikka', { qty: 2 });
    await send(o, t.id);
    const kot = await jobFor(o, 'kot', `Table ${t.label}`);
    expect(kot.status).toBe('printed');
    const text = linesOf(kot).join('\n');
    expect(text).toMatch(/KOT #\d+ {3}Table /);
    expect(text).toContain('2 x Paneer Tikka');

    // 2 x Paneer Tikka is Rs. 525.00; the spec's Rs. 263.00 bill is one Paneer Tikka, so bill a second table.
    const t2 = await newTable(o);
    await addItem(o, t2.id, 'Paneer Tikka');
    const b = billOf(await billTable(o, t2.id));
    const inv = b.invoice ?? b.invoiceNumber;
    const bill = await jobFor(o, 'bill', inv);
    const btxt = linesOf(bill);
    expect(btxt.find((l) => l.includes('TOTAL'))).toContain('Rs. 263.00');

    const rp = await o.post(`/api/bills/${b.id}/reprint`);
    expect(rp.status, rp.text).toBeLessThan(300);
    const rj = rp.body.job ?? rp.body;
    expect(linesOf(rj)[0].trim()).toBe('*** REPRINT ***');
  } finally { await o.dispose(); }
});

test('escpos endpoint returns bytes starting ESC @', async () => {
  const o = await owner();
  try {
    const t = await newTable(o);
    await addItem(o, t.id, 'Paneer Tikka');
    await send(o, t.id);
    const kot = await jobFor(o, 'kot', `Table ${t.label}`);
    const r = await o.ctx.get(`/api/print-jobs/${kot.id}/escpos`);
    expect(r.status()).toBe(200);
    const bytes = await r.body();
    expect([...bytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
    const text = bytes.toString('latin1');
    for (const l of linesOf(kot).map((s) => s.trim()).filter(Boolean)) expect(text).toContain(l);
  } finally { await o.dispose(); }
});

test('network mode without a Windows app fails the job, keeps the order, and Retry works after switching back', async () => {
  const o = await owner();
  const MSG = "Network printing works only from the TableOS Windows app on the outlet's network. Switch Settings > Printer to Virtual, or install the Windows app.";
  try {
    expect((await setPrinter(o, { mode: 'network', ip: '192.168.1.50', port: 9100 })).status).toBeLessThan(300);
    try {
      const t = await newTable(o);
      await addItem(o, t.id, 'Paneer Tikka');
      const s = await send(o, t.id);
      expect(s.status, s.text).toBeLessThan(300);
      const failed = await jobFor(o, 'kot', `Table ${t.label}`);
      expect(failed.status).toBe('failed');
      expect(failed.error).toBe(MSG);
      await setPrinter(o, { mode: 'virtual' });
      const rt = await o.post(`/api/print-jobs/${failed.id}/retry`);
      expect(rt.status, rt.text).toBeLessThan(300);
      const after = (await jobs(o)).find((x) => x.id === failed.id);
      expect(after.status).toBe('printed');
    } finally { await setPrinter(o, { mode: 'virtual' }); }
  } finally { await o.dispose(); }
});

test('test print, permissions and IP validation', async () => {
  const o = await owner(), c = await cashier();
  try {
    const r = await o.post('/api/settings/printer/test');
    expect(r.status, r.text).toBeLessThan(300);
    const j = r.body.job ?? r.body;
    expect(j.status).toBe('printed');
    expect(linesOf(j).join('\n')).toContain('TEST PRINT');
    expect((await c.put('/api/settings/printer', { mode: 'virtual' })).status).toBe(403);
    const bad = await setPrinter(o, { mode: 'network', ip: '999.1.1.1', port: 9100 });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('Enter an IPv4 address like 192.168.1.50.');
    const st = await o.get('/api/settings/printer');
    expect(st.status).toBe(200);
    expect(st.body.testedAt ?? st.body.printerTestedAt ?? st.body.printer_tested_at).toBeTruthy();
  } finally { await o.dispose(); await c.dispose(); }
});

test('failed job on /prints shows its error and a Retry button', async ({ page }) => {
  const o = await owner();
  try {
    await setPrinter(o, { mode: 'network', ip: '192.168.1.50', port: 9100 });
    const t = await newTable(o);
    await addItem(o, t.id, 'Paneer Tikka');
    await send(o, t.id);
    await setPrinter(o, { mode: 'virtual' });
    await uiSignIn(page, '9999');
    await page.goto('/prints');
    await expect(page.getByText(/Network printing works only from the TableOS Windows app/).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' }).first()).toBeVisible();
  } finally { await setPrinter(o, { mode: 'virtual' }); await o.dispose(); }
});
