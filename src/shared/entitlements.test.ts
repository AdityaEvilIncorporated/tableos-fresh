import { describe, expect, it } from 'vitest';
import { keyIdOf, signText, signingKey, verifyText } from '../core/feature-signing.ts';
import { BASIC_BANNER, evaluateEntitlements, type EntitlementPayload, type EvaluateInput } from './entitlements.ts';
import { FEATURES, resolveFeatures } from './features.ts';

const DAY = 86_400_000;
const T0 = Date.parse('2027-03-01T00:00:00Z');
const OUTLET = '11111111-1111-4111-8111-111111111111';

function snapshot(level: number, addons: string[], settings: Record<string, boolean> = {}, killed: string[] = []) {
  const r = resolveFeatures({ level, grandfathered: false, addons, overrides: {}, settings, killed: Object.fromEntries(killed.map((k) => [k, 'x'])) });
  const p: EntitlementPayload = {
    v: 1, restaurantId: 'r', outletId: OUTLET, terminalId: 't', version: 1, issuedAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 14 * DAY).toISOString(),
    level, businessType: null, addons, planState: 'active', killed,
    features: Object.fromEntries(FEATURES.map((f) => [f.key, { on: r[f.key].on, reason: r[f.key].reason }])), limits: { outlets: null, staff: null, tills: null },
  };
  const text = JSON.stringify(p);
  return { payload: text, signature: signText(text), publicKey: signingKey().publicKey, keyId: signingKey().keyId };
}
const input = (over: Partial<EvaluateInput>): EvaluateInput => ({
  signed: snapshot(5, ['cafe', 'outlet', 'bar']), seen: true, outletId: OUTLET, now: new Date(T0), receivedAt: new Date(T0), highWater: null, online: true, verify: verifyText, ...over,
});
const on = (e: ReturnType<typeof evaluateEntitlements>) => FEATURES.filter((f) => e.resolved[f.key].on).map((f) => f.key);

describe('entitlement snapshot signing', () => {
  it('signs with Ed25519 from FEATURE_SIGNING_KEY; any change to the text or a different key fails', () => {
    const s = snapshot(5, ['cafe']);
    expect(verifyText(s.payload, s.signature, s.publicKey)).toBe(true);
    expect(verifyText(s.payload.replace('"level":5', '"level":4'), s.signature, s.publicKey)).toBe(false);
    expect(verifyText(s.payload, s.signature, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false);
    expect(verifyText(s.payload, 'not-a-signature', s.publicKey)).toBe(false);
    expect(s.keyId).toBe(keyIdOf(s.publicKey));
    const was = process.env.FEATURE_SIGNING_KEY;
    try {
      process.env.FEATURE_SIGNING_KEY = 'ab'.repeat(32);
      expect(signingKey().publicKey).not.toBe(s.publicKey);
      expect(verifyText(s.payload, signText(s.payload), s.publicKey)).toBe(false);
    } finally {
      if (was === undefined) delete process.env.FEATURE_SIGNING_KEY;
      else process.env.FEATURE_SIGNING_KEY = was;
    }
  });

  it('refuses to sign in production without the key', () => {
    const [env, key] = [process.env.NODE_ENV, process.env.FEATURE_SIGNING_KEY];
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.FEATURE_SIGNING_KEY;
      expect(() => signingKey()).toThrow('Set FEATURE_SIGNING_KEY');
    } finally {
      process.env.NODE_ENV = env;
      if (key !== undefined) process.env.FEATURE_SIGNING_KEY = key;
    }
  });
});

describe('evaluating the snapshot on the Windows app', () => {
  it('level 5 with every pack: exactly what the cloud resolved, for 14 days', () => {
    const e = evaluateEntitlements(input({ now: new Date(T0 + 10 * DAY) }));
    expect(e).toMatchObject({ state: 'valid', level: 5, daysLeft: 4, banner: null });
    const cloud = resolveFeatures({ level: 5, grandfathered: false, addons: ['cafe', 'outlet', 'bar'], overrides: {}, settings: {}, killed: {} });
    expect(on(e)).toEqual(FEATURES.filter((f) => cloud[f.key].on).map((f) => f.key));
    expect(evaluateEntitlements(input({ now: new Date(T0 + 11 * DAY + 1) })).banner?.kind).toBe('warning');
    expect(evaluateEntitlements(input({ now: new Date(T0 + 14 * DAY) })).state).toBe('expired');
  });

  it('measures on the cloud timeline: a PC clock that is wrong by hours at arrival changes nothing', () => {
    const late = T0 - 9 * 3600_000; // the PC runs 9 hours behind
    expect(evaluateEntitlements(input({ receivedAt: new Date(late), now: new Date(late + 14 * DAY - 60_000) })).state).toBe('valid');
    expect(evaluateEntitlements(input({ receivedAt: new Date(late), now: new Date(late + 14 * DAY) })).state).toBe('expired');
  });

  it('winding the clock back below the high-water mark does not extend it', () => {
    const e = evaluateEntitlements(input({ now: new Date(T0 + DAY), highWater: new Date(T0 + 15 * DAY) }));
    expect(e.state).toBe('expired');
    // Small adjustments (under 5 minutes) are allowed.
    expect(evaluateEntitlements(input({ now: new Date(T0 + DAY), highWater: new Date(T0 + DAY + 4 * 60_000) })).state).toBe('valid');
    // Before arrival counts as at arrival.
    expect(evaluateEntitlements(input({ now: new Date(T0 - 30 * DAY) })).state).toBe('valid');
  });

  it('expired, missing or invalid: Basic, never more than the snapshot allowed, kill switches kept', () => {
    const signed = snapshot(5, ['cafe'], { order_notes: false }, ['void_and_refund']);
    const e = evaluateEntitlements(input({ signed, now: new Date(T0 + 30 * DAY) }));
    expect(e).toMatchObject({ state: 'expired', level: 1, banner: { kind: 'error', text: BASIC_BANNER } });
    expect(e.resolved.order_notes).toMatchObject({ on: false, reason: 'switched_off' });
    expect(e.resolved.void_and_refund).toMatchObject({ on: false, reason: 'kill_switch' });
    expect(e.resolved.cash_shifts).toMatchObject({ on: false, reason: 'offline_expired' });
    expect(e.resolved.menu_and_order_taking.on).toBe(true);
    expect(evaluateEntitlements(input({ signed: null, seen: true })).state).toBe('missing');
    expect(evaluateEntitlements(input({ outletId: 'another' })).state).toBe('invalid');
    expect(evaluateEntitlements(input({ signed: { ...signed, payload: signed.payload.replace('"level":5', '"level":4') } })).state).toBe('invalid');
    expect(evaluateEntitlements(input({ signed: { ...signed, payload: 'nonsense' } })).state).toBe('invalid');
  });

  it('a PC that never had a snapshot keeps every built feature; needs-internet features are off while offline', () => {
    const legacy = evaluateEntitlements(input({ signed: null, seen: false }));
    expect(legacy).toMatchObject({ state: 'legacy', banner: null });
    expect(on(legacy)).toEqual(FEATURES.filter((f) => f.built).map((f) => f.key));
    const offline = evaluateEntitlements(input({ online: false }));
    for (const f of FEATURES.filter((x) => x.offline === 'needs_internet')) expect(offline.resolved[f.key].on).toBe(false);
    expect(offline.resolved.qr_menu_and_ordering.reason).toBe('needs_internet');
    // Whatever needs a needs-internet feature goes off with it.
    for (const f of FEATURES) {
      for (const d of f.dependsOn) if (!offline.resolved[d].on) expect(offline.resolved[f.key].on, f.key).toBe(false);
    }
  });
});
