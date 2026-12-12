import { describe, expect, it } from 'vitest';
import { formatPaise, formatPrintRupees } from './money.ts';

describe('money helpers', () => {
  it('formats paise with Indian digit grouping and ₹ symbol', () => {
    expect(formatPaise(12345600)).toBe('₹1,23,456.00');
    expect(formatPaise(26250)).toBe('₹262.50');
    expect(formatPaise(0)).toBe('₹0.00');
    expect(formatPaise(50)).toBe('₹0.50');
    expect(formatPaise(10000000)).toBe('₹1,00,000.00');
    expect(formatPaise(1234567890)).toBe('₹1,23,45,678.90');
    expect(formatPaise(-25050)).toBe('-₹250.50');
  });

  it('formats paise for thermal printouts using Rs.', () => {
    expect(formatPrintRupees(26300)).toBe('Rs. 263.00');
    expect(formatPrintRupees(12345600)).toBe('Rs. 1,23,456.00');
    expect(formatPrintRupees(0)).toBe('Rs. 0.00');
    expect(formatPrintRupees(-10400)).toBe('-Rs. 104.00');
  });

  it('throws on non-finite input', () => {
    expect(() => formatPaise(Number.NaN)).toThrow(RangeError);
    expect(() => formatPrintRupees(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
