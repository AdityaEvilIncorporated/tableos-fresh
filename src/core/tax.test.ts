import { describe, expect, it } from 'vitest';
import { computeBill } from './gst.ts';
import { goldenCases } from './tax-golden.test.ts';
import {
  billTitle, charges, computeTaxBill, gstRateOf, lineTax, lineTaxClass, parseTaxClass, taxClassLabel, TAX_REGIMES, type TaxClass,
} from './tax.ts';

const cls = (code: string) => parseTaxClass(code)!;

describe('tax classes', () => {
  it('parses the class codes, with the rate in the code', () => {
    expect(parseTaxClass('gst_5')).toEqual({ code: 'gst_5', kind: 'gst', rateBp: 500, inclusive: false });
    expect(parseTaxClass('gst_18_incl')).toEqual({ code: 'gst_18_incl', kind: 'gst', rateBp: 1800, inclusive: true });
    expect(parseTaxClass('gst_0')).toEqual({ code: 'gst_0', kind: 'gst', rateBp: 0, inclusive: false });
    expect(parseTaxClass('vat_2000')).toEqual({ code: 'vat_2000', kind: 'vat', rateBp: 2000, inclusive: false });
    expect(parseTaxClass('vat_2250_incl')).toEqual({ code: 'vat_2250_incl', kind: 'vat', rateBp: 2250, inclusive: true });
    expect(parseTaxClass('exempt')).toEqual({ code: 'exempt', kind: 'exempt', rateBp: 0, inclusive: false });
    for (const bad of ['gst_7', 'gst_05', 'gst_28', 'vat_0', 'vat_020', 'vat_12345', 'exempt_incl', 'GST_5', '', null, 5]) expect(parseTaxClass(bad), String(bad)).toBeNull();
  });

  it('a line without a class is GST at its gst_rate (every bill before tax classes)', () => {
    for (const r of [0, 5, 12, 18]) expect(lineTaxClass(null, r)).toEqual(cls(`gst_${r}`));
    expect(lineTaxClass('exempt', 0).kind).toBe('exempt');
    expect(lineTaxClass('nonsense', 5)).toEqual(cls('gst_5'));
    expect(gstRateOf(cls('gst_12_incl'))).toBe(12);
    expect(gstRateOf(cls('vat_2000'))).toBe(0);
    expect(['GST 5%', 'GST 18% incl.', 'VAT 22.5%', 'Exempt'].map((l, i) => [l, taxClassLabel(cls(['gst_5', 'gst_18_incl', 'vat_2250', 'exempt'][i]))])).toEqual(
      ['GST 5%', 'GST 18% incl.', 'VAT 22.5%', 'Exempt'].map((l) => [l, l]),
    );
  });

  it('only a regular GST registration charges GST; VAT is charged whatever the GST regime', () => {
    expect(TAX_REGIMES.map((r) => charges(cls('gst_5'), r))).toEqual([true, false, false]);
    expect(TAX_REGIMES.map((r) => charges(cls('vat_2000'), r))).toEqual([true, true, true]);
    expect(TAX_REGIMES.map((r) => charges(cls('exempt'), r))).toEqual([false, false, false]);
    expect(billTitle('regular', '29ABCDE1234F1Z5')).toBe('TAX INVOICE');
    expect(billTitle('regular', null)).toBe('BILL OF SUPPLY');
    expect(billTitle('composition', '29ABCDE1234F1Z5')).toBe('BILL OF SUPPLY');
    expect(billTitle('unregistered', null)).toBe('BILL OF SUPPLY');
  });
});

describe('line tax', () => {
  it('exclusive GST: equal halves rounded half up, as before', () => {
    expect(lineTax(100, cls('gst_5'), 'regular')).toEqual({ taxable: 100, cgst: 3, sgst: 3, vat: 0 }); // 2.5 → 3
    expect(lineTax(99, cls('gst_5'), 'regular')).toEqual({ taxable: 99, cgst: 2, sgst: 2, vat: 0 });
    expect(lineTax(9000, cls('gst_18'), 'regular')).toEqual({ taxable: 9000, cgst: 810, sgst: 810, vat: 0 });
  });

  it('inclusive GST: the price stays the price; equal halves; the line adds up exactly', () => {
    // ₹105 including 5 %: ₹100 + 2.50 + 2.50.
    expect(lineTax(10500, cls('gst_5_incl'), 'regular')).toEqual({ taxable: 10000, cgst: 250, sgst: 250, vat: 0 });
    // ₹118 including 18 %: ₹100 + 9 + 9.
    expect(lineTax(11800, cls('gst_18_incl'), 'regular')).toEqual({ taxable: 10000, cgst: 900, sgst: 900, vat: 0 });
    for (let gross = 0; gross < 30_000; gross += 7) {
      for (const c of ['gst_5_incl', 'gst_12_incl', 'gst_18_incl']) {
        const t = lineTax(gross, cls(c), 'regular');
        expect(t.taxable + t.cgst + t.sgst, `${c} ${gross}`).toBe(gross);
        expect(t.cgst).toBe(t.sgst);
        // Within a paisa of the exact tax inside the price.
        const exact = gross - (gross * 10_000) / (10_000 + cls(c).rateBp);
        expect(Math.abs(t.cgst + t.sgst - exact), `${c} ${gross}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('VAT exclusive and inclusive', () => {
    expect(lineTax(50000, cls('vat_2000'), 'regular')).toEqual({ taxable: 50000, cgst: 0, sgst: 0, vat: 10000 });
    expect(lineTax(333, cls('vat_2250'), 'composition')).toEqual({ taxable: 333, cgst: 0, sgst: 0, vat: 75 }); // 74.925 → 75
    expect(lineTax(12000, cls('vat_2000_incl'), 'unregistered')).toEqual({ taxable: 10000, cgst: 0, sgst: 0, vat: 2000 });
    for (let gross = 0; gross < 20_000; gross += 13) {
      const t = lineTax(gross, cls('vat_2250_incl'), 'regular');
      expect(t.taxable + t.vat).toBe(gross);
    }
  });

  it('exempt, nil-rated and GST on a bill of supply carry no tax', () => {
    expect(lineTax(12345, cls('exempt'), 'regular')).toEqual({ taxable: 12345, cgst: 0, sgst: 0, vat: 0 });
    expect(lineTax(12345, cls('gst_0'), 'regular')).toEqual({ taxable: 12345, cgst: 0, sgst: 0, vat: 0 });
    expect(lineTax(12345, cls('gst_18'), 'composition')).toEqual({ taxable: 12345, cgst: 0, sgst: 0, vat: 0 });
    expect(lineTax(12345, cls('gst_18_incl'), 'unregistered')).toEqual({ taxable: 12345, cgst: 0, sgst: 0, vat: 0 });
  });
});

describe('bills on the tax-class model', () => {
  it('GST-only bills on a regular restaurant are exactly the GST-only code (every golden case)', () => {
    for (const c of goldenCases()) {
      const old = computeBill(c.lines, c.discount);
      const t = computeTaxBill(c.lines.map((l) => ({ amount: l.amount, taxClass: lineTaxClass(null, l.gstRate) })), c.discount);
      expect([t.subtotal, t.discount, t.taxable, t.cgst, t.sgst, t.roundOff, t.total, t.vat]).toEqual([
        old.subtotal, old.discount, old.taxable, old.cgst, old.sgst, old.roundOff, old.total, 0,
      ]);
      expect(t.taxes).toEqual(old.taxes);
      expect(t.vatTotals).toEqual([]);
    }
  });

  /** A bar at level 5: food at 5 %, a mocktail at 18 %, packaged water exempt, liquor under state VAT. */
  const bar: { amount: number; taxClass: TaxClass }[] = [
    { amount: 2 * 32000, taxClass: cls('gst_5') },
    { amount: 18000, taxClass: cls('gst_18') },
    { amount: 4000, taxClass: cls('exempt') },
    { amount: 3 * 45000, taxClass: cls('vat_2000') },
  ];

  it('a mixed food and liquor bill: GST rows, a VAT row, exempt value apart, one total', () => {
    const t = computeTaxBill(bar, { type: 'percent', value: 10 }, 'regular');
    expect(t.subtotal).toBe(221000);
    expect(t.discount).toBe(22100);
    expect(t.lines.map((l) => l.discount)).toEqual([6400, 1800, 400, 13500]);
    expect(t.taxes).toEqual([
      { rate: 5, taxable: 57600, cgst: 1440, sgst: 1440 },
      { rate: 18, taxable: 16200, cgst: 1458, sgst: 1458 },
    ]);
    expect(t.vatTotals).toEqual([{ rate: 20, taxable: 121500, vat: 24300 }]);
    expect(t.untaxed).toBe(3600);
    expect([t.taxable, t.cgst, t.sgst, t.vat]).toEqual([198900, 2898, 2898, 24300]);
    const exact = 198900 + 2898 + 2898 + 24300; // 228996
    expect(t.total).toBe(229000);
    expect(t.roundOff).toBe(t.total - exact);
  });

  it('the same bill under composition and unregistered: no GST, VAT still charged', () => {
    for (const regime of ['composition', 'unregistered'] as const) {
      const t = computeTaxBill(bar, { type: 'percent', value: 10 }, regime);
      expect([t.cgst, t.sgst, t.taxes]).toEqual([0, 0, []]);
      expect(t.vatTotals).toEqual([{ rate: 20, taxable: 121500, vat: 24300 }]);
      expect(t.untaxed).toBe(57600 + 16200 + 3600);
      expect(t.total).toBe(Math.floor((198900 + 24300 + 50) / 100) * 100);
    }
    const food = computeTaxBill([{ amount: 49000, taxClass: cls('gst_5') }], null, 'composition');
    expect([food.taxable, food.total, food.roundOff]).toEqual([49000, 49000, 0]);
  });

  it('tax-inclusive lines: the guest pays the menu price', () => {
    const t = computeTaxBill([{ amount: 10500, taxClass: cls('gst_5_incl') }, { amount: 11800, taxClass: cls('gst_18_incl') }], null, 'regular');
    expect(t.total).toBe(22300);
    expect(t.roundOff).toBe(0);
    expect(t.taxes).toEqual([
      { rate: 5, taxable: 10000, cgst: 250, sgst: 250 },
      { rate: 18, taxable: 10000, cgst: 900, sgst: 900 },
    ]);
    // Discount comes off the printed price first, then tax is taken out of what is left.
    const d = computeTaxBill([{ amount: 10500, taxClass: cls('gst_5_incl') }], { type: 'amount', value: 500 }, 'regular');
    expect(d.lines[0]).toMatchObject({ discount: 500, taxable: 9524, cgst: 238, sgst: 238 });
    expect(d.total).toBe(10000);
  });

  it('totals always add up: lines to the bill, tax inside or on top, rounding to the rupee', () => {
    let seed = 7;
    const r = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const codes = ['gst_0', 'gst_5', 'gst_12', 'gst_18', 'gst_5_incl', 'gst_18_incl', 'vat_2000', 'vat_2250_incl', 'exempt'];
    for (let i = 0; i < 2000; i++) {
      const lines = Array.from({ length: 1 + Math.floor(r() * 10) }, () => ({ amount: Math.floor(r() * 200_000), taxClass: cls(codes[Math.floor(r() * codes.length)]) }));
      const sub = lines.reduce((a, l) => a + l.amount, 0);
      const d = r() < 0.5 ? null : r() < 0.5 ? { type: 'percent' as const, value: Math.floor(r() * 101) } : { type: 'amount' as const, value: Math.floor(r() * sub) };
      const regime = TAX_REGIMES[Math.floor(r() * 3)];
      const t = computeTaxBill(lines, d, regime);
      const inside = t.lines.filter((l) => l.taxClass.endsWith('_incl')).reduce((a, l) => a + l.cgst + l.sgst + l.vat, 0);
      expect(t.taxable + inside).toBe(t.subtotal - t.discount);
      expect(t.total).toBe(t.taxable + t.cgst + t.sgst + t.vat + t.roundOff);
      expect(t.total % 100).toBe(0);
      expect(Math.abs(t.roundOff)).toBeLessThanOrEqual(50);
      expect(t.taxes.reduce((a, x) => a + x.cgst, 0)).toBe(t.cgst);
      expect(t.vatTotals.reduce((a, x) => a + x.vat, 0)).toBe(t.vat);
      expect(t.taxes.reduce((a, x) => a + x.taxable, 0) + t.vatTotals.reduce((a, x) => a + x.taxable, 0) + t.untaxed).toBe(t.taxable);
      if (regime !== 'regular') expect(t.cgst + t.sgst).toBe(0);
    }
  });
});
