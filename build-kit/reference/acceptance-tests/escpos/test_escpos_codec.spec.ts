import { test, expect } from '@playwright/test';
import { createServer, Server } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadApp } from '../fixtures/api';

const ROOT = process.env.BS_REPO_ROOT ?? resolve(__dirname, '../../..');
const MOD = ['src/shared/escpos/index.ts', 'src/shared/escpos.ts', 'src/escpos/index.ts', 'packages/escpos/src/index.ts', 'src/server/escpos/index.ts'].map((p) => resolve(ROOT, p));

const sampleBill = {
  type: 'bill',
  restaurant: { name: 'Demo Dhaba', address: '12 MG Road, Bengaluru 560001', gstin: '29ABCDE1234F1Z5', fssai: '11223344556677' },
  invoiceNumber: 'DEMO/2627/000001', date: '14-12-2026', time: '12:30', table: 'T1',
  lines: [{ name: 'Paneer Tikka', qty: 1, rate: 25000, amount: 25000 }],
  subtotal: 25000, discount: 0, taxes: [{ rate: 5, cgst: 625, sgst: 625 }], roundOff: 50, total: 26300,
};

test('bill encoding framing and rendering', async () => {
  const m = await loadApp(MOD);
  const bytes: Uint8Array = m.encodeDocument(sampleBill);
  expect([...bytes.slice(0, 2)]).toEqual([0x1b, 0x40]);
  expect([...bytes.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
  const lines: string[] = m.renderEscpos(bytes);
  const text = lines.join('\n');
  expect(text).toContain('TAX INVOICE');
  expect(text).toContain('Invoice: DEMO/2627/000001');
  expect(text).toContain('CGST 2.5%');
  expect(text).toContain('SGST 2.5%');
  expect(lines.find((l) => l.includes('TOTAL'))).toContain('Rs. 263.00');
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(48);
});

test('KOT, cancel ticket and reprint documents', async () => {
  const m = await loadApp(MOD);
  const kot = { type: 'kot', number: 1, table: 'T1', date: '14-12-2026', time: '12:30', staff: 'Ravi', lines: [{ qty: 2, name: 'Paneer Tikka', note: 'less spicy' }] };
  const t = m.renderEscpos(m.encodeDocument(kot)).join('\n');
  expect(t).toContain('KOT #1   Table T1');
  expect(t).toContain('2 x Paneer Tikka');
  expect(t).toContain('Note: less spicy');
  const cancel = { type: 'cancel', number: 2, table: 'T1', date: '14-12-2026', time: '12:31', staff: 'Ravi', lines: [{ qty: 1, name: 'Paneer Tikka' }], reason: 'Customer changed mind' };
  const c = m.renderEscpos(m.encodeDocument(cancel)).join('\n');
  expect(c).toContain('CANCELLED');
  expect(c).toContain('Customer changed mind');
  for (const doc of [kot, cancel, sampleBill]) {
    const lines: string[] = m.renderEscpos(m.encodeDocument(doc, { reprint: true }));
    expect(lines[0].trim()).toBe('*** REPRINT ***');
  }
});

function fakePrinter() {
  const chunks: Buffer[] = [];
  let done!: () => void;
  const got = new Promise<void>((r) => (done = r));
  const server = createServer((s) => { s.on('data', (d) => chunks.push(d)); s.on('end', done); s.on('close', done); });
  return new Promise<{ server: Server; port: number; got: Promise<void>; data: () => Buffer }>((res) =>
    server.listen(0, '127.0.0.1', () => res({ server, port: (server.address() as any).port, got, data: () => Buffer.concat(chunks) })));
}

test('network transport delivers exact bytes and reports a refused connection', async () => {
  const m = await loadApp(MOD);
  const bytes: Uint8Array = m.encodeDocument(sampleBill);
  const p = await fakePrinter();
  try {
    await m.sendNetwork({ host: '127.0.0.1', port: p.port }, bytes);
    await Promise.race([p.got, new Promise((r) => setTimeout(r, 3000))]);
    expect(p.data().equals(Buffer.from(bytes))).toBe(true);
  } finally { p.server.close(); }
  const closed = await fakePrinter();
  const port = closed.port;
  closed.server.close();
  await expect(m.sendNetwork({ host: '127.0.0.1', port }, bytes)).rejects.toThrow(
    `Printer at 127.0.0.1:${port} refused the connection. Check the printer's IP address in Settings > Printer, then press Retry.`);
});

test('virtual transport writes .bin and .txt', async () => {
  const m = await loadApp(MOD);
  const dir = mkdtempSync(join(tmpdir(), 'escpos-'));
  const bytes: Uint8Array = m.encodeDocument(sampleBill);
  await m.sendVirtual({ dir, id: 'job-1' }, bytes);
  expect(readFileSync(join(dir, 'job-1.bin')).equals(Buffer.from(bytes))).toBe(true);
  const txt = readFileSync(join(dir, 'job-1.txt'), 'utf8').split('\n').map((s) => s.trimEnd()).filter(Boolean);
  expect(txt).toEqual(m.renderEscpos(bytes).map((s: string) => s.trimEnd()).filter(Boolean));
});
