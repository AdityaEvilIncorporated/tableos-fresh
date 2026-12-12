import { describe, expect, it } from 'vitest';
import { businessDate, createClock, financialYear } from './clock.ts';

describe('clock', () => {
  it('starts at a pinned time and can be set and reset', () => {
    const c = createClock('2026-12-12T06:00:00Z');
    expect(Math.abs(c.now().getTime() - Date.parse('2026-12-12T06:00:00Z'))).toBeLessThan(1000);
    c.set('2027-01-01T00:00:00Z');
    expect(c.iso().startsWith('2027-01-01T00:00:0')).toBe(true);
    c.reset();
    expect(Math.abs(c.now().getTime() - Date.now())).toBeLessThan(1000);
    expect(() => c.set('nope')).toThrow(RangeError);
  });
  it('uses the Asia/Kolkata date as the business date', () => {
    expect(businessDate(new Date('2026-12-12T18:29:59Z'))).toBe('2026-12-12');
    expect(businessDate(new Date('2026-12-12T18:30:00Z'))).toBe('2026-12-13');
  });
  it('computes the Indian financial year', () => {
    expect(financialYear(new Date('2026-04-01T00:00:00+05:30'))).toBe('2627');
    expect(financialYear(new Date('2027-03-31T23:59:00+05:30'))).toBe('2627');
    expect(financialYear(new Date('2026-03-31T12:00:00+05:30'))).toBe('2526');
  });
});
