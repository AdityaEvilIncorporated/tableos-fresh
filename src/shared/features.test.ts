import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALWAYS_ON, BUSINESS_TYPE_ADDS, FEATURES, GRANDFATHERED, LEVEL_NAMES, PACK_NAMES, RESTAURANT_LEVEL_KEYS, UI_ONLY,
  dependantsOf, dependenciesOf, entitled, explain, featureDef, levelFeatures, packFeatures, resolveFeatures, type FeatureInputs,
} from './features.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const json = JSON.parse(readFileSync(path.join(here, '../../docs/features/feature-registry.json'), 'utf8'));

const base: FeatureInputs = { level: 5, grandfathered: false, addons: [], overrides: {}, settings: {}, killed: {} };

describe('feature registry', () => {
  it('agrees with docs/features/feature-registry.json (change both together)', () => {
    expect(FEATURES.map((f) => f.key)).toEqual(json.features.map((f: { key: string }) => f.key));
    for (const j of json.features) {
      const f = featureDef(j.key);
      expect({
        key: f.key, name: f.name, module: f.module, min_level: f.minLevel, pack: f.pack, optional: f.optional, usage_addon: f.usageAddon,
        built: f.built, depends_on: f.dependsOn, offline: f.offline, never_block_close: f.neverBlockClose, when_off: f.whenOff,
        level: f.level,
      }, j.key).toEqual({
        key: j.key, name: j.name, module: j.module, min_level: j.min_level, pack: j.pack, optional: j.optional, usage_addon: j.usage_addon,
        built: j.built, depends_on: j.depends_on, offline: j.offline, never_block_close: j.never_block_close, when_off: j.when_off,
        level: j.level,
      });
    }
    expect([...ALWAYS_ON]).toEqual(json.always_on);
    expect([...RESTAURANT_LEVEL_KEYS]).toEqual(json.restaurant_level_keys);
    expect(PACK_NAMES).toEqual(json.packs);
    expect(Object.fromEntries(Object.entries(LEVEL_NAMES).map(([k, v]) => [String(k), v]))).toEqual(json.levels);
    expect(BUSINESS_TYPE_ADDS).toEqual(json.business_type_adds);
  });

  it('keys are unique lower snake case, dependencies exist, no cycles, always-on keys are not switchable', () => {
    const keys = FEATURES.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    for (const f of FEATURES) for (const d of f.dependsOn) expect(keys, `${f.key} needs ${d}`).toContain(d);
    for (const f of FEATURES) expect(dependenciesOf(f.key), `${f.key} depends on itself`).not.toContain(f.key);
    for (const k of ALWAYS_ON) expect(keys).not.toContain(k);
    for (const k of RESTAURANT_LEVEL_KEYS) expect(keys).toContain(k);
    for (const f of FEATURES) {
      expect(f.whenOff.length, f.key).toBeGreaterThan(10);
      if (f.pack) expect(Object.keys(PACK_NAMES)).toContain(f.pack);
    }
  });

  it('business types name real packs and features', () => {
    for (const [type, adds] of Object.entries(BUSINESS_TYPE_ADDS)) {
      for (const p of adds.packs) expect(Object.keys(PACK_NAMES), type).toContain(p);
      for (const k of adds.features) expect(() => featureDef(k), type).not.toThrow();
    }
  });

  it('every built feature is guarded by a route or listed as UI only; unbuilt features have no UI-only entry', () => {
    for (const k of UI_ONLY) expect(featureDef(k).built, k).toBe(true);
    // The route side is checked in src/api/features.test.ts, which can see the mounted guards.
  });

  it('QR ordering needs tables, and the Cafe pack brings them', () => {
    expect(featureDef('qr_menu_and_ordering').dependsOn).toContain('tables_move_and_merge');
    expect(packFeatures('cafe')).toEqual(expect.arrayContaining(['qr_menu_and_ordering', 'tables_move_and_merge', 'customer_profiles']));
    const r = resolveFeatures({ ...base, level: 2, addons: ['cafe'] });
    expect(r.qr_menu_and_ordering.on).toBe(true);
    expect(r.tables_move_and_merge.on).toBe(true);
    expect(dependantsOf('tables_move_and_merge')).toEqual(expect.arrayContaining(['qr_menu_and_ordering', 'waiter_phones', 'floor_sections']));
  });
});

describe('levels and entitlement', () => {
  it('each level includes the one before it', () => {
    for (let l = 2; l <= 5; l++) expect(levelFeatures(l)).toEqual(expect.arrayContaining(levelFeatures(l - 1)));
    expect(levelFeatures(1)).toContain('menu_and_order_taking');
    expect(levelFeatures(1)).not.toContain('kitchen_screen_and_stations');
    expect(levelFeatures(4)).toContain('kitchen_screen_and_stations');
  });

  it('Grandfathered covers every built feature and nothing unbuilt', () => {
    const r = resolveFeatures({ ...base, level: 1, grandfathered: true });
    for (const f of FEATURES) {
      if (f.built) expect(r[f.key].on, f.key).toBe(true);
    }
    expect(GRANDFATHERED).toEqual(FEATURES.filter((f) => f.built).map((f) => f.key));
    expect(r.token_numbers.on).toBe(false);
    expect(r.token_numbers.reason).toBe('not_entitled');
  });

  it('a restaurant without a level is treated like Grandfathered', () => {
    const r = resolveFeatures({ ...base, level: null });
    for (const k of GRANDFATHERED) expect(r[k].on, k).toBe(true);
  });

  it('optional features and usage add-ons need an add-on or an override', () => {
    expect(entitled({ ...base, level: 5 }, 'photo_menu_import')).toBe(false);
    expect(entitled({ ...base, level: 5, addons: ['photo_menu_import'] }, 'photo_menu_import')).toBe(true);
    expect(entitled({ ...base, level: 1, overrides: { tips: true } }, 'tips')).toBe(true);
    expect(entitled({ ...base, level: 5, overrides: { kitchen_screen_and_stations: false } }, 'kitchen_screen_and_stations')).toBe(false);
  });
});

describe('resolution order and explain', () => {
  const at = (inp: Partial<FeatureInputs>, key: string) => explain(resolveFeatures({ ...base, ...inp }), key);

  it('kill switch beats everything', () => {
    const e = at({ grandfathered: true, overrides: { kitchen_screen_and_stations: true }, killed: { kitchen_screen_and_stations: 'printer bug' } }, 'kitchen_screen_and_stations');
    expect(e).toMatchObject({ on: false, reason: 'kill_switch', code: 'feature_off' });
    expect(e.message).toBe('Kitchen screen and stations is paused by TableOS for now. Try again later or ask TableOS support.');
  });

  it('then entitlement (plan_feature), then the switch (feature_off), then dependencies', () => {
    expect(at({ level: 1 }, 'kitchen_screen_and_stations')).toMatchObject({ on: false, reason: 'not_entitled', code: 'plan_feature', message: 'Kitchen screen and stations is not part of your plan. Ask TableOS support to add it.' });
    expect(at({ level: 4, settings: { kitchen_screen_and_stations: false } }, 'kitchen_screen_and_stations')).toMatchObject({
      on: false, reason: 'switched_off', code: 'feature_off', message: 'Kitchen screen and stations is not switched on for this outlet. Ask TableOS support to turn it on.',
    });
    expect(at({ level: 4, settings: { tables_move_and_merge: false } }, 'waiter_phones')).toMatchObject({
      on: false, reason: 'needs:tables_move_and_merge', code: 'feature_off', message: 'Waiter phones needs Tables, move and merge, which is off for this outlet. Ask TableOS support to turn it on.',
    });
    // Entitlement is checked before the switch: a switch on does not give what the plan lacks.
    expect(at({ level: 1, settings: { kitchen_screen_and_stations: true } }, 'kitchen_screen_and_stations').reason).toBe('not_entitled');
    expect(at({ level: 4 }, 'kitchen_screen_and_stations')).toMatchObject({ on: true, reason: null });
  });

  it('dependencies follow the chain (staff performance needs attendance)', () => {
    const r = resolveFeatures({ ...base, level: 4, settings: { attendance_and_salary_record: false } });
    expect(r.staff_performance.reason).toBe('needs:attendance_and_salary_record');
    expect(dependenciesOf('pay_first_then_kitchen')).toEqual(['token_numbers', 'menu_and_order_taking']);
  });

  it('restaurant-level features speak of the restaurant', () => {
    expect(at({ level: 5, grandfathered: true, settings: { multiple_outlets: false } }, 'multiple_outlets').message).toBe(
      'Multiple outlets is not switched on for this restaurant. Ask TableOS support to turn it on.',
    );
  });
});
