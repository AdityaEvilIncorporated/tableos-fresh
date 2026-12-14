/**
 * Feature registry and resolution (docs/features/feature-switches-spec.md sections 1 and 2).
 * Shared by the API, the web app and the hub: no server-only imports here.
 */
import { ALWAYS_ON, BUSINESS_TYPE_ADDS, FEATURE_DEFS, LEVEL_NAMES, PACK_NAMES, RESTAURANT_LEVEL_KEYS } from './feature-data.ts';

export { ALWAYS_ON, BUSINESS_TYPE_ADDS, LEVEL_NAMES, PACK_NAMES, RESTAURANT_LEVEL_KEYS };

/** Short pack names for screens, invoices and the price list ("Cafe pack"). */
export const PACK_TITLES: Record<keyof typeof PACK_NAMES, string> = { cafe: 'Cafe', outlet: 'Outlet', bar: 'Bar' };
export const packTitle = (key: string) => `${PACK_TITLES[key as keyof typeof PACK_TITLES] ?? key} pack`;

export type PackKey = keyof typeof PACK_NAMES;
export type Level = 1 | 2 | 3 | 4 | 5;
export const LEVELS: readonly Level[] = [1, 2, 3, 4, 5];
export const BUSINESS_TYPES = Object.keys(BUSINESS_TYPE_ADDS);

export interface FeatureDef {
  key: string;
  name: string;
  module: string;
  /** Restaurant-level features are switched for the whole restaurant; the rest per outlet. */
  level: 'restaurant' | 'outlet';
  /** Lowest level preset that has it on (null: only through a pack, an add-on or an admin). */
  minLevel: number | null;
  pack: PackKey | null;
  optional: boolean;
  usageAddon: boolean;
  built: boolean;
  dependsOn: string[];
  offline: 'works_offline' | 'needs_internet' | 'hub_snapshot';
  /** Switching it off still lets staff finish what is already open (close, pay, print, void). */
  neverBlockClose: boolean;
  /** One plain sentence for the UI: what happens when it is off. */
  whenOff: string;
}

export const FEATURES: readonly FeatureDef[] = FEATURE_DEFS;
const BY_KEY = new Map(FEATURES.map((f) => [f.key, f]));

export const featureDef = (key: string): FeatureDef => {
  const f = BY_KEY.get(key);
  if (!f) throw new Error(`Unknown feature key ${key}`);
  return f;
};
export const isFeatureKey = (key: string) => BY_KEY.has(key);

/**
 * Built features whose switch is only enforced in the screens for now (no API route of their own).
 * Every other built feature has at least one route guard (checked by src/api/features.test.ts).
 */
export const UI_ONLY: readonly string[] = ['menu_and_order_taking', 'mark_cash_or_upi_paid_by_hand', 'split_payment', 'variants_and_add_ons', 'waiter_phones'];

/** Every feature this one needs, directly or through others. */
export function dependenciesOf(key: string): string[] {
  const out = new Set<string>();
  const walk = (k: string) => {
    for (const d of featureDef(k).dependsOn) if (!out.has(d)) { out.add(d); walk(d); }
  };
  walk(key);
  return [...out];
}

/** Every feature that needs this one, directly or through others. */
export function dependantsOf(key: string): string[] {
  return FEATURES.filter((f) => dependenciesOf(f.key).includes(key)).map((f) => f.key);
}

/** Features a level preset turns on (level n includes every level below it). */
export const levelFeatures = (level: number) => FEATURES.filter((f) => f.minLevel != null && f.minLevel <= level).map((f) => f.key);

/** Features a pack turns on, with the features they need (the Cafe pack brings tables for QR ordering). */
export function packFeatures(pack: string): string[] {
  const out = new Set<string>();
  for (const f of FEATURES) if (f.pack === pack) { out.add(f.key); for (const d of dependenciesOf(f.key)) out.add(d); }
  return [...out];
}

/** What every existing restaurant keeps: every feature that is built. */
export const GRANDFATHERED = FEATURES.filter((f) => f.built).map((f) => f.key);

// ---------- resolution ----------

/**
 * Why a feature is off. needs_internet and offline_expired only come from the Windows app: a feature that needs the
 * internet while the PC is offline, and a feature above Basic after the PC's entitlement snapshot ran out.
 */
export type Reason = 'kill_switch' | 'not_entitled' | 'switched_off' | 'needs_internet' | 'offline_expired' | `needs:${string}`;

/** Everything that decides one outlet's features, read from the database (or a hub snapshot). */
export interface FeatureInputs {
  /** Level preset (1 to 5); null when the restaurant has no level yet: then every built feature, like Grandfathered. */
  level: number | null;
  /** Features of the level plan from plan_features (null: derive from the registry). */
  planFeatures?: string[] | null;
  /** Grandfathered entitlement (restaurant_addons 'grandfathered'). */
  grandfathered: boolean;
  /** Business type: adds its extra features (business_type_adds). */
  businessType?: string | null;
  /** Paid packs and usage add-ons held now (restaurant_addons keys). */
  addons: string[];
  /** Admin overrides for this outlet or the whole restaurant (outlet beats restaurant), not expired. */
  overrides: Record<string, boolean>;
  /** Restaurant and outlet switches (outlet beats restaurant). Missing means on. */
  settings: Record<string, boolean>;
  /** Platform kill switches: key to reason. */
  killed: Record<string, string>;
}

export interface FeatureState {
  key: string;
  on: boolean;
  reason: Reason | null;
}

/** Is the feature in what the restaurant pays for (layer 2)? */
export function entitled(inp: FeatureInputs, key: string): boolean {
  if (key in inp.overrides) return inp.overrides[key];
  const f = featureDef(key);
  if ((inp.grandfathered || inp.level == null) && f.built) return true;
  if (inp.level != null && (inp.planFeatures ?? levelFeatures(inp.level)).includes(key)) return true;
  if (inp.addons.includes(key)) return true;
  if (inp.businessType && BUSINESS_TYPE_ADDS[inp.businessType]?.features.includes(key)) return true;
  return inp.addons.some((a) => a in PACK_NAMES && packFeatures(a).includes(key));
}

/** Resolve every feature: kill switch, entitlement, switch, then dependencies. */
export function resolveFeatures(inp: FeatureInputs): Record<string, FeatureState> {
  const own: Record<string, Reason | null> = {};
  for (const f of FEATURES) {
    own[f.key] = f.key in inp.killed ? 'kill_switch'
      : !entitled(inp, f.key) ? 'not_entitled'
      : inp.settings[f.key] === false ? 'switched_off'
      : null;
  }
  const out: Record<string, FeatureState> = {};
  for (const f of FEATURES) {
    let reason = own[f.key];
    if (!reason) {
      const missing = dependenciesOf(f.key).find((d) => own[d] != null);
      if (missing) reason = `needs:${missing}`;
    }
    out[f.key] = { key: f.key, on: reason == null, reason };
  }
  return out;
}

export const isOn = (resolved: Record<string, FeatureState>, key: string) => Boolean(resolved[key]?.on);

/** Plain message for a feature that is off, and the API error code that goes with it. */
export function explain(resolved: Record<string, FeatureState>, key: string, where: 'outlet' | 'restaurant' = 'outlet'): { on: boolean; reason: Reason | null; code: 'feature_off' | 'plan_feature' | null; message: string } {
  const s = resolved[key];
  const f = featureDef(key);
  if (!s || s.on) return { on: true, reason: null, code: null, message: `${f.name} is on.` };
  const scope = f.level === 'restaurant' || where === 'restaurant' ? 'this restaurant' : 'this outlet';
  const r = s.reason!;
  if (r === 'kill_switch') return { on: false, reason: r, code: 'feature_off', message: `${f.name} is paused by TableOS for now. Try again later or ask TableOS support.` };
  if (r === 'not_entitled') return { on: false, reason: r, code: 'plan_feature', message: `${f.name} is not part of your plan. Ask TableOS support to add it.` };
  if (r === 'needs_internet') return { on: false, reason: r, code: 'feature_off', message: `${f.name} needs the internet. It works again when this PC is back online.` };
  if (r === 'offline_expired') return { on: false, reason: r, code: 'feature_off', message: `${f.name} is paused until this PC reconnects to the internet to renew your features.` };
  if (r === 'switched_off') return { on: false, reason: r, code: 'feature_off', message: `${f.name} is not switched on for ${scope}. Ask TableOS support to turn it on.` };
  const dep = featureDef(r.slice('needs:'.length));
  return { on: false, reason: r, code: 'feature_off', message: `${f.name} needs ${dep.name}, which is off for ${scope}. Ask TableOS support to turn it on.` };
}
