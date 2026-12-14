/**
 * Tax-class model (Wave 0 task 0.5, docs/features/roadmap-waves.md). One bill engine for GST, VAT and exempt lines,
 * prices exclusive or inclusive of tax, and the restaurant's GST regime (regular, composition or unregistered).
 * All amounts are integer paise. Rates are basis points (500 = 5 %).
 *
 * A class code carries its own rate, so a stored code never changes meaning:
 *   gst_<percent>        GST at that rate (0, 5, 12 or 18), added to the price (gst_0, gst_5, gst_12, gst_18; the classes bills use today)
 *   gst_<percent>_incl   GST at that rate, already inside the price
 *   vat_<bp>             state VAT (for alcohol and other goods outside GST), e.g. vat_2000 = 20 %
 *   vat_<bp>_incl        state VAT already inside the price
 *   exempt               no tax
 *
 * GST regime (restaurant setting): only a regular GST registration charges GST. Composition and unregistered
 * restaurants issue a bill of supply with no GST on it. State VAT does not depend on the GST regime.
 * Restaurants supply within their own state, so GST is always CGST + SGST in equal halves (no IGST).
 *
 * Compatibility: for gst_N classes on a regular restaurant the arithmetic is exactly the GST-only code's
 * (src/core/gst.ts halfTax), checked by the golden tests in src/core/tax-golden.test.ts.
 */
import type { Discount } from './gst.ts';

export type TaxKind = 'gst' | 'vat' | 'exempt';
export const TAX_REGIMES = ['regular', 'composition', 'unregistered'] as const;
export type TaxRegime = (typeof TAX_REGIMES)[number];
export const isTaxRegime = (v: unknown): v is TaxRegime => typeof v === 'string' && (TAX_REGIMES as readonly string[]).includes(v);

export interface TaxClass {
  code: string;
  kind: TaxKind;
  /** Basis points: 500 = 5 %. */
  rateBp: number;
  /** The price already contains the tax. */
  inclusive: boolean;
}

/** GST rates a menu item can have today (the database CHECK on gst_rate). */
export const GST_RATES = [0, 5, 12, 18] as const;
/** Classes a menu item can be given today. VAT and tax-inclusive classes are possible but not offered yet. */
export const OFFERED_TAX_CLASSES = ['gst_0', 'gst_5', 'gst_12', 'gst_18', 'exempt'] as const;

const CODE = /^(?:(gst)_(\d{1,2})|(vat)_(\d{1,4}))(_incl)?$|^exempt$/;

/** The class for a code, or null if the code is not a valid class. */
export function parseTaxClass(code: unknown): TaxClass | null {
  if (typeof code !== 'string') return null;
  const m = CODE.exec(code);
  if (!m) return null;
  if (code === 'exempt') return { code, kind: 'exempt', rateBp: 0, inclusive: false };
  const inclusive = Boolean(m[5]);
  if (m[1]) {
    // Only the GST rates restaurant bills use (the gst_rate CHECK); one spelling per rate: gst_5, not gst_05.
    if (!(GST_RATES as readonly number[]).includes(Number(m[2])) || String(Number(m[2])) !== m[2]) return null;
    return { code, kind: 'gst', rateBp: Number(m[2]) * 100, inclusive };
  }
  const rateBp = Number(m[4]);
  if (rateBp < 1 || String(rateBp) !== m[4]) return null;
  return { code, kind: 'vat', rateBp, inclusive };
}

/** Class code for a stored line: its own class, or GST at its gst_rate (every line billed before tax classes). */
export function lineTaxClass(taxClass: string | null | undefined, gstRate: number): TaxClass {
  const c = taxClass ? parseTaxClass(taxClass) : null;
  return c ?? { code: `gst_${gstRate}`, kind: 'gst', rateBp: gstRate * 100, inclusive: false };
}

/** The gst_rate column for a class: its GST rate in whole percent, else 0. */
export const gstRateOf = (c: TaxClass) => (c.kind === 'gst' ? c.rateBp / 100 : 0);

/** Short name for screens and receipts. */
export function taxClassLabel(c: TaxClass): string {
  if (c.kind === 'exempt') return 'Exempt';
  const pct = `${c.rateBp / 100}`;
  return `${c.kind === 'gst' ? 'GST' : 'VAT'} ${pct}%${c.inclusive ? ' incl.' : ''}`;
}

/** Whether a line of this class carries tax on this restaurant's bills. */
export const charges = (c: TaxClass, regime: TaxRegime) => (c.kind === 'gst' ? regime === 'regular' : c.kind === 'vat');

/** Half of taxable × rate, rounded half up to the paisa (CGST or SGST). Same as halfTax for whole-percent rates. */
export const halfTaxBp = (taxable: number, rateBp: number) => Math.floor((taxable * rateBp + 10_000) / 20_000);
/** taxable × rate, rounded half up. */
export const fullTaxBp = (taxable: number, rateBp: number) => Math.floor((taxable * rateBp + 5_000) / 10_000);
/** gross × 10000 / (10000 + rate), rounded half up: the value before tax inside a tax-inclusive price. */
const backOut = (gross: number, rateBp: number) => Math.floor((gross * 20_000 + 10_000 + rateBp) / (2 * (10_000 + rateBp)));

export interface LineTax {
  taxable: number;
  cgst: number;
  sgst: number;
  vat: number;
}

/** Tax on one line after its share of the discount (`gross`: the line amount less discount). */
export function lineTax(gross: number, c: TaxClass, regime: TaxRegime): LineTax {
  if (!charges(c, regime) || c.rateBp === 0) return { taxable: gross, cgst: 0, sgst: 0, vat: 0 };
  if (c.kind === 'gst') {
    if (!c.inclusive) {
      const half = halfTaxBp(gross, c.rateBp);
      return { taxable: gross, cgst: half, sgst: half, vat: 0 };
    }
    // Inclusive: each half is gross × rate / (2 × (10000 + rate)) rounded half up; the value before tax takes
    // what is left, so the line still adds up to the printed price.
    const half = Math.floor((gross * c.rateBp + 10_000 + c.rateBp) / (2 * (10_000 + c.rateBp)));
    return { taxable: gross - 2 * half, cgst: half, sgst: half, vat: 0 };
  }
  if (!c.inclusive) return { taxable: gross, cgst: 0, sgst: 0, vat: fullTaxBp(gross, c.rateBp) };
  const taxable = backOut(gross, c.rateBp);
  return { taxable, cgst: 0, sgst: 0, vat: gross - taxable };
}

export interface TaxBillLineInput {
  /** qty × (unit price + add-ons), as printed on the menu (inclusive classes: tax inside). */
  amount: number;
  taxClass: TaxClass;
}
export interface TaxBillLine extends LineTax {
  amount: number;
  taxClass: string;
  discount: number;
}
export interface GstRow { rate: number; taxable: number; cgst: number; sgst: number }
export interface VatRow { rate: number; taxable: number; vat: number }
export interface TaxBill {
  regime: TaxRegime;
  subtotal: number;
  discount: number;
  taxable: number;
  cgst: number;
  sgst: number;
  vat: number;
  roundOff: number;
  total: number;
  lines: TaxBillLine[];
  /** GST by rate, for bills that charge GST (a regular restaurant). Rates in percent. */
  taxes: GstRow[];
  /** State VAT by rate, in percent. */
  vatTotals: VatRow[];
  /** Value of exempt lines, and of GST lines on a bill of supply. */
  untaxed: number;
}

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

/**
 * A whole bill: the discount is spread over the lines (on the printed price), each line is taxed by its class,
 * and the total is rounded to the rupee.
 */
export function computeTaxBill(input: TaxBillLineInput[], d: Discount | null | undefined, regime: TaxRegime = 'regular'): TaxBill {
  const subtotal = input.reduce((s, l) => s + l.amount, 0);
  const discount = discountPaise(subtotal, d);
  const shares = spreadDiscount(input.map((l) => l.amount), discount);
  const lines = input.map((l, i) => ({ amount: l.amount, taxClass: l.taxClass.code, discount: shares[i], ...lineTax(l.amount - shares[i], l.taxClass, regime) }));
  const sum = (k: keyof LineTax) => lines.reduce((s, l) => s + l[k], 0);
  const [taxable, cgst, sgst, vat] = [sum('taxable'), sum('cgst'), sum('sgst'), sum('vat')];
  const exact = taxable + cgst + sgst + vat;
  const total = Math.floor((exact + 50) / 100) * 100;
  const gst = new Map<number, GstRow>();
  const vats = new Map<number, VatRow>();
  let untaxed = 0;
  for (const [i, l] of lines.entries()) {
    const c = input[i].taxClass;
    if (c.kind === 'gst' && regime === 'regular') {
      const rate = c.rateBp / 100;
      const t = gst.get(rate) ?? { rate, taxable: 0, cgst: 0, sgst: 0 };
      t.taxable += l.taxable;
      t.cgst += l.cgst;
      t.sgst += l.sgst;
      gst.set(rate, t);
    } else if (c.kind === 'vat') {
      const rate = c.rateBp / 100;
      const t = vats.get(rate) ?? { rate, taxable: 0, vat: 0 };
      t.taxable += l.taxable;
      t.vat += l.vat;
      vats.set(rate, t);
    } else untaxed += l.taxable;
  }
  return {
    regime, subtotal, discount, taxable, cgst, sgst, vat, roundOff: total - exact, total, lines,
    taxes: [...gst.values()].sort((a, b) => a.rate - b.rate),
    vatTotals: [...vats.values()].sort((a, b) => a.rate - b.rate),
    untaxed,
  };
}

/** Heading of the printed bill. Only a GST-registered restaurant with a GSTIN issues a tax invoice. */
export function billTitle(regime: TaxRegime, gstin: string | null | undefined): string {
  return regime === 'regular' && gstin ? 'TAX INVOICE' : 'BILL OF SUPPLY';
}
/** Line a composition restaurant must print on every bill (CGST Rules, rule 46). */
export const COMPOSITION_NOTE = 'Composition taxable person, not eligible to collect tax on supplies';
