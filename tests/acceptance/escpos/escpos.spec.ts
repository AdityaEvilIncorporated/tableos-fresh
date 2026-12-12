import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { encodeDocument, renderEscpos, sendNetwork, sendVirtual, type BillDoc } from '../../../src/escpos/index.ts';
import { ReceiptPreview } from '../../../src/web/components/receipt-preview.ts';

const sampleBill: BillDoc = {
  type: 'bill',
  restaurant: { name: 'Demo Dhaba', address: '12 MG Road, Bengaluru 560001', gstin: '29ABCDE1234F1Z5', fssai: '11223344556677' },
  invoiceNumber: 'DEMO/2627/000001', date: '14-12-2026', time: '12:30', table: 'T1',
  lines: [{ name: 'Paneer Tikka', qty: 1, rate: 25000, amount: 25000 }],
  subtotal: 25000, discount: 0, taxes: [{ rate: 5, cgst: 625, sgst: 625 }], roundOff: 50, total: 26300,
};

test('bill encoding framing and rendering', () => {
  const bytes = encodeDocument(sampleBill);
  expect([...bytes.slice(0, 2)]).toEqual([0x1b, 0x40]);
  expect([...bytes.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
  const lines = renderEscpos(bytes);
  const text = lines.join('\n');
  expect(text).toContain('TAX INVOICE');
  expect(text).toContain('Invoice: DEMO/2627/000001');
  expect(text).toContain('GSTIN: 29ABCDE1234F1Z5');
  expect(text).toContain('CGST 2.5%');
  expect(text).toContain('SGST 2.5%');
  expect(lines.find((l) => l.includes('TOTAL'))).toContain('Rs. 263.00');
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(48);
});

test('KOT, cancel ticket and reprint documents', () => {
  const kot = { type: 'kot' as const, number: 1, table: 'T1', date: '14-12-2026', time: '12:30', staff: 'Ravi', lines: [{ qty: 2, name: 'Paneer Tikka', note: 'less spicy' }] };
  const t = renderEscpos(encodeDocument(kot)).join('\n');
  expect(t).toContain('KOT #1   Table T1');
  expect(t).toContain('2 x Paneer Tikka');
  expect(t).toContain('Note: less spicy');
  expect(t).not.toMatch(/Rs\.|250\.00/); // kitchen tickets carry no prices
  const cancel = { ...kot, type: 'cancel' as const, number: 2, lines: [{ qty: 1, name: 'Paneer Tikka' }], reason: 'Customer changed mind' };
  const c = renderEscpos(encodeDocument(cancel)).join('\n');
  expect(c).toContain('CANCELLED');
  expect(c).toContain('Customer changed mind');
  for (const doc of [kot, cancel, sampleBill]) {
    expect(renderEscpos(encodeDocument(doc, { reprint: true }))[0].trim()).toBe('*** REPRINT ***');
  }
  const tp = renderEscpos(encodeDocument({ type: 'test', outlet: 'Demo Dhaba', date: '14-12-2026', time: '12:30' })).join('\n');
  expect(tp).toContain('TEST PRINT');
  expect(tp).toContain('Demo Dhaba');
  expect(tp).toContain('12:30');
});

function fakePrinter() {
  const chunks: Buffer[] = [];
  let done!: () => void;
  const got = new Promise<void>((r) => (done = r));
  const server = createServer((s) => {
    s.on('data', (d) => chunks.push(d));
    s.on('end', done);
    s.on('close', done);
  });
  return new Promise<{ server: Server; port: number; got: Promise<void>; data: () => Buffer }>((res) =>
    server.listen(0, '127.0.0.1', () => res({ server, port: (server.address() as { port: number }).port, got, data: () => Buffer.concat(chunks) })),
  );
}

test('network transport delivers exact bytes and reports a refused connection', async () => {
  const bytes = encodeDocument(sampleBill);
  const p = await fakePrinter();
  try {
    await sendNetwork({ host: '127.0.0.1', port: p.port }, bytes);
    await Promise.race([p.got, new Promise((r) => setTimeout(r, 3000))]);
    expect(p.data().equals(Buffer.from(bytes))).toBe(true);
  } finally {
    p.server.close();
  }
  const closed = await fakePrinter();
  const port = closed.port;
  closed.server.close();
  await expect(sendNetwork({ host: '127.0.0.1', port }, bytes)).rejects.toThrow(
    `Printer at 127.0.0.1:${port} refused the connection. Check the printer's IP address in Settings > Printer, then press Retry.`,
  );
});

test('virtual transport writes .bin and .txt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'escpos-'));
  const bytes = encodeDocument(sampleBill);
  await sendVirtual({ dir, id: 'job-1' }, bytes);
  expect(readFileSync(join(dir, 'job-1.bin')).equals(Buffer.from(bytes))).toBe(true);
  const txt = readFileSync(join(dir, 'job-1.txt'), 'utf8').split('\n').map((s) => s.trimEnd()).filter(Boolean);
  expect(txt).toEqual(renderEscpos(bytes).map((s) => s.trimEnd()).filter(Boolean));
});

test('receipt preview exposes "80 mm print preview" with the given lines', () => {
  const lines = ['KOT #1   Table T1', '2 x Paneer Tikka', 'Note: less spicy'];
  const html = renderToStaticMarkup(createElement(ReceiptPreview, { lines }));
  expect(html).toContain('aria-label="80 mm print preview"');
  for (const l of lines) expect(html).toContain(l);
});
