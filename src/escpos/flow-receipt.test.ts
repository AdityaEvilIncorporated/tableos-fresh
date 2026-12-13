import { describe, expect, it } from 'vitest';
import { computeBill, splitAmount } from '../core/gst.ts';
import { formatPaise } from '../core/money.ts';
import { documentLines, encodeDocument, type BillDoc, type KotDoc } from './documents.ts';
import { renderEscpos } from './render.ts';

/**
 * The money and paper of one table's visit, without a server: the lines a QR guest ordered,
 * the kitchen ticket, the GST bill and the paid receipt must agree with each other.
 */
const order = [
  { name: 'Thali', qty: 2, rate: 20000, gstRate: 5, note: 'one without onion' },
  { name: 'Lime Soda', qty: 1, rate: 9000, gstRate: 18, note: null },
];

describe('one table, QR order to paid receipt', () => {
  const totals = computeBill(order.map((l) => ({ amount: l.rate * l.qty, gstRate: l.gstRate })));

  it('bills mixed GST rates with CGST and SGST per rate and rounds to the rupee', () => {
    expect(totals).toMatchObject({ subtotal: 49000, discount: 0, taxable: 49000, cgst: 1810, sgst: 1810, roundOff: -20, total: 52600 });
    expect(totals.taxes).toEqual([
      { rate: 5, taxable: 40000, cgst: 1000, sgst: 1000 },
      { rate: 18, taxable: 9000, cgst: 810, sgst: 810 },
    ]);
    expect(totals.subtotal - totals.discount + totals.cgst + totals.sgst + totals.roundOff).toBe(totals.total);
    expect(totals.total % 100).toBe(0);
    expect(formatPaise(totals.total)).toBe('₹526.00');
  });

  it('prints a kitchen ticket with every line and note, and no prices', () => {
    const kot: KotDoc = {
      type: 'kot', number: 1, table: 'F1', date: '16-09-2026', time: '10:05', staff: 'Sonu',
      lines: order.map((l) => ({ qty: l.qty, name: l.name, note: l.note })),
    };
    const text = renderEscpos(encodeDocument(kot)).join('\n');
    expect(text).toContain('KOT #1   Table F1');
    expect(text).toContain('2 x Thali');
    expect(text).toContain('Note: one without onion');
    expect(text).toContain('1 x Lime Soda');
    expect(text).not.toMatch(/Rs\.|200\.00/);
  });

  it('prints the paid receipt with the same totals as the bill, and change', () => {
    const doc: BillDoc = {
      type: 'bill',
      restaurant: { name: 'Flow Bhojanalaya', address: '1 Station Road, Jaipur 302001', gstin: '08ABCDE1234F1Z5', fssai: '11223344556677' },
      invoiceNumber: 'FLOW/2627/000001', date: '16-09-2026', time: '10:45', table: 'F1',
      lines: order.map((l) => ({ name: l.name, qty: l.qty, rate: l.rate, amount: l.rate * l.qty })),
      subtotal: totals.subtotal, discount: 0, taxes: totals.taxes, roundOff: totals.roundOff, total: totals.total,
      payments: [{ method: 'cash', amount: totals.total }], change: 60000 - totals.total,
    };
    const bytes = encodeDocument(doc);
    expect([...bytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
    const printed = renderEscpos(bytes);
    expect(printed.map((l) => l.trimEnd())).toEqual(documentLines(doc).map((l) => l.text.trimEnd()));
    const text = printed.join('\n');
    for (const s of ['TAX INVOICE', 'GSTIN: 08ABCDE1234F1Z5', 'Invoice: FLOW/2627/000001', 'CGST 2.5%', 'SGST 9%']) expect(text).toContain(s);
    const row = (label: string) => printed.find((l) => l.startsWith(label))!;
    expect(row('Subtotal')).toMatch(/490\.00$/);
    expect(row('Round off')).toMatch(/-0\.20$/);
    expect(row('TOTAL')).toMatch(/Rs\. 526\.00$/);
    expect(row('Paid by Cash')).toMatch(/526\.00$/);
    expect(row('Change')).toMatch(/74\.00$/);
    for (const l of printed) expect(l.length).toBeLessThanOrEqual(48);
  });

  it('splitting the bill between guests adds back up to the total', () => {
    for (const n of [2, 3, 7]) {
      const parts = splitAmount(totals.total, n);
      expect(parts).toHaveLength(n);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(totals.total);
      // Equal parts; the last one takes the leftover paise.
      expect(new Set(parts.slice(0, -1)).size).toBe(1);
      expect(parts[n - 1] - parts[0]).toBeGreaterThanOrEqual(0);
      expect(parts[n - 1] - parts[0]).toBeLessThan(n);
    }
  });
});
