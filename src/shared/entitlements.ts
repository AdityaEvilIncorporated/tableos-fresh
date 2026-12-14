/**
 * The outlet hub's entitlement snapshot (docs/features/feature-switches-spec.md section 5): what the cloud signs for
 * one outlet's Windows app, and how the app turns it into features while it is offline. No server-only imports.
 */
import { FEATURES, dependenciesOf, resolveFeatures, type FeatureState, type Reason } from './features.ts';

export const SNAPSHOT_DAYS_DEFAULT = 14;
/** Show the "renew soon" banner when this many days or fewer are left. */
export const WARN_DAYS = 3;
/** A clock that moves back by less than this is treated as normal adjustment, not as winding back. */
export const CLOCK_SLACK_MS = 5 * 60_000;

export const RENEW_MESSAGE = 'Reconnect to the internet to renew your features';
export const BASIC_BANNER = `${RENEW_MESSAGE}. Until then this PC runs the Basic level; open bills can still be closed and paid.`;
export const renewSoon = (days: number) =>
  `This PC has not reached TableOS for a while. Connect it to the internet within ${days} day${days === 1 ? '' : 's'} to keep all your features.`;

export interface EntitlementPayload {
  v: 1;
  restaurantId: string;
  outletId: string;
  terminalId: string;
  /** restaurants.feature_version when it was issued. */
  version: number;
  /** Cloud time. */
  issuedAt: string;
  expiresAt: string;
  level: number | null;
  businessType: string | null;
  addons: string[];
  planState: string;
  /** Platform kill switches at issue time (kept even after expiry). */
  killed: string[];
  features: Record<string, { on: boolean; reason: Reason | null }>;
  limits: { outlets: number | null; staff: number | null; tills: number | null };
  /** Staged rollout of Windows app updates (Wave 0 task 0.6): the newest version this outlet's app may install. */
  updates?: { upTo: string | null };
}

/** As it travels and as the hub stores it: the exact signed JSON text, its signature and the cloud's public key. */
export interface SignedEntitlements {
  payload: string;
  signature: string;
  publicKey: string;
  keyId: string;
}

/**
 * valid: signed, for this outlet, not expired. legacy: this PC never received one (connected before snapshots
 * existed): every built feature, as Grandfathered, until its first sync. Everything else falls back to Basic.
 */
export type SnapshotState = 'valid' | 'expired' | 'invalid' | 'missing' | 'legacy';

export interface HubEntitlements {
  state: SnapshotState;
  resolved: Record<string, FeatureState>;
  /** Estimated expiry on this PC's clock (null when there is no usable snapshot). */
  expiresAt: string | null;
  daysLeft: number | null;
  level: number | null;
  banner: { kind: 'warning' | 'error'; text: string } | null;
}

export interface EvaluateInput {
  signed: SignedEntitlements | null;
  /** True once this PC has ever stored a snapshot (a deleted one then counts as missing, not legacy). */
  seen: boolean;
  outletId: string;
  /** This PC's clock now. */
  now: Date;
  /** This PC's clock when the snapshot arrived. */
  receivedAt: Date | null;
  /** The latest time this PC's clock has shown (persisted), so winding the clock back does not extend a snapshot. */
  highWater: Date | null;
  /** False while sync cannot reach the cloud: features marked needs_internet are off then. */
  online: boolean;
  verify: (text: string, signature: string, publicKey: string) => boolean;
}

export function parsePayload(signed: SignedEntitlements): EntitlementPayload | null {
  try {
    const p = JSON.parse(signed.payload) as EntitlementPayload;
    if (p?.v !== 1 || typeof p.outletId !== 'string' || !p.features || typeof p.features !== 'object') return null;
    if (Number.isNaN(Date.parse(p.issuedAt)) || Number.isNaN(Date.parse(p.expiresAt))) return null;
    return p;
  } catch {
    return null;
  }
}

/** Every feature off whose dependency is off, after some were turned off here. */
function withDependencies(out: Record<string, FeatureState>) {
  for (const f of FEATURES) {
    const s = out[f.key];
    if (!s.on) continue;
    const missing = dependenciesOf(f.key).find((d) => !out[d]?.on);
    if (missing) out[f.key] = { key: f.key, on: false, reason: `needs:${missing}` };
  }
  return out;
}

/** Basic level, never more than the last signed snapshot allowed (a switched-off Basic feature stays off). */
function basic(p: EntitlementPayload | null): Record<string, FeatureState> {
  const lvl = resolveFeatures({ level: 1, grandfathered: false, addons: [], overrides: {}, settings: {}, killed: Object.fromEntries((p?.killed ?? []).map((k) => [k, 'killed'])) });
  const out: Record<string, FeatureState> = {};
  for (const f of FEATURES) {
    const s = lvl[f.key];
    const snap = p?.features[f.key];
    if (!s.on) out[f.key] = { key: f.key, on: false, reason: s.reason === 'not_entitled' ? 'offline_expired' : s.reason };
    else if (snap && !snap.on) out[f.key] = { key: f.key, on: false, reason: snap.reason ?? 'switched_off' };
    else out[f.key] = s;
  }
  return out;
}

function offline(resolved: Record<string, FeatureState>, online: boolean) {
  if (online) return resolved;
  const out = { ...resolved };
  for (const f of FEATURES) if (f.offline === 'needs_internet' && out[f.key].on) out[f.key] = { key: f.key, on: false, reason: 'needs_internet' };
  return withDependencies(out);
}

/** What the Windows app may do now, from its stored snapshot. */
export function evaluateEntitlements(i: EvaluateInput): HubEntitlements {
  const fallback = (state: SnapshotState, p: EntitlementPayload | null): HubEntitlements => ({
    state, resolved: offline(basic(p), i.online), expiresAt: null, daysLeft: null, level: 1, banner: { kind: 'error', text: BASIC_BANNER },
  });
  if (!i.signed) {
    if (i.seen) return fallback('missing', null);
    const all = resolveFeatures({ level: null, grandfathered: true, addons: [], overrides: {}, settings: {}, killed: {} });
    return { state: 'legacy', resolved: offline(all, i.online), expiresAt: null, daysLeft: null, level: null, banner: null };
  }
  const p = parsePayload(i.signed);
  if (!p || !i.verify(i.signed.payload, i.signed.signature, i.signed.publicKey) || p.outletId !== i.outletId) return fallback('invalid', null);

  // Expiry runs on the cloud's timeline: how long since it arrived (by this PC's clock, never less than the
  // latest time the clock has shown), against how long the cloud granted. A PC clock that is hours off when
  // the snapshot arrives does not matter; winding it back afterwards does not help.
  const received = i.receivedAt?.getTime() ?? i.now.getTime();
  const nowMs = Math.max(i.now.getTime(), i.highWater ? i.highWater.getTime() - CLOCK_SLACK_MS : 0, received);
  const granted = Date.parse(p.expiresAt) - Date.parse(p.issuedAt);
  const left = granted - (nowMs - received);
  if (left <= 0) return fallback('expired', p);

  const resolved: Record<string, FeatureState> = {};
  for (const f of FEATURES) {
    const s = p.features[f.key];
    // A feature this cloud did not know yet stays off.
    resolved[f.key] = s ? { key: f.key, on: Boolean(s.on), reason: s.on ? null : (s.reason ?? 'not_entitled') } : { key: f.key, on: false, reason: 'not_entitled' };
  }
  const daysLeft = Math.ceil(left / 86_400_000);
  return {
    state: 'valid',
    resolved: offline(resolved, i.online),
    expiresAt: new Date(i.now.getTime() + left).toISOString(),
    daysLeft,
    level: p.level,
    banner: daysLeft <= WARN_DAYS ? { kind: 'warning', text: renewSoon(daysLeft) } : null,
  };
}

/** Built features a snapshot turns on (for tests and the admin view). */
export const onKeys = (r: Record<string, FeatureState>) => Object.values(r).filter((s) => s.on).map((s) => s.key);

/** What the status bar and GET /api/features say about the Windows app's snapshot. */
export const featureStatus = (e: HubEntitlements) => ({ state: e.state, level: e.level, daysLeft: e.daysLeft, expiresAt: e.expiresAt, banner: e.banner });
