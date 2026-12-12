import { describe, expect, it } from 'vitest';
import { createClock, formatIstDate, formatIstTime, toBusinessDate, toFinancialYear } from './clock.ts';

describe('clock helpers', () => {
  it('computes Asia/Kolkata business date, date, time, and Indian financial year', () => {
    // 2026-03-31 19:00 UTC is 2026-04-01 00:30 IST -> FY 2627
    const fyRollover = new Date('2026-03-31T19:00:00.000Z');
    expect(toBusinessDate(fyRollover)).toBe('2026-04-01');
    expect(formatIstDate(fyRollover)).toBe('01-04-2026');
    expect(formatIstTime(fyRollover)).toBe('00:30');
    expect(toFinancialYear(fyRollover)).toBe('2627');

    // 2026-03-31 18:00 UTC is 2026-03-31 23:30 IST -> FY 2526
    const beforeFyRollover = new Date('2026-03-31T18:00:00.000Z');
    expect(toBusinessDate(beforeFyRollover)).toBe('2026-03-31');
    expect(formatIstDate(beforeFyRollover)).toBe('31-03-2026');
    expect(formatIstTime(beforeFyRollover)).toBe('23:30');
    expect(toFinancialYear(beforeFyRollover)).toBe('2526');
  });

  it('supports setting and resetting test clock', () => {
    const clock = createClock('2026-12-12T06:00:00.000Z');
    expect(clock.businessDate()).toBe('2026-12-12');
    expect(clock.financialYear()).toBe('2627');

    clock.set('2027-01-15T10:00:00.000Z');
    expect(clock.businessDate()).toBe('2027-01-15');
    expect(clock.financialYear()).toBe('2627');

    clock.reset();
    expect(Math.abs(clock.now().getTime() - Date.now())).toBeLessThan(1000);
  });
});
