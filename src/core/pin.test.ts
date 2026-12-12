import { describe, expect, it } from 'vitest';
import { hashPin, newPinKey, pinLookup, verifyPin } from './pin.ts';

describe('PIN hashing', () => {
  it('salts, verifies and rejects', async () => {
    const a = await hashPin('1111');
    const b = await hashPin('1111');
    expect(a).not.toBe(b);
    expect(a).not.toContain('1111');
    expect(await verifyPin('1111', a)).toBe(true);
    expect(await verifyPin('1112', a)).toBe(false);
    expect(await verifyPin('1111', 'garbage')).toBe(false);
  });
  it('only accepts 4 digits', async () => {
    await expect(hashPin('123')).rejects.toThrow(RangeError);
    await expect(hashPin('12a4')).rejects.toThrow(RangeError);
  });
  it('makes a per-outlet lookup key', () => {
    const k1 = newPinKey();
    const k2 = newPinKey();
    expect(pinLookup('1111', k1)).toBe(pinLookup('1111', k1));
    expect(pinLookup('1111', k1)).not.toBe(pinLookup('1111', k2));
    expect(pinLookup('1111', k1)).not.toBe(pinLookup('1112', k1));
  });
});
