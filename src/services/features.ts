import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import {
  BUSINESS_TYPES, FEATURES, LEVEL_NAMES, PACK_NAMES, entitled, explain, featureDef, isFeatureKey, resolveFeatures,
  type FeatureInputs, type FeatureState,
} from '../shared/features.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/**
 * Feature switches (docs/features/feature-switches-spec.md). The one place that reads and writes
 * plan_features, restaurant_addons, feature_overrides, feature_settings and feature_kill_switches.
 * Every change writes an admin audit entry (feature.*) and bumps restaurants.feature_version for the hub snapshot.
 */

export interface FeatureScope {
  restaurantId: string;
  /** null: the restaurant as a whole (outlet switches and overrides are ignored). */
  outletId: string | null;
}

const ZERO = '00000000-0000-0000-0000-000000000000';

/** Read everything that decides the features of one outlet (or the whole restaurant) at `now`. */
export async function featureInputs(db: Db, s: FeatureScope, now: Date): Promise<FeatureInputs & { version: number; levelId: string | null; businessType: string | null }> {
  const r = await db.query(
    `SELECT r.level_id, r.business_type, r.feature_version, p.level,
            (SELECT coalesce(json_agg(pf.feature_key), '[]') FROM plan_features pf
              WHERE pf.plan_id = r.level_id AND pf.enabled AND pf.feature_key NOT LIKE 'limit\\_%') AS plan_features,
            (SELECT coalesce(json_agg(a.addon_key), '[]') FROM restaurant_addons a
              WHERE a.restaurant_id = r.id AND a.started_at <= $3 AND (a.ends_at IS NULL OR a.ends_at > $3)) AS addons,
            (SELECT coalesce(json_agg(json_build_object('k', o.feature_key, 'on', o.enabled, 'outlet', o.outlet_id IS NOT NULL)), '[]') FROM feature_overrides o
              WHERE o.restaurant_id = r.id AND (o.outlet_id IS NULL OR o.outlet_id = $2) AND (o.expires_at IS NULL OR o.expires_at > $3)
                AND o.feature_key NOT LIKE 'limit\\_%') AS overrides,
            (SELECT coalesce(json_agg(json_build_object('k', f.feature_key, 'on', f.enabled, 'outlet', f.outlet_id IS NOT NULL)), '[]') FROM feature_settings f
              WHERE f.restaurant_id = r.id AND (f.outlet_id IS NULL OR f.outlet_id = $2)) AS settings,
            (SELECT coalesce(json_object_agg(k.feature_key, k.reason), '{}') FROM feature_kill_switches k WHERE k.killed) AS killed
       FROM restaurants r LEFT JOIN plans p ON p.id = r.level_id WHERE r.id = $1`,
    [s.restaurantId, s.outletId ?? ZERO, now],
  );
  const row = r.rows[0];
  if (!row) throw notFound('This restaurant does not exist.', 'restaurant_not_found');
  // Outlet rows beat restaurant rows; restaurant-level features only take restaurant rows.
  const layered = (rows: { k: string; on: boolean; outlet: boolean }[]) => {
    const out: Record<string, boolean> = {};
    for (const x of [...rows].sort((a, b) => Number(a.outlet) - Number(b.outlet))) {
      if (!isFeatureKey(x.k)) continue;
      if (x.outlet && featureDef(x.k).level === 'restaurant') continue;
      out[x.k] = x.on;
    }
    return out;
  };
  const addons: string[] = row.addons;
  return {
    level: row.level ?? null,
    planFeatures: row.level_id ? row.plan_features : null,
    grandfathered: addons.includes('grandfathered'),
    addons,
    overrides: layered(row.overrides),
    settings: layered(row.settings),
    killed: row.killed,
    version: row.feature_version,
    levelId: row.level_id,
    businessType: row.business_type,
  };
}

export async function featuresFor(db: Db, s: FeatureScope, now: Date): Promise<Record<string, FeatureState>> {
  return resolveFeatures(await featureInputs(db, s, now));
}

/** Refuse with 403 feature_off or plan_feature (and the plain message from explain) when the feature is off. */
export function assertOn(resolved: Record<string, FeatureState>, key: string, message?: string) {
  const e = explain(resolved, key);
  if (!e.on) throw new AppError(403, e.code!, message ?? e.message);
}

/** The resolved list for screens: key, on, reason and the plain message. */
export function featureList(resolved: Record<string, FeatureState>) {
  return FEATURES.map((f) => {
    const e = explain(resolved, f.key);
    return { key: f.key, name: f.name, module: f.module, level: f.level, on: e.on, reason: e.reason, ...(e.on ? {} : { message: e.message }) };
  });
}

// ---------- limits (spec section 6) ----------

export type LimitKind = 'outlets' | 'staff' | 'tills';

/**
 * The limit on outlets, staff or tills, read through the feature system: an admin override (limit_<what>),
 * else the plan's numeric entitlement, else the plan's column. null = unlimited (also for restaurants without a plan).
 */
export async function limitOf(db: Db, restaurantId: string, what: LimitKind, now: Date): Promise<{ max: number; planName: string } | null> {
  const key = `limit_${what}`;
  const r = await db.query(
    `SELECT p.name, p.max_outlets, p.max_staff, p.max_tills,
            (SELECT pf.limit_value FROM plan_features pf WHERE pf.plan_id = s.plan_id AND pf.feature_key = $2 AND pf.enabled) AS plan_limit,
            (SELECT pf.plan_id IS NOT NULL FROM plan_features pf WHERE pf.plan_id = s.plan_id AND pf.feature_key = $2) AS has_row,
            (SELECT o.limit_value FROM feature_overrides o WHERE o.restaurant_id = s.restaurant_id AND o.outlet_id IS NULL AND o.feature_key = $2
                AND o.enabled AND (o.expires_at IS NULL OR o.expires_at > $3)) AS override_limit
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.restaurant_id = $1`,
    [restaurantId, key, now],
  );
  const row = r.rows[0];
  if (!row) return null;
  const column = what === 'outlets' ? row.max_outlets : what === 'staff' ? row.max_staff : row.max_tills;
  const max = row.override_limit ?? (row.has_row ? row.plan_limit : column);
  return max == null ? null : { max: Number(max), planName: row.name };
}

/** Keep a legacy plan's numeric entitlements equal to its limit columns (called when a plan is saved). */
export async function syncPlanLimits(db: Db, planId: string, limits: { maxOutlets: number | null; maxStaff: number | null; maxTills: number | null }) {
  for (const [what, v] of [['outlets', limits.maxOutlets], ['staff', limits.maxStaff], ['tills', limits.maxTills]] as const) {
    if (v == null) await db.query(`DELETE FROM plan_features WHERE plan_id = $1 AND feature_key = $2`, [planId, `limit_${what}`]);
    else await db.query(
      `INSERT INTO plan_features(plan_id, feature_key, enabled, limit_value) VALUES ($1, $2, true, $3)
       ON CONFLICT (plan_id, feature_key) DO UPDATE SET enabled = true, limit_value = $3`,
      [planId, `limit_${what}`, v],
    );
  }
}

// ---------- admin changes ----------

const bump = (db: Db, restaurantId: string) => db.query(`UPDATE restaurants SET feature_version = feature_version + 1 WHERE id = $1`, [restaurantId]);

function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !isFeatureKey(key)) throw notFound('There is no feature with this name.', 'feature_not_found');
  return key;
}

async function checkOutlet(db: Db, restaurantId: string, outletId: unknown, key: string): Promise<string | null> {
  if (outletId == null || outletId === '') return null;
  if (featureDef(key).level === 'restaurant') throw invalid({ outletId: 'This feature is switched for the whole restaurant, not per outlet.' });
  if (typeof outletId !== 'string' || !/^[0-9a-f-]{36}$/i.test(outletId)) throw invalid({ outletId: 'Choose one of the restaurant\'s outlets.' });
  const r = await db.query(`SELECT 1 FROM outlets WHERE id = $1 AND restaurant_id = $2`, [outletId, restaurantId]);
  if (!r.rowCount) throw invalid({ outletId: 'Choose one of the restaurant\'s outlets.' });
  return outletId;
}

function reasonOf(body: Record<string, unknown>, required: boolean) {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (required && (reason.length < 3 || reason.length > 500)) throw invalid({ reason: 'Write why, in 3 to 500 characters.' });
  return reason;
}

/**
 * Open work that stops a feature being switched off (spec section 4): pending QR orders today;
 * credit accounts, held orders, prepaid balances and open tokens join as those features are built.
 */
export async function openWork(db: Db, restaurantId: string, outletId: string | null, key: string): Promise<string | null> {
  if (key === 'qr_menu_and_ordering') {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM qr_orders WHERE restaurant_id = $1 AND ($2::uuid IS NULL OR outlet_id = $2) AND status = 'pending'`,
      [restaurantId, outletId],
    );
    const n = r.rows[0].n as number;
    if (n) return `${n} QR ${n === 1 ? 'order is' : 'orders are'} waiting. Accept or reject ${n === 1 ? 'it' : 'them'} first, then switch QR ordering off.`;
  }
  return null;
}

/** The restaurant or outlet switch (layer 3). Missing = on; switching off is refused while the feature has open work. */
export async function setSwitch(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const key = checkKey(body.featureKey);
  if (typeof body.enabled !== 'boolean') throw invalid({ enabled: 'Choose on or off.' });
  const outletId = await checkOutlet(db, restaurantId, body.outletId, key);
  if (!body.enabled) {
    const busy = await openWork(db, restaurantId, outletId, key);
    if (busy) throw conflict(busy, 'feature_in_use');
  }
  await db.query(
    `INSERT INTO feature_settings(restaurant_id, outlet_id, feature_key, enabled, changed_by, changed_at, source) VALUES ($1, $2, $3, $4, $5, $6, 'admin')
     ON CONFLICT (restaurant_id, coalesce(outlet_id, '${ZERO}'::uuid), feature_key)
     DO UPDATE SET enabled = $4, changed_by = $5, changed_at = $6, source = 'admin'`,
    [restaurantId, outletId, key, body.enabled, actor.email, now],
  );
  await bump(db, restaurantId);
  const f = featureDef(key);
  await recordAdminAudit(db, {
    actor, action: 'feature.switched', restaurantId, target: f.name,
    summary: `${f.name} switched ${body.enabled ? 'on' : 'off'} for ${outletId ? 'one outlet' : 'the restaurant'}.`,
    details: { featureKey: key, enabled: body.enabled, outletId }, at: now,
  });
  return { featureKey: key, enabled: body.enabled as boolean, outletId };
}

/** Admin override (layer 2): on or off whatever the plan says, with a reason and an optional end date. */
export async function setOverride(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const key = typeof body.featureKey === 'string' && /^limit_(outlets|staff|tills)$/.test(body.featureKey) ? body.featureKey : checkKey(body.featureKey);
  const limit = key.startsWith('limit_');
  const outletId = limit ? null : await checkOutlet(db, restaurantId, body.outletId, key);
  const reason = reasonOf(body, true);
  let limitValue: number | null = null;
  if (limit) {
    limitValue = Number(body.limitValue);
    if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 10000) throw invalid({ limitValue: 'Use a whole number from 1 to 10000.' });
  } else if (typeof body.enabled !== 'boolean') throw invalid({ enabled: 'Choose on or off.' });
  let expires: Date | null = null;
  if (body.expiresAt != null && body.expiresAt !== '') {
    expires = new Date(String(body.expiresAt));
    if (Number.isNaN(expires.getTime()) || expires <= now) throw invalid({ expiresAt: 'Choose an end date in the future, or leave it empty.' });
  }
  const enabled = limit ? true : (body.enabled as boolean);
  if (!enabled) {
    const busy = await openWork(db, restaurantId, outletId, key);
    if (busy) throw conflict(busy, 'feature_in_use');
  }
  await db.query(
    `INSERT INTO feature_overrides(restaurant_id, outlet_id, feature_key, enabled, limit_value, expires_at, reason, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (restaurant_id, coalesce(outlet_id, '${ZERO}'::uuid), feature_key)
     DO UPDATE SET enabled = $4, limit_value = $5, expires_at = $6, reason = $7, created_by = $8, created_at = $9`,
    [restaurantId, outletId, key, enabled, limitValue, expires, reason, actor.email, now],
  );
  await bump(db, restaurantId);
  const name = limit ? `Limit on ${key.slice(6)}` : featureDef(key).name;
  await recordAdminAudit(db, {
    actor, action: 'feature.override_set', restaurantId, target: name,
    summary: limit ? `${name} set to ${limitValue}: ${reason}` : `${name} overridden ${enabled ? 'on' : 'off'}: ${reason}`,
    details: { featureKey: key, enabled, limitValue, outletId, expiresAt: expires?.toISOString() ?? null, reason }, at: now,
  });
  return { featureKey: key, enabled, limitValue, outletId, expiresAt: expires?.toISOString() ?? null };
}

export async function clearOverride(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const key = typeof body.featureKey === 'string' && /^limit_(outlets|staff|tills)$/.test(body.featureKey) ? body.featureKey : checkKey(body.featureKey);
  const outletId = key.startsWith('limit_') ? null : await checkOutlet(db, restaurantId, body.outletId, key);
  const r = await db.query(
    `DELETE FROM feature_overrides WHERE restaurant_id = $1 AND outlet_id IS NOT DISTINCT FROM $2 AND feature_key = $3`,
    [restaurantId, outletId, key],
  );
  if (!r.rowCount) throw notFound('There is no override to remove.', 'override_not_found');
  await bump(db, restaurantId);
  await recordAdminAudit(db, { actor, action: 'feature.override_cleared', restaurantId, target: key, summary: `Override on ${key} removed.`, details: { featureKey: key, outletId }, at: now });
}

const ADDONS = () => [...Object.keys(PACK_NAMES), ...FEATURES.filter((f) => f.usageAddon).map((f) => f.key)];

/** Add a pack (cafe, outlet, bar) or a usage add-on, recorded with who approved it. */
export async function addAddon(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const key = typeof body.addonKey === 'string' ? body.addonKey : '';
  if (!ADDONS().includes(key)) throw invalid({ addonKey: `Choose a pack or add-on: ${ADDONS().join(', ')}.` });
  const paise = (v: unknown, field: string, fields: Record<string, string>) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) fields[field] = 'Enter an amount in paise, 0 or more.';
    return n;
  };
  const fields: Record<string, string> = {};
  const monthly = paise(body.monthlyPaise, 'monthlyPaise', fields);
  const rate = paise(body.usageRatePaise, 'usageRatePaise', fields);
  const cap = body.usageCap == null || body.usageCap === '' ? null : Number(body.usageCap);
  if (cap != null && (!Number.isInteger(cap) || cap < 1)) fields.usageCap = 'Use a whole number from 1, or leave empty.';
  if (Object.keys(fields).length) throw invalid(fields);
  const open = await db.query(`SELECT 1 FROM restaurant_addons WHERE restaurant_id = $1 AND addon_key = $2 AND (ends_at IS NULL OR ends_at > $3)`, [restaurantId, key, now]);
  if (open.rowCount) throw conflict('This restaurant already has it.', 'addon_exists');
  const r = await db.query(
    `INSERT INTO restaurant_addons(restaurant_id, addon_key, started_at, monthly_paise, usage_rate_paise, usage_cap, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $3) RETURNING id`,
    [restaurantId, key, now, monthly, rate, cap, actor.email],
  );
  await bump(db, restaurantId);
  const name = key in PACK_NAMES ? `${PACK_NAMES[key as keyof typeof PACK_NAMES]} pack` : featureDef(key).name;
  await recordAdminAudit(db, { actor, action: 'feature.addon_added', restaurantId, target: name, summary: `${name} added.`, details: { addonKey: key, monthlyPaise: monthly, usageRatePaise: rate, usageCap: cap }, at: now });
  return { id: r.rows[0].id as string, addonKey: key };
}

/** End a pack or add-on now. The Grandfathered entitlement is ended the same way. */
export async function endAddon(db: Db, actor: AdminActor, restaurantId: string, addonKey: string, now: Date) {
  const r = await db.query(
    `UPDATE restaurant_addons SET ends_at = $3 WHERE restaurant_id = $1 AND addon_key = $2 AND (ends_at IS NULL OR ends_at > $3) RETURNING id`,
    [restaurantId, addonKey, now],
  );
  if (!r.rowCount) throw notFound('This restaurant does not have it.', 'addon_not_found');
  await bump(db, restaurantId);
  await recordAdminAudit(db, { actor, action: 'feature.addon_ended', restaurantId, target: addonKey, summary: `${addonKey} ended.`, details: { addonKey }, at: now });
}

/** Level (1 to 5, or null for none) and business type, both editable by admins with an audit entry. */
export async function setLevel(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const fields: Record<string, string> = {};
  let levelId: string | null | undefined;
  if (body.level !== undefined) {
    if (body.level === null) levelId = null;
    else if (Number.isInteger(body.level) && (body.level as number) >= 1 && (body.level as number) <= 5) levelId = `level_${body.level}`;
    else fields.level = 'Choose a level from 1 (Basic) to 5 (Automated).';
  }
  let businessType: string | null | undefined;
  if (body.businessType !== undefined) {
    if (body.businessType === null || BUSINESS_TYPES.includes(String(body.businessType))) businessType = body.businessType as string | null;
    else fields.businessType = `Choose one of: ${BUSINESS_TYPES.join(', ')}.`;
  }
  if (Object.keys(fields).length) throw invalid(fields);
  const before = (await db.query(`SELECT level_id, business_type FROM restaurants WHERE id = $1 FOR UPDATE`, [restaurantId])).rows[0];
  if (!before) throw notFound('This restaurant does not exist.', 'restaurant_not_found');
  await db.query(
    `UPDATE restaurants SET level_id = $2, business_type = $3, feature_version = feature_version + 1 WHERE id = $1`,
    [restaurantId, levelId === undefined ? before.level_id : levelId, businessType === undefined ? before.business_type : businessType],
  );
  const lv = levelId === undefined ? before.level_id : levelId;
  const name = lv ? LEVEL_NAMES[Number(lv.slice(6)) as 1] : 'no level';
  await recordAdminAudit(db, {
    actor, action: 'feature.level_changed', restaurantId, target: name,
    summary: `Level ${name}, business type ${(businessType === undefined ? before.business_type : businessType) ?? 'not set'}.`,
    details: { from: { levelId: before.level_id, businessType: before.business_type }, to: { levelId: lv, businessType: businessType === undefined ? before.business_type : businessType } }, at: now,
  });
}

/** Platform kill switch (layer 1), super admins only, with a reason. */
export async function setKillSwitch(db: Db, actor: AdminActor, key: unknown, body: Record<string, unknown>, now: Date) {
  const k = checkKey(key);
  if (typeof body.killed !== 'boolean') throw invalid({ killed: 'Choose paused or running.' });
  const reason = reasonOf(body, true);
  await db.query(
    `INSERT INTO feature_kill_switches(feature_key, killed, reason, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (feature_key) DO UPDATE SET killed = $2, reason = $3, changed_by = $4, changed_at = $5`,
    [k, body.killed, reason, actor.email, now],
  );
  await db.query(`UPDATE restaurants SET feature_version = feature_version + 1`);
  const f = featureDef(k);
  await recordAdminAudit(db, { actor, action: 'feature.kill_switch', target: f.name, summary: `${f.name} ${body.killed ? 'paused' : 'running again'} everywhere: ${reason}`, details: { featureKey: k, killed: body.killed, reason }, at: now });
  return { featureKey: k, killed: body.killed as boolean };
}

/** Everything the admin Features tab needs for one restaurant (or one of its outlets). */
export async function adminFeatures(db: Db, s: FeatureScope, now: Date) {
  const inp = await featureInputs(db, s, now);
  const resolved = resolveFeatures(inp);
  const addons = await db.query(
    `SELECT addon_key, started_at, ends_at, monthly_paise, usage_rate_paise, usage_cap, approved_by FROM restaurant_addons
      WHERE restaurant_id = $1 AND (ends_at IS NULL OR ends_at > $2) ORDER BY started_at`,
    [s.restaurantId, now],
  );
  const overrides = await db.query(
    `SELECT feature_key, outlet_id, enabled, limit_value, expires_at, reason, created_by, created_at FROM feature_overrides
      WHERE restaurant_id = $1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY created_at`,
    [s.restaurantId, now],
  );
  return {
    level: inp.level, levelName: inp.level ? LEVEL_NAMES[inp.level as 1] : null, businessType: inp.businessType,
    grandfathered: inp.grandfathered, version: inp.version,
    features: featureList(resolved).map((f) => ({ ...f, entitled: entitled(inp, f.key), switch: inp.settings[f.key] ?? null })),
    addons: addons.rows.map((a) => ({
      addonKey: a.addon_key, startedAt: new Date(a.started_at).toISOString(), endsAt: a.ends_at ? new Date(a.ends_at).toISOString() : null,
      monthlyPaise: a.monthly_paise == null ? null : Number(a.monthly_paise), usageRatePaise: a.usage_rate_paise == null ? null : Number(a.usage_rate_paise),
      usageCap: a.usage_cap, approvedBy: a.approved_by,
    })),
    overrides: overrides.rows.map((o) => ({
      featureKey: o.feature_key, outletId: o.outlet_id, enabled: o.enabled, limitValue: o.limit_value,
      expiresAt: o.expires_at ? new Date(o.expires_at).toISOString() : null, reason: o.reason, createdBy: o.created_by,
    })),
  };
}

export async function killSwitches(db: Db) {
  const r = await db.query(`SELECT feature_key, killed, reason, changed_by, changed_at FROM feature_kill_switches ORDER BY feature_key`);
  return r.rows.map((k) => ({ featureKey: k.feature_key, killed: k.killed, reason: k.reason, changedBy: k.changed_by, changedAt: new Date(k.changed_at).toISOString() }));
}
