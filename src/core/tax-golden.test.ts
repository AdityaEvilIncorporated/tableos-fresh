import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encodeDocument, type BillDoc } from '../escpos/documents.ts';
import { computeBill, type Discount } from './gst.ts';

/**
 * Golden bills: GST results and printed receipts recorded from the GST-only code (main at PR #24, before the
 * tax-class model). Every case must still give exactly the same totals and the same receipt bytes.
 * Regenerate only on purpose: GOLDEN_WRITE=1 npx vitest run src/core/tax-golden.test.ts
 */
const FILE = join(dirname(fileURLToPath(import.meta.url)), '__golden__', 'gst-bills.json');

/** Small seeded generator so the cases never change. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function goldenCases() {
  const r = rng(20261213);
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)];
  const cases: { lines: { amount: number; gstRate: number }[]; discount: Discount | null }[] = [
    { lines: [{ amount: 25000, gstRate: 5 }], discount: null },
    { lines: [{ amount: 100, gstRate: 5 }], discount: null },
    { lines: [{ amount: 99, gstRate: 5 }], discount: null },
    { lines: [{ amount: 4950, gstRate: 0 }], discount: null },
    { lines: [{ amount: 4949, gstRate: 0 }], discount: null },
    { lines: [{ amount: 50000, gstRate: 5 }, { amount: 7500, gstRate: 5 }], discount: { type: 'percent', value: 10 } },
    { lines: [{ amount: 10000, gstRate: 18 }, { amount: 20000, gstRate: 5 }, { amount: 1000, gstRate: 5 }], discount: null },
    { lines: [{ amount: 40000, gstRate: 5 }, { amount: 9000, gstRate: 18 }], discount: null },
    { lines: [{ amount: 1, gstRate: 18 }, { amount: 1, gstRate: 12 }], discount: { type: 'amount', value: 1 } },
    { lines: [{ amount: 33333, gstRate: 12 }, { amount: 33333, gstRate: 12 }, { amount: 33334, gstRate: 12 }], discount: { type: 'amount', value: 100 } },
    { lines: [{ amount: 25000, gstRate: 5 }], discount: { type: 'percent', value: 100 } },
  ];
  for (let i = 0; i < 400; i++) {
    const n = 1 + Math.floor(r() * 12);
    const lines = Array.from({ length: n }, () => ({ amount: (1 + Math.floor(r() * 9)) * (100 + Math.floor(r() * 99_900)), gstRate: pick([0, 5, 5, 5, 12, 18, 18]) }));
    const subtotal = lines.reduce((a, l) => a + l.amount, 0);
    const k = r();
    const discount: Discount | null =
      k < 0.5 ? null : k < 0.8 ? { type: 'percent', value: Math.floor(r() * 101) } : { type: 'amount', value: Math.floor(r() * subtotal) };
    cases.push({ lines, discount });
  }
  return cases;
}

function receipt(lines: { amount: number; gstRate: number }[], d: Discount | null, i: number) {
  const t = computeBill(lines, d);
  const doc: BillDoc = {
    type: 'bill',
    restaurant: i % 3 === 2 ? { name: 'Golden Dhaba', address: '1 Ring Road, Jaipur 302001', gstin: null, fssai: null }
      : { name: 'Golden Dhaba', address: '1 Ring Road, Jaipur 302001', gstin: '08ABCDE1234F1Z5', fssai: '11223344556677' },
    invoiceNumber: `GOLD/2627/${String(i + 1).padStart(6, '0')}`,
    date: '17-09-2026',
    time: '13:05',
    table: `T${(i % 30) + 1}`,
    lines: lines.map((l, k) => ({ name: `Item ${k + 1} at ${l.gstRate}%`, variant: k % 4 === 3 ? 'Full' : null, qty: 1 + (k % 3), rate: l.amount, amount: l.amount })),
    subtotal: t.subtotal,
    discount: t.discount,
    discountLabel: d?.type === 'percent' ? `Discount ${d.value}%` : 'Discount',
    taxes: t.taxes.map((x) => ({ rate: x.rate, cgst: x.cgst, sgst: x.sgst })),
    roundOff: t.roundOff,
    total: t.total,
    payments: i % 2 ? [{ method: 'cash', amount: t.total }] : [],
    void: i % 17 === 5,
    test: i % 29 === 7,
  };
  return createHash('sha256').update(encodeDocument(doc)).digest('hex');
}

function record() {
  // Hand-picked cases keep their totals readable; the generated ones keep a hash of the cases and their totals.
  return goldenCases().map((c, i) => {
    const totals = computeBill(c.lines, c.discount);
    const hash = createHash('sha256').update(JSON.stringify([c, totals])).digest('hex');
    return i < 11 ? { case: c, totals, receipt: receipt(c.lines, c.discount, i) } : { hash, receipt: receipt(c.lines, c.discount, i) };
  });
}

describe('golden GST bills (identical to the GST-only code)', () => {
  if (process.env.GOLDEN_WRITE === '1') {
    it('writes the golden file', () => {
      mkdirSync(dirname(FILE), { recursive: true });
      writeFileSync(FILE, `${JSON.stringify(record())}\n`);
    });
    return;
  }
  it('has a golden file', () => expect(existsSync(FILE)).toBe(true));
  const golden = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as ReturnType<typeof record>) : [];
  const now = record();

  it('gives the same totals, lines and tax rows for every case', () => {
    expect(now.length).toBe(golden.length);
    for (const [i, g] of golden.entries()) {
      const { receipt: _r, ...want } = g;
      const { receipt: _n, ...got } = now[i];
      expect(got, `case ${i}`).toEqual(want);
    }
  });
  it('prints byte-for-byte the same receipts', () => {
    for (const [i, g] of golden.entries()) expect(now[i].receipt, `case ${i}`).toBe(g.receipt);
  });
});
