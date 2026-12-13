import { computeTaxBill, lineTaxClass } from './tax.ts';

/** GST bill arithmetic (spec 5, "Tax calculation"). All amounts are integer paise; prices exclude GST. */

export type Discount = { type: 'percent'; value: number } | { type: 'amount'; value: number };

export interface TaxLineInput {
  amount: number; // qty × (unit price + add-ons)
  gstRate: number;
}
export interface TaxLine extends TaxLineInput {
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
}
export interface BillTotals {
  subtotal: number;
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  roundOff: number;
  total: number;
  lines: TaxLine[];
  taxes: { rate: number; taxable: number; cgst: number; sgst: number }[];
}

/** Half of taxable × rate %, rounded half up to the paisa. */
export const halfTax = (taxable: number, rate: number) => Math.floor((taxable * rate + 100) / 200);

export { discountPaise, spreadDiscount } from './tax.ts';

/**
 * A GST bill on a regular restaurant, in the shape the GST-only code returned. The arithmetic lives in the tax-class
 * model (src/core/tax.ts); src/core/tax-golden.test.ts keeps the results identical to the GST-only code.
 */
export function computeBill(input: TaxLineInput[], d?: Discount | null): BillTotals {
  const t = computeTaxBill(input.map((l) => ({ amount: l.amount, taxClass: lineTaxClass(null, l.gstRate) })), d);
  return {
    subtotal: t.subtotal, discount: t.discount, taxable: t.taxable, cgst: t.cgst, sgst: t.sgst, roundOff: t.roundOff, total: t.total,
    lines: input.map((l, i) => ({ ...l, discount: t.lines[i].discount, taxable: t.lines[i].taxable, cgst: t.lines[i].cgst, sgst: t.lines[i].sgst })),
    taxes: t.taxes,
  };
}

/** Split an amount into n equal parts; the last part takes the leftover paise. */
export function splitAmount(amount: number, n: number): number[] {
  const each = Math.floor(amount / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? amount - each * (n - 1) : each));
}
