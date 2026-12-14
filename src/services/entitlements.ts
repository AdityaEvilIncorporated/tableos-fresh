import type pg from 'pg';
import { signText, signingKey } from '../core/feature-signing.ts';
import { SNAPSHOT_DAYS_DEFAULT, type EntitlementPayload, type SignedEntitlements } from '../shared/entitlements.ts';
import { FEATURES, featureDef, isFeatureKey, isOn, resolveFeatures, type FeatureState } from '../shared/features.ts';
import { recordAudit } from './audit.ts';
import { featureInputs, limitOf } from './features.ts';
import { updateAllowance } from './hub-updates.ts';
import { planState } from './plans.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/**
 * Signed entitlement snapshots for the Windows app (spec section 5). Issued at connect and restore, with the full
 * snapshot after a restore from backup, and on every pull. Run with the owner pool: the inputs include control
 * center tables the app role cannot read.
 */

export const snapshotDays = () => {
  const n = Number(process.env.FEATURE_SNAPSHOT_DAYS);
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : SNAPSHOT_DAYS_DEFAULT;
};

/** A stored snapshot is sent again (not re-signed) while it is this fresh and nothing in it changed. */
const REUSE_MS = 60 * 60_000;
/** Snapshots kept per Windows app, newest first (older ones are history only). */
const KEEP = 50;

export interface HubRef {
  restaurantId: string;
  outletId: string;
  terminalId: string;
}

async function content(db: Db, hub: HubRef, now: Date) {
  const inp = await featureInputs(db, { restaurantId: hub.restaurantId, outletId: hub.outletId }, now);
  const resolved = resolveFeatures(inp);
  const limit = async (what: 'outlets' | 'staff' | 'tills') => (await limitOf(db, hub.restaurantId, what, now))?.max ?? null;
  return {
    restaurantId: hub.restaurantId,
    outletId: hub.outletId,
    terminalId: hub.terminalId,
    version: inp.version,
    level: inp.level,
    businessType: inp.businessType,
    addons: [...inp.addons].sort(),
    planState: (await planState(db, hub.restaurantId, now)) ?? 'active',
    killed: Object.keys(inp.killed).sort(),
    features: Object.fromEntries(FEATURES.map((f) => [f.key, { on: resolved[f.key].on, reason: resolved[f.key].reason }])),
    limits: { outlets: await limit('outlets'), staff: await limit('staff'), tills: await limit('tills') },
    updates: await updateAllowance(db, hub.restaurantId),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The current signed snapshot for one Windows app; a new one is signed when anything changed or it is over an hour old. */
export async function issueEntitlements(db: Db, hub: HubRef, now: Date): Promise<SignedEntitlements> {
  const key = signingKey();
  const body = await content(db, hub, now);
  const last = await db.query(
    `SELECT payload_text, signature, key_id, issued_at FROM feature_snapshots
      WHERE terminal_id = $1 AND payload_text IS NOT NULL ORDER BY issued_at DESC LIMIT 1`,
    [hub.terminalId],
  );
  const l = last.rows[0];
  if (l && l.key_id === key.keyId && now.getTime() - new Date(l.issued_at).getTime() < REUSE_MS && now >= new Date(l.issued_at)) {
    const { v: _v, issuedAt: _i, expiresAt: _e, ...was } = JSON.parse(l.payload_text) as EntitlementPayload;
    if (same(was, body)) return { payload: l.payload_text, signature: l.signature, publicKey: key.publicKey, keyId: key.keyId };
  }
  const payload: EntitlementPayload = {
    v: 1, ...body, issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + snapshotDays() * 86_400_000).toISOString(),
  } as EntitlementPayload;
  const text = JSON.stringify(payload);
  const signature = signText(text);
  await db.query(
    `INSERT INTO feature_snapshots(restaurant_id, outlet_id, terminal_id, version, payload, payload_text, signature, key_id, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [hub.restaurantId, hub.outletId, hub.terminalId, payload.version, text, text, signature, key.keyId, payload.issuedAt, payload.expiresAt],
  );
  await db.query(
    `DELETE FROM feature_snapshots WHERE terminal_id = $1 AND id NOT IN
       (SELECT id FROM feature_snapshots WHERE terminal_id = $1 ORDER BY issued_at DESC LIMIT ${KEEP})`,
    [hub.terminalId],
  );
  return { payload: text, signature, publicKey: key.publicKey, keyId: key.keyId };
}

// ---------- accepted offline, applied after a switch-off (spec section 4, never-block rules) ----------

type Row = Record<string, unknown>;
/** Which feature a row pushed by the Windows app used, if any. */
const USES: Record<string, (r: Row) => string | null> = {
  bills: (r) => (Number(r.discount_paise ?? 0) > 0 ? 'discounts_with_pin' : null),
  payments: (r) => (r.method === 'card' ? 'card_payment_record' : null),
  refunds: () => 'void_and_refund',
  shifts: () => 'cash_shifts',
  order_items: (r) => (typeof r.note === 'string' && r.note.trim() ? 'order_notes' : null),
  kitchen_tickets: (r) => (r.kind === 'cancel' ? 'cancel_kitchen_ticket' : null),
};
const LABEL: Record<string, string> = {
  bills: 'bill', payments: 'payment', refunds: 'refund', shifts: 'shift', order_items: 'order item', kitchen_tickets: 'kitchen ticket',
};

export interface OffUse {
  entity: string;
  id: string;
  featureKey: string;
}

/** Rows new to the cloud in a pushed batch that used a feature which is off now. They are applied anyway. */
export function usesWhileOff(resolved: Record<string, FeatureState> | null, entity: string, row: Row): string | null {
  if (!resolved) return null;
  const k = USES[entity]?.(row);
  return k && isFeatureKey(k) && !isOn(resolved, k) ? k : null;
}
export const watchesUse = (entity: string) => entity in USES;

/** One activity log entry per feature for a batch: what the Windows app did offline that is off now. */
export async function noteAppliedAfterOff(db: Db, hub: HubRef, uses: OffUse[], now: Date) {
  const by = new Map<string, OffUse[]>();
  for (const u of uses) by.set(u.featureKey, [...(by.get(u.featureKey) ?? []), u]);
  for (const [key, list] of by) {
    const f = featureDef(key);
    const n = list.length;
    const what = LABEL[list[0].entity] ?? list[0].entity;
    await recordAudit(db, {
      restaurantId: hub.restaurantId, outletId: hub.outletId, action: 'feature.applied_after_off', entity: list[0].entity,
      entityId: n === 1 ? list[0].id : null,
      summary: `${n === 1 ? `A ${what}` : `${n} ${what}s`} made on the Windows app while it was offline used ${f.name}, which is off now. Kept as made.`,
      details: { featureKey: key, terminalId: hub.terminalId, rows: list.slice(0, 50).map((u) => ({ entity: u.entity, id: u.id })) },
      at: now,
    });
  }
}
