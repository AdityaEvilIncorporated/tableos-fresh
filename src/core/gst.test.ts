import { describe, expect, it } from 'vitest';
import { computeBill, discountPaise, halfTax, splitAmount, spreadDiscount } from './gst.ts';

describe('GST bill arithmetic', () => {
  it('spec example 1: one Paneer Tikka', () => {
    const b = computeBill([{ amount: 25000, gstRate: 5 }]);
    expect([b.subtotal, b.discount, b.cgst, b.sgst, b.roundOff, b.total]).toEqual([25000, 0, 625, 625, 50, 26300]);
  });

  it('spec example 2: 2 × Paneer Tikka + Butter Naan with Extra butter, 10 % off', () => {
    const b = computeBill([{ amount: 50000, gstRate: 5 }, { amount: 7500, gstRate: 5 }], { type: 'percent', value: 10 });
    expect([b.subtotal, b.discount, b.taxable, b.cgst, b.sgst, b.roundOff, b.total]).toEqual([57500, 5750, 51750, 1294, 1294, -38, 54300]);
  });

  it('rounds tax half up, totals to the nearest rupee with 50 paise up', () => {
    expect(halfTax(100, 5)).toBe(3); // 2.5 → 3
    expect(halfTax(99, 5)).toBe(2); // 2.475 → 2
    expect(computeBill([{ amount: 4950, gstRate: 0 }]).total).toBe(5000);
    expect(computeBill([{ amount: 4949, gstRate: 0 }]).total).toBe(4900);
  });

  it('percentage discount rounds half up; flat discounts are as given', () => {
    expect(discountPaise(105, { type: 'percent', value: 10 })).toBe(11); // 10.5 → 11
    expect(discountPaise(104, { type: 'percent', value: 10 })).toBe(10);
    expect(discountPaise(5000, { type: 'amount', value: 1234 })).toBe(1234);
  });

  it('spreads the discount by amount and gives leftovers to the largest lines first', () => {
    expect(spreadDiscount([100, 100, 100], 10)).toEqual([4, 3, 3]);
    expect(spreadDiscount([100, 300], 5)).toEqual([1, 4]);
    expect(spreadDiscount([0, 0], 0)).toEqual([0, 0]);
    const parts = spreadDiscount([333, 667, 1], 100);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('reports one CGST/SGST pair per rate', () => {
    const b = computeBill([{ amount: 10000, gstRate: 18 }, { amount: 20000, gstRate: 5 }, { amount: 1000, gstRate: 5 }]);
    expect(b.taxes).toEqual([
      { rate: 5, taxable: 21000, cgst: 525, sgst: 525 },
      { rate: 18, taxable: 10000, cgst: 900, sgst: 900 },
    ]);
  });

  it('splits equally with leftover paise on the last part', () => {
    expect(splitAmount(26300, 3)).toEqual([8766, 8766, 8768]);
    expect(splitAmount(100, 1)).toEqual([100]);
  });
});
