import type { Context, MiddlewareHandler } from 'hono';
import { hubContext } from '../../db/context.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { assertOn, featuresFor } from '../../services/features.ts';
import { featureDef, type FeatureState } from '../../shared/features.ts';
import type { AppEnv } from '../app.ts';

/** Every feature key with a route guard (read by the registry test: each built feature needs one, or is UI only). */
export const GUARDED_FEATURES = new Set<string>();

const CACHE = new WeakMap<Context, Promise<Record<string, FeatureState>>>();

/**
 * The resolved features of the signed-in outlet, once per request. On the Windows app they come from the signed
 * entitlement snapshot (src/hub/entitlements.ts): Basic after it runs out, needs-internet features off while offline.
 */
export async function posFeatures(c: Context<AppEnv>): Promise<Record<string, FeatureState>> {
  const hub = hubContext();
  if (hub) return hub.features(c.get('clock').now()).resolved;
  const pos = c.get('pos');
  if (!pos) throw new Error('posFeatures needs requirePos first');
  let p = CACHE.get(c);
  if (!p) {
    p = featuresFor(getOwnerPool(), { restaurantId: pos.restaurantId, outletId: pos.outletId }, c.get('clock').now());
    CACHE.set(c, p);
  }
  return p;
}

/** Refuse inside a handler when the feature is off (for checks that depend on the request body). */
export async function assertFeature(c: Context<AppEnv>, key: string) {
  featureDef(key);
  assertOn(await posFeatures(c), key);
}

/** Route guard, after requirePos: 403 feature_off or plan_feature with a plain message when the feature is off. */
export function requireFeature(key: string): MiddlewareHandler<AppEnv> {
  featureDef(key);
  GUARDED_FEATURES.add(key);
  return async (c, next) => {
    await assertFeature(c, key);
    await next();
  };
}

/** Mark a feature as guarded inside a handler (assertFeature on part of a request), for the registry test. */
export function guardedInHandler(...keys: string[]) {
  for (const k of keys) {
    featureDef(k);
    GUARDED_FEATURES.add(k);
  }
}

/** Whether this outlet prints kitchen tickets and bills automatically (off: shown on screen only). */
export async function printFlags(c: Context<AppEnv>) {
  const f = await posFeatures(c);
  return { kot: Boolean(f.printed_kitchen_ticket?.on), bill: Boolean(f.printed_bill?.on) };
}
