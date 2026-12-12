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

/** Discount in paise: percent of the subtotal rounded half up, or a flat amount. */
export function discountPaise(subtotal: number, d: Discount | null | undefined): number {
  if (!d) return 0;
  if (d.type === 'percent') return Math.floor((subtotal * d.value + 50) / 100);
  return d.value;
}

/** Spread a discount over lines in proportion to their amounts (rounded down), leftovers to the largest lines first. */
export function spreadDiscount(amounts: number[], discount: number): number[] {
  const subtotal = amounts.reduce((a, b) => a + b, 0);
  if (!discount || !subtotal) return amounts.map(() => 0);
  const parts = amounts.map((a) => Math.floor((discount * a) / subtotal));
  let left = discount - parts.reduce((a, b) => a + b, 0);
  const order = amounts.map((a, i) => i).sort((i, j) => amounts[j] - amounts[i] || i - j);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) parts[order[k]]++;
  return parts;
}

export function computeBill(input: TaxLineInput[], d?: Discount | null): BillTotals {
  const subtotal = input.reduce((s, l) => s + l.amount, 0);
  const discount = discountPaise(subtotal, d);
  const shares = spreadDiscount(input.map((l) => l.amount), discount);
  const lines = input.map((l, i) => {
    const taxable = l.amount - shares[i];
    const half = halfTax(taxable, l.gstRate);
    return { ...l, discount: shares[i], taxable, cgst: half, sgst: half };
  });
  const taxable = lines.reduce((s, l) => s + l.taxable, 0);
  const cgst = lines.reduce((s, l) => s + l.cgst, 0);
  const sgst = lines.reduce((s, l) => s + l.sgst, 0);
  const exact = taxable + cgst + sgst;
  const total = Math.floor((exact + 50) / 100) * 100;
  const byRate = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number }>();
  for (const l of lines) {
    const t = byRate.get(l.gstRate) ?? { rate: l.gstRate, taxable: 0, cgst: 0, sgst: 0 };
    t.taxable += l.taxable;
    t.cgst += l.cgst;
    t.sgst += l.sgst;
    byRate.set(l.gstRate, t);
  }
  return {
    subtotal, discount, taxable, cgst, sgst, roundOff: total - exact, total, lines,
    taxes: [...byRate.values()].sort((a, b) => a.rate - b.rate),
  };
}

/** Split an amount into n equal parts; the last part takes the leftover paise. */
export function splitAmount(amount: number, n: number): number[] {
  const each = Math.floor(amount / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? amount - each * (n - 1) : each));
}
