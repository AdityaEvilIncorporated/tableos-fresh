import { describe, expect, it } from 'vitest';
import { formatPaise, formatPrintRupees, parseRupees } from './money.ts';

describe('money', () => {
  it('formats paise with Indian grouping', () => {
    expect(formatPaise(12345600)).toBe('₹1,23,456.00');
    expect(formatPaise(26250)).toBe('₹262.50');
    expect(formatPaise(0)).toBe('₹0.00');
    expect(formatPaise(5)).toBe('₹0.05');
    expect(formatPaise(1234567890)).toBe('₹1,23,45,678.90');
    expect(formatPaise(-50000)).toBe('-₹500.00');
  });
  it('formats print amounts with Rs.', () => {
    expect(formatPrintRupees(26300)).toBe('Rs. 263.00');
    expect(formatPrintRupees(12345600)).toBe('Rs. 1,23,456.00');
  });
  it('rejects fractional paise', () => {
    expect(() => formatPaise(1.5)).toThrow(RangeError);
  });
  it('parses rupee input', () => {
    expect(parseRupees('262.5')).toBe(26250);
    expect(parseRupees('₹1,23,456')).toBe(12345600);
    expect(parseRupees('abc')).toBeNull();
  });
});
