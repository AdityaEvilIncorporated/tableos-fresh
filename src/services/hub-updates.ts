import { createHash } from 'node:crypto';
import type pg from 'pg';
import { invalid, notFound } from '../core/errors.ts';
import { compareVersions, isVersion } from '../shared/versions.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/**
 * Staged rollout of Windows app updates (Wave 0 task 0.6). Each released version has a rollout: the share of
 * restaurants that may install it (0 to 100 per cent), or paused. Which restaurants fall inside a share is fixed per
 * version (a hash of restaurant and version), so raising 10 to 50 per cent keeps the first 10 per cent in. A restaurant
 * can be put in the early ring (every rollout that is not paused) or on hold (none).
 *
 * The answer travels in the signed entitlement snapshot as `updates.upTo`: the newest version this restaurant's
 * Windows app may install. Run with the owner pool (control center tables).
 */

export interface Rollout {
  version: string;
  percent: number;
  paused: boolean;
  note: string;
  changedBy: string;
  changedAt: string;
}

export type Ring = 'early' | 'standard' | 'hold';

/** 0 to 99: where a restaurant falls for one version. */
export function bucketOf(restaurantId: string, version: string): number {
  return createHash('sha256').update(`${restaurantId}\n${version}`).digest().readUInt32BE(0) % 100;
}

/** True when this rollout reaches a restaurant in this ring. */
export function reaches(r: Pick<Rollout, 'version' | 'percent' | 'paused'>, restaurantId: string, ring: Ring): boolean {
  if (r.paused || ring === 'hold') return false;
  if (ring === 'early') return true;
  return bucketOf(restaurantId, r.version) < r.percent;
}

const view = (r: Record<string, unknown>): Rollout => ({
  version: String(r.version),
  percent: Number(r.percent),
  paused: Boolean(r.paused),
  note: String(r.note ?? ''),
  changedBy: String(r.changed_by),
  changedAt: new Date(r.changed_at as string).toISOString(),
});

export async function listRollouts(db: Db): Promise<Rollout[]> {
  const r = await db.query(`SELECT * FROM hub_update_rollouts`);
  return r.rows.map(view).sort((a, b) => compareVersions(b.version, a.version));
}

export async function ringOf(db: Db, restaurantId: string): Promise<Ring> {
  const r = await db.query(`SELECT ring FROM hub_update_rings WHERE restaurant_id = $1`, [restaurantId]);
  return (r.rows[0]?.ring as Ring | undefined) ?? 'standard';
}

/** The newest version this restaurant's Windows app may install, or null for none. */
export async function updateAllowance(db: Db, restaurantId: string): Promise<{ upTo: string | null }> {
  const ring = await ringOf(db, restaurantId);
  const ok = (await listRollouts(db)).filter((r) => reaches(r, restaurantId, ring));
  return { upTo: ok[0]?.version ?? null };
}

/** Start or change a rollout (super admins). */
export async function setRollout(db: Db, actor: AdminActor, version: unknown, body: Record<string, unknown>, now: Date): Promise<Rollout> {
  const fields: Record<string, string> = {};
  if (!isVersion(version)) fields.version = 'Write the version as released, for example 1.1.0.';
  const percent = body.percent;
  if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100) fields.percent = 'Use a whole number from 0 to 100.';
  if (typeof body.paused !== 'boolean') fields.paused = 'Choose running or paused.';
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > 500) fields.note = 'Keep the note under 500 characters.';
  if (Object.keys(fields).length) throw invalid(fields);
  const v = version as string;
  const r = await db.query(
    `INSERT INTO hub_update_rollouts(version, percent, paused, note, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (version) DO UPDATE SET percent = $2, paused = $3, note = $4, changed_by = $5, changed_at = $6 RETURNING *`,
    [v, percent, body.paused, note, actor.email, now],
  );
  const out = view(r.rows[0]);
  await recordAdminAudit(db, {
    actor, action: 'hub_update.rollout', target: `Windows app ${v}`,
    summary: out.paused ? `Windows app ${v} paused for every restaurant.` : `Windows app ${v} offered to ${out.percent}% of restaurants.`,
    details: { version: v, percent: out.percent, paused: out.paused, note }, at: now,
  });
  return out;
}

export async function deleteRollout(db: Db, actor: AdminActor, version: string, now: Date) {
  const r = await db.query(`DELETE FROM hub_update_rollouts WHERE version = $1`, [version]);
  if (!r.rowCount) throw notFound('That version has no rollout.');
  await recordAdminAudit(db, { actor, action: 'hub_update.rollout_removed', target: `Windows app ${version}`, summary: `Rollout of Windows app ${version} removed.`, details: { version }, at: now });
}

export async function listRings(db: Db) {
  const r = await db.query(
    `SELECT g.restaurant_id, g.ring, g.reason, g.changed_by, g.changed_at, r.name FROM hub_update_rings g JOIN restaurants r ON r.id = g.restaurant_id ORDER BY r.name`,
  );
  return r.rows.map((x) => ({
    restaurantId: String(x.restaurant_id), restaurantName: String(x.name), ring: x.ring as Ring, reason: String(x.reason),
    changedBy: String(x.changed_by), changedAt: new Date(x.changed_at).toISOString(),
  }));
}

/** Put one restaurant in the early ring, on hold, or back to standard (super admins). */
export async function setRing(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const ring = body.ring;
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const fields: Record<string, string> = {};
  if (ring !== 'early' && ring !== 'hold' && ring !== 'standard') fields.ring = 'Choose early, standard or hold.';
  if (ring !== 'standard' && (reason.length < 3 || reason.length > 500)) fields.reason = 'Write why, in 3 to 500 characters.';
  if (Object.keys(fields).length) throw invalid(fields);
  const rest = await db.query(`SELECT name FROM restaurants WHERE id::text = $1`, [restaurantId]);
  if (!rest.rowCount) throw notFound('That restaurant does not exist.');
  if (ring === 'standard') await db.query(`DELETE FROM hub_update_rings WHERE restaurant_id = $1`, [restaurantId]);
  else {
    await db.query(
      `INSERT INTO hub_update_rings(restaurant_id, ring, reason, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (restaurant_id) DO UPDATE SET ring = $2, reason = $3, changed_by = $4, changed_at = $5`,
      [restaurantId, ring, reason, actor.email, now],
    );
  }
  const name = String(rest.rows[0].name);
  const what = ring === 'early' ? 'gets Windows app updates early' : ring === 'hold' ? 'is held back from Windows app updates' : 'gets Windows app updates in the normal order';
  await recordAdminAudit(db, { actor, action: 'hub_update.ring', restaurantId, target: name, summary: `${name} ${what}.`, details: { ring, reason }, at: now });
  return { ring: ring as Ring };
}

/** Windows apps per version, from their last status report. */
export async function appVersions(db: Db) {
  const r = await db.query(`SELECT app_version, count(*)::int AS n FROM hub_status GROUP BY app_version`);
  return r.rows
    .map((x) => ({ version: String(x.app_version || 'unknown'), count: Number(x.n) }))
    .sort((a, b) => (isVersion(a.version) && isVersion(b.version) ? compareVersions(b.version, a.version) : a.version.localeCompare(b.version)));
}
