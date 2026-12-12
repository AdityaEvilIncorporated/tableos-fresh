import { test, expect } from '@playwright/test';
import { startDemoHub, startHub, freshDir, hubPin } from '../fixtures/hub.ts';
import { hubBill, cloudBills, invOf, seqOf, freeTable } from '../fixtures/hubflow.ts';
import { addItem, billTable, pay } from '../fixtures/api.ts';

test('at most 14 backups; restoring a backup blocks billing until a sync, then numbering continues past the cloud', async () => {
  const h = await startDemoHub();
  try {
    for (let i = 0; i < 16; i++) await h.backupNow();
    const list = await h.listBackups();
    expect(list.length).toBeGreaterThan(0);
    expect(list.length).toBeLessThanOrEqual(14);

    await hubBill(h);
    await h.sync();
    await h.restoreBackup(list[list.length - 1]);
    await hubPin(h, '1111');
    const tid = await freeTable(h.api);
    await addItem(h.api, tid, 'Paneer Tikka');
    const blocked = await billTable(h.api, tid);
    expect(blocked.status).toBeGreaterThanOrEqual(400);
    expect(blocked.text).toContain('Restored from backup. Connect to the internet once so invoice numbers continue correctly.');

    await h.sync();
    const highest = Math.max(...(await cloudBills()).filter((b) => invOf(b).startsWith('DEMO/')).map((b) => seqOf(invOf(b))));
    const ok = await billTable(h.api, tid);
    expect(ok.status, ok.text).toBeLessThan(300);
    expect(seqOf(invOf(ok.body.bill ?? ok.body))).toBe(highest + 1);
  } finally { await h.stop(); }
});

test('replacement PC restores synced data, continues numbering, and the old PC is disconnected', async () => {
  const oldDir = freshDir();
  const oldHub = await startDemoHub({ dataDir: oldDir });
  let newHub: any;
  try {
    const a = await hubBill(oldHub);
    await pay(oldHub.api, a.bill.id, 'cash', a.bill.total);
    await oldHub.api.post('/api/shifts/close', { countedCash: 0 });
    await oldHub.sync();

    newHub = await startHub({ dataDir: freshDir(), mode: 'restore' });
    await hubPin(newHub, '1111');
    const bills = await newHub.api.get('/api/bills');
    expect(bills.text).toContain(a.invoice);
    const b = await hubBill(newHub);
    expect(seqOf(b.invoice)).toBe(seqOf(a.invoice) + 1);
    await newHub.sync();

    await oldHub.sync();
    expect(await oldHub.syncStatus()).toBe('This PC was replaced by another PC. Contact the owner to reconnect it.');
  } finally { await oldHub.stop(); await newHub?.stop(); }
});
