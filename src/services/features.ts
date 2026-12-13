import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import {
  BUSINESS_TYPES, BUSINESS_TYPE_ADDS, FEATURES, LEVEL_NAMES, PACK_NAMES, entitled, explain, featureDef, isFeatureKey, levelFeatures, resolveFeatures,
  type FeatureInputs, type FeatureState,
} from '../shared/features.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';
import { chargeProRata, dayStart, listPrice, lockPrice, nextCycleStart, restaurantPrice } from './pricing.ts';

const listPriceOf = async (db: Db, key: string, at: Date) => (await listPrice(db, key, at)).monthlyPaise;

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
    businessType: row.business_type,
    level: row.level ?? null,
    planFeatures: row.level_id ? row.plan_features : null,
    grandfathered: addons.includes('grandfathered'),
    addons,
    overrides: layered(row.overrides),
    settings: layered(row.settings),
    killed: row.killed,
    version: row.feature_version,
    levelId: row.level_id,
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

/**
 * Add a pack (cafe, outlet, bar) or a usage add-on, recorded with who approved it. The restaurant keeps the list price
 * of today (live pricing); while a paid period runs, the rest of it is charged pro rata on the next invoice.
 */
export async function addAddon(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const key = typeof body.addonKey === 'string' ? body.addonKey : '';
  if (!ADDONS().includes(key)) throw invalid({ addonKey: `Choose a pack or add-on: ${ADDONS().join(', ')}.` });
  return grantAddon(db, actor, restaurantId, key, now);
}

/** Give a restaurant a pack, an add-on or (after an accepted request) one feature as a paid extra. */
export async function grantAddon(db: Db, actor: AdminActor, restaurantId: string, key: string, now: Date, price?: { monthlyPaise: number; reason: string }) {
  const open = await db.query(`SELECT 1 FROM restaurant_addons WHERE restaurant_id = $1 AND addon_key = $2 AND (ends_at IS NULL OR ends_at > $3)`, [restaurantId, key, now]);
  if (open.rowCount) throw conflict('This restaurant already has it.', 'addon_exists');
  const name = addonName(key);
  if (price) {
    await db.query(
      `INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, effective_from, reason, created_by) VALUES ($1, $2, 'custom', $3, $4, $5, $6)`,
      [restaurantId, key, price.monthlyPaise, dayStart(now), price.reason, actor.email],
    );
  } else {
    await lockPrice(db, restaurantId, key, now, actor.email);
  }
  const p = await restaurantPrice(db, restaurantId, key, now);
  const r = await db.query(
    `INSERT INTO restaurant_addons(restaurant_id, addon_key, started_at, monthly_paise, usage_rate_paise, usage_cap, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $3) RETURNING id`,
    [restaurantId, key, now, p.monthlyPaise, p.usageRatePaise, p.usageCap, actor.email],
  );
  const proRata = await chargeProRata(db, restaurantId, key, name, now, actor.email);
  await bump(db, restaurantId);
  await recordAdminAudit(db, {
    actor, action: 'feature.addon_added', restaurantId, target: name, summary: `${name} added.`,
    details: { addonKey: key, monthlyPaise: p.monthlyPaise, usageRatePaise: p.usageRatePaise, usageCap: p.usageCap, proRataPaise: proRata }, at: now,
  });
  return { id: r.rows[0].id as string, addonKey: key, monthlyPaise: p.monthlyPaise, proRataPaise: proRata };
}

export const addonName = (key: string) => (key in PACK_NAMES ? `${PACK_NAMES[key as keyof typeof PACK_NAMES]} pack` : isFeatureKey(key) ? featureDef(key).name : key);

/**
 * End a pack or add-on. Removals take effect from the next billing cycle (the end of the paid period), or now when
 * there is no paid period or `now` is asked for. The Grandfathered entitlement is ended the same way.
 */
export async function endAddon(db: Db, actor: AdminActor, restaurantId: string, addonKey: string, now: Date, opts: { immediately?: boolean } = {}) {
  const at = opts.immediately ? now : await nextCycleStart(db, restaurantId, now);
  const r = await db.query(
    `UPDATE restaurant_addons SET ends_at = $3 WHERE restaurant_id = $1 AND addon_key = $2 AND (ends_at IS NULL OR ends_at > $4) RETURNING id`,
    [restaurantId, addonKey, at, now],
  );
  if (!r.rowCount) throw notFound('This restaurant does not have it.', 'addon_not_found');
  await bump(db, restaurantId);
  const name = addonName(addonKey);
  await recordAdminAudit(db, { actor, action: 'feature.addon_ended', restaurantId, target: name, summary: `${name} ends ${at.getTime() === now.getTime() ? 'now' : `on ${at.toISOString().slice(0, 10)}`}.`, details: { addonKey, endsAt: at.toISOString() }, at: now });
  return { endsAt: at.toISOString() };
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
  if (lv && lv !== before.level_id) {
    // A higher level mid-cycle is charged pro rata for the difference; the new level price is kept from today.
    const was = before.level_id ? (await restaurantPrice(db, restaurantId, before.level_id, now)).monthlyPaise : 0;
    await lockPrice(db, restaurantId, lv, now, actor.email);
    const next = (await restaurantPrice(db, restaurantId, lv, now)).monthlyPaise;
    if (next > was) await chargeProRata(db, restaurantId, lv, `Level ${name} (upgrade)`, now, actor.email, next - was);
  }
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

// ---------- owner requests (spec section 7: request inbox) ----------

export interface RequestView {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  outletId: string | null;
  featureKey: string;
  featureName: string;
  status: 'open' | 'quoted' | 'accepted' | 'declined' | 'done';
  requestedBy: string;
  note: string;
  quoteMonthlyPaise: number | null;
  quoteUsagePaise: number | null;
  ownerApprovedAt: string | null;
  ownerApprovedBy: string | null;
  ownerApprovalHow: string | null;
  proratedPaise: number | null;
  declineNote: string | null;
  createdAt: string;
}

const requestView = (r: Record<string, any>): RequestView => ({
  id: r.id, restaurantId: r.restaurant_id, ...(r.restaurant_name ? { restaurantName: r.restaurant_name } : {}), outletId: r.outlet_id,
  featureKey: r.feature_key, featureName: isFeatureKey(r.feature_key) ? featureDef(r.feature_key).name : r.feature_key, status: r.status,
  requestedBy: r.requested_by, note: r.note,
  quoteMonthlyPaise: r.quote_monthly_paise == null ? null : Number(r.quote_monthly_paise), quoteUsagePaise: r.quote_usage_paise == null ? null : Number(r.quote_usage_paise),
  ownerApprovedAt: r.owner_approved_at ? new Date(r.owner_approved_at).toISOString() : null, ownerApprovedBy: r.owner_approved_by, ownerApprovalHow: r.owner_approval_how,
  proratedPaise: r.prorated_paise == null ? null : Number(r.prorated_paise), declineNote: r.decline_note, createdAt: new Date(r.created_at).toISOString(),
});

/** An owner asks for a feature (runs as the app role, under row-level security). One open request per feature. */
export async function createRequest(db: Db, s: { restaurantId: string; outletId: string }, by: string, body: Record<string, unknown>, now: Date) {
  const key = checkKey(body.featureKey);
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > 1000) throw invalid({ note: 'Keep the note under 1000 characters.' });
  const open = await db.query(`SELECT 1 FROM feature_requests WHERE restaurant_id = $1 AND feature_key = $2 AND status IN ('open', 'quoted', 'accepted')`, [s.restaurantId, key]);
  if (open.rowCount) throw conflict(`You already asked for ${featureDef(key).name}. TableOS support will get back to you.`, 'request_open');
  const outletId = featureDef(key).level === 'restaurant' ? null : s.outletId;
  const r = await db.query(
    `INSERT INTO feature_requests(restaurant_id, outlet_id, feature_key, requested_by, note, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
    [s.restaurantId, outletId, key, by, note, now],
  );
  return requestView(r.rows[0]);
}

export async function myRequests(db: Db, restaurantId: string) {
  const r = await db.query(`SELECT * FROM feature_requests WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 100`, [restaurantId]);
  return r.rows.map(requestView);
}

export async function listRequests(db: Db, status: string | undefined) {
  const st = ['open', 'quoted', 'accepted', 'declined', 'done'].includes(status ?? '') ? status : null;
  const r = await db.query(
    `SELECT q.*, r.name AS restaurant_name FROM feature_requests q JOIN restaurants r ON r.id = q.restaurant_id
      WHERE ($1::text IS NULL AND q.status IN ('open', 'quoted', 'accepted')) OR q.status = $1 ORDER BY q.created_at LIMIT 500`,
    [st],
  );
  return r.rows.map(requestView);
}

const HOW = ['phone', 'whatsapp', 'email', 'in_person'] as const;

/**
 * Work a request: quote (monthly price and/or usage rate), record the owner's yes (who, how, when), switch it on
 * (the feature becomes a paid extra at the quoted price, pro rata for the rest of the paid period), or decline.
 */
export async function actOnRequest(db: Db, actor: AdminActor, id: string, body: Record<string, unknown>, now: Date) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('This request does not exist.', 'request_not_found');
  const row = (await db.query(`SELECT * FROM feature_requests WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!row) throw notFound('This request does not exist.', 'request_not_found');
  const req = requestView(row);
  const name = req.featureName;
  const action = body.action;
  const done = (s: string) => ['declined', 'done'].includes(s);
  if (done(req.status)) throw conflict(`This request is already ${req.status}.`, 'request_closed');
  const save = async (sets: string, params: unknown[]) =>
    requestView((await db.query(`UPDATE feature_requests SET ${sets}, updated_at = $2, decided_by = $3 WHERE id = $1 RETURNING *`, [id, now, actor.email, ...params])).rows[0]);
  const audit = (what: string, details: Record<string, unknown>) =>
    recordAdminAudit(db, { actor, action: `feature.request_${what}`, restaurantId: req.restaurantId, target: name, summary: `Request for ${name}: ${what}.`, details: { requestId: id, ...details }, at: now });

  if (action === 'quote') {
    const fields: Record<string, string> = {};
    const m = body.monthlyPaise == null || body.monthlyPaise === '' ? null : Number(body.monthlyPaise);
    const u = body.usagePaise == null || body.usagePaise === '' ? null : Number(body.usagePaise);
    if (m != null && (!Number.isInteger(m) || m < 0)) fields.monthlyPaise = 'Enter an amount in paise, 0 or more.';
    if (u != null && (!Number.isInteger(u) || u < 0)) fields.usagePaise = 'Enter an amount in paise, 0 or more.';
    if (m == null && u == null) fields.monthlyPaise = 'Enter a monthly price or a usage rate (0 for free).';
    if (Object.keys(fields).length) throw invalid(fields);
    const out = await save(`status = 'quoted', quote_monthly_paise = $4, quote_usage_paise = $5`, [m, u]);
    await audit('quoted', { monthlyPaise: m, usagePaise: u });
    return out;
  }
  if (action === 'approve') {
    if (req.status !== 'quoted') throw conflict('Quote a price first, then record the owner\'s approval.', 'not_quoted');
    const fields: Record<string, string> = {};
    const who = typeof body.approvedBy === 'string' ? body.approvedBy.trim() : '';
    if (who.length < 2 || who.length > 100) fields.approvedBy = 'Write who said yes, like the owner\'s name.';
    if (!HOW.includes(body.how as (typeof HOW)[number])) fields.how = 'Choose phone, WhatsApp, email or in person.';
    const at = body.approvedAt ? new Date(String(body.approvedAt)) : now;
    if (Number.isNaN(at.getTime()) || at > now) fields.approvedAt = 'Choose when the owner said yes (not in the future).';
    if (Object.keys(fields).length) throw invalid(fields);
    const out = await save(`status = 'accepted', owner_approved_at = $4, owner_approved_by = $5, owner_approval_how = $6`, [at, who, body.how]);
    await audit('approved', { approvedBy: who, how: body.how, approvedAt: at.toISOString() });
    return out;
  }
  if (action === 'switch_on') {
    if (req.status !== 'accepted') throw conflict('Record the owner\'s approval first, then switch it on.', 'not_accepted');
    const inputs = await featureInputs(db, { restaurantId: req.restaurantId, outletId: req.outletId }, now);
    let prorated = 0;
    if (!entitled(inputs, req.featureKey)) {
      const g = await grantAddon(db, actor, req.restaurantId, req.featureKey, now, { monthlyPaise: req.quoteMonthlyPaise ?? 0, reason: `Quoted on request ${id.slice(0, 8)}` });
      prorated = g.proRataPaise;
    }
    // Clear any switch-off so the feature is on where it was asked for.
    await db.query(
      `DELETE FROM feature_settings WHERE restaurant_id = $1 AND feature_key = $2 AND NOT enabled AND (outlet_id IS NULL OR outlet_id = $3)`,
      [req.restaurantId, req.featureKey, req.outletId],
    );
    await bump(db, req.restaurantId);
    const out = await save(`status = 'done', prorated_paise = $4`, [prorated]);
    await audit('switched_on', { proRataPaise: prorated });
    return out;
  }
  if (action === 'decline') {
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (note.length < 3 || note.length > 500) throw invalid({ note: 'Write why, in 3 to 500 characters. The owner sees it.' });
    const out = await save(`status = 'declined', decline_note = $4`, [note]);
    await audit('declined', { note });
    return out;
  }
  throw invalid({ action: 'Choose quote, approve, switch_on or decline.' });
}

/** What changes if a restaurant moves to another level or business type (for the selector's preview). */
export async function previewLevel(db: Db, restaurantId: string, q: { level?: string; businessType?: string }, now: Date) {
  const inp = await featureInputs(db, { restaurantId, outletId: null }, now);
  const before = resolveFeatures(inp);
  const level = q.level === undefined || q.level === '' ? inp.level : q.level === 'none' ? null : Number(q.level);
  if (level != null && !(Number.isInteger(level) && level >= 1 && level <= 5)) throw invalid({ level: 'Choose a level from 1 to 5.' });
  const businessType = q.businessType === undefined || q.businessType === '' ? inp.businessType : q.businessType === 'none' ? null : q.businessType;
  if (businessType && !BUSINESS_TYPES.includes(businessType)) throw invalid({ businessType: `Choose one of: ${BUSINESS_TYPES.join(', ')}.` });
  const after = resolveFeatures({ ...inp, level, planFeatures: level == null ? null : levelFeatures(level), businessType });
  const changes = FEATURES.filter((f) => before[f.key].on !== after[f.key].on).map((f) => ({ key: f.key, name: f.name, built: f.built, from: before[f.key].on, to: after[f.key].on }));
  const price = async (lv: number | null) => (lv == null ? 0 : (await restaurantPrice(db, restaurantId, `level_${lv}`, now)).monthlyPaise);
  return {
    level, businessType, changes,
    turnsOn: changes.filter((c) => c.to).length, turnsOff: changes.filter((c) => !c.to).length,
    priceFromPaise: await price(inp.level), priceToPaise: level === inp.level ? await price(inp.level) : level == null ? 0 : (await listPriceOf(db, `level_${level}`, now)),
    suggestedPacks: businessType ? BUSINESS_TYPE_ADDS[businessType].packs : [],
  };
}

/** Typical level and packs per built-in template (a suggestion on the create form; nothing is applied unless chosen). */
export const FEATURE_PRESETS: Record<string, { level: number; packs: string[] }> = {
  cafe: { level: 3, packs: ['cafe'] },
  dhaba: { level: 2, packs: [] },
  fine_dining: { level: 3, packs: [] },
  qsr: { level: 2, packs: [] },
  bar: { level: 3, packs: ['bar'] },
};

/**
 * At create: the business type follows the template (or the form); a level and packs only when the form chose them.
 * Without a level the restaurant has every built feature (the owner's direction: build for the biggest restaurants first).
 */
export async function applyFeaturePreset(db: Db, actor: AdminActor, restaurantId: string, templateKey: string | null, body: Record<string, unknown>, now: Date) {
  const bt = body.businessType !== undefined ? body.businessType : templateKey && BUSINESS_TYPES.includes(templateKey) ? templateKey : undefined;
  if (body.level !== undefined && body.level !== null) await setLevel(db, actor, restaurantId, { level: body.level, businessType: bt ?? null }, now);
  else if (bt !== undefined) {
    if (bt !== null && !BUSINESS_TYPES.includes(String(bt))) throw invalid({ businessType: `Choose one of: ${BUSINESS_TYPES.join(', ')}.` });
    await db.query(`UPDATE restaurants SET business_type = $2 WHERE id = $1`, [restaurantId, bt]);
  }
  if (Array.isArray(body.packs)) for (const p of body.packs) {
    if (typeof p !== 'string' || !(p in PACK_NAMES)) throw invalid({ packs: `Choose packs from: ${Object.keys(PACK_NAMES).join(', ')}.` });
    await grantAddon(db, actor, restaurantId, p, now);
  }
}
