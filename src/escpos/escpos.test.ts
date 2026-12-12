import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { center, createTransport, decodeEscpos, encodeDocument, encodeLines, isIPv4, lr, renderEscpos, sendNetwork, toPrintable, wrap } from './index.ts';

describe('escpos encoder and renderer', () => {
  it('round-trips lines with bold and double size', () => {
    const bytes = encodeLines([{ text: 'TABLE T4', size: 2, bold: true }, { text: 'plain' }]);
    expect(decodeEscpos(bytes)).toEqual([
      { text: 'TABLE T4', bold: true, size: 2 },
      { text: 'plain', bold: false, size: 1 },
    ]);
  });
  it('prints plain ASCII only', () => {
    expect(toPrintable('₹263 – Crème brûlée')).toBe('Rs. 263 - Creme brulee');
    expect(renderEscpos(encodeLines([{ text: '日本 ok' }]))).toEqual([' ok']);
  });
  it('lays out within 48 columns', () => {
    expect(center('TAX INVOICE')).toBe(`${' '.repeat(18)}TAX INVOICE`);
    expect(lr('Subtotal', '1,040.00')).toHaveLength(48);
    expect(lr('x'.repeat(60), '9.00')).toHaveLength(48);
    expect(wrap('Paneer Butter Masala With Extra Gravy', 21)).toEqual(['Paneer Butter Masala', 'With Extra Gravy']);
    expect(wrap('Supercalifragilisticexpialidocious', 10)).toEqual(['Supercalif', 'ragilistic', 'expialidoc', 'ious']);
  });
  it('wraps long bill item names and keeps amounts aligned', () => {
    const lines = renderEscpos(
      encodeDocument({
        type: 'bill',
        restaurant: { name: 'A', address: 'B', gstin: '29ABCDE1234F1Z5', fssai: '11223344556677' },
        invoiceNumber: 'X/2627/1', date: '01-01-2027', time: '09:05', table: 'T9',
        lines: [{ name: 'Very Long Special Thali Platter', variant: 'Full', qty: 12, rate: 1234500, amount: 14814000 }],
        subtotal: 14814000, discount: 100, discountLabel: 'Discount 10%', taxes: [{ rate: 18, cgst: 100, sgst: 100 }, { rate: 5, cgst: 1, sgst: 1 }],
        roundOff: -2, total: 14814100, payments: [{ method: 'cash', amount: 14814100 }],
      }),
    );
    expect(lines.some((l) => l.endsWith('1,48,140.00') && l.includes('12'))).toBe(true);
    expect(lines).toContain(lr('Discount 10%', '-1.00'));
    expect(lines).toContain(lr('CGST 9%', '1.00'));
    expect(lines).toContain(lr('Round off', '-0.02'));
    expect(lines).toContain(lr('Paid by Cash', '1,48,141.00'));
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(48);
  });
  it('shows variants and add-ons on kitchen tickets', () => {
    const t = renderEscpos(
      encodeDocument({ type: 'kot', number: 3, table: 'T2', date: '01-01-2027', time: '09:05', staff: 'Ravi', lines: [{ qty: 1, name: 'Butter Naan', addons: ['Extra butter'] }, { qty: 2, name: 'Dal Makhani', variant: 'Half' }] }),
    );
    expect(t).toContain('1 x Butter Naan + Extra butter');
    expect(t).toContain('2 x Dal Makhani (Half)');
  });
  it('validates IPv4 addresses', () => {
    expect(isIPv4('192.168.1.50')).toBe(true);
    for (const bad of ['256.1.1.1', '192.168.1', 'printer.local', '01.2.3.4x']) expect(isIPv4(bad)).toBe(false);
  });
});

describe('transports', () => {
  it('times out a printer that accepts but never reads', async () => {
    const sockets: import('node:net').Socket[] = [];
    const server = createServer((s) => {
      s.pause();
      sockets.push(s);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      // 8 MB will not fit in socket buffers, so the write stalls and the timeout fires.
      await expect(sendNetwork({ host: '127.0.0.1', port, timeoutMs: 300 }, new Uint8Array(8 * 1024 * 1024))).rejects.toThrow(
        `Printer at 127.0.0.1:${port} did not respond within 1 second.`,
      );
    } finally {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  });
  it('refuses network printing outside the hub', async () => {
    const t = createTransport({ allowNetwork: false });
    await expect(t.deliver({ id: 'j', bytes: new Uint8Array() }, { mode: 'network', host: '10.0.0.5' })).rejects.toThrow(
      "Network printing works only from the TableOS Windows app on the outlet's network.",
    );
    await expect(t.deliver({ id: 'j', bytes: new Uint8Array() }, { mode: 'virtual' })).resolves.toBeUndefined();
  });
});
