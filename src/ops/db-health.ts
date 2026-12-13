import type pg from 'pg';

type Db = Pick<pg.PoolClient, 'query'>;
import { backupStatus, type Level } from './backups.ts';

const MIN = 60_000;
const H = 60 * MIN;

/** India time hour (the business day the outlets run on). */
const istHour = (d: Date) => new Date(d.getTime() + 330 * MIN).getUTCHours();
/** Outlets are expected to be online from 9 am to 11 pm India time. */
export const isBusinessHours = (d: Date) => istHour(d) >= 9 && istHour(d) < 23;

export interface HubRow {
  terminal_id: string;
  terminal_name: string;
  restaurant_id: string;
  restaurant_name: string;
  outlet_id: string;
  outlet_code: string;
  outlet_name: string;
  last_seen_at: Date | null;
  app_version: string | null;
  queue_size: number | null;
  oldest_unsynced_at: Date | null;
  sqlite_bytes: string | null;
  last_backup_at: Date | null;
  last_error: string | null;
  reported_at: Date | null;
  sync_epoch: number;
  conflicts: number;
}

/**
 * Health of one hub (docs/database-plan.md section 9):
 * red: no sync for 2 hours (business hours), a change waiting more than an hour, or no local backup in 24 hours;
 * amber: no sync for 15 minutes (business hours), 100 or more changes waiting, or unresolved conflicts.
 */
export function hubLevel(h: Pick<HubRow, 'last_seen_at' | 'queue_size' | 'oldest_unsynced_at' | 'last_backup_at' | 'conflicts'>, now: Date) {
  const reasons: { level: Exclude<Level, 'green'>; text: string }[] = [];
  const ago = (d: Date | null) => (d ? now.getTime() - new Date(d).getTime() : Infinity);
  const open = isBusinessHours(now);
  const seen = ago(h.last_seen_at);
  if (open && seen > 2 * H) reasons.push({ level: 'red', text: h.last_seen_at ? 'No sync for over 2 hours.' : 'Has never synced.' });
  else if (open && seen > 15 * MIN) reasons.push({ level: 'amber', text: 'No sync for over 15 minutes.' });
  if (h.oldest_unsynced_at && ago(h.oldest_unsynced_at) > H) reasons.push({ level: 'red', text: 'A change has waited more than an hour to reach the cloud.' });
  // Only hubs that report their status (queue_size set) can tell us about backups.
  if (h.queue_size !== null && ago(h.last_backup_at) > 24 * H) {
    reasons.push({ level: 'red', text: h.last_backup_at ? 'No backup on the PC in the last 24 hours.' : 'The PC has no backup yet.' });
  }
  if ((h.queue_size ?? 0) >= 100) reasons.push({ level: 'amber', text: `${h.queue_size} changes waiting to sync.` });
  if (h.conflicts > 0) reasons.push({ level: 'amber', text: `${h.conflicts} sync conflicts to review.` });
  const level: Level = reasons.some((r) => r.level === 'red') ? 'red' : reasons.length ? 'amber' : 'green';
  return { level, reasons: reasons.map((r) => r.text) };
}

/** Every Windows app that is the current hub of its outlet. */
export async function listHubs(db: Db, now: Date, restaurantId?: string) {
  const r = await db.query<HubRow>(
    `SELECT t.id AS terminal_id, t.name AS terminal_name, r.id AS restaurant_id, r.name AS restaurant_name,
            o.id AS outlet_id, o.code AS outlet_code, o.name AS outlet_name, t.last_seen_at,
            s.app_version, s.queue_size, s.oldest_unsynced_at, s.sqlite_bytes, s.last_backup_at, s.last_error, s.reported_at,
            o.sync_epoch,
            (SELECT count(*)::int FROM sync_conflicts c WHERE c.outlet_id = o.id AND c.resolved_at IS NULL) AS conflicts
       FROM outlets o
       JOIN terminals t ON t.id = o.hub_terminal_id
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN hub_status s ON s.terminal_id = t.id
      WHERE r.status NOT IN ('archived', 'deleted') AND ($1::uuid IS NULL OR r.id = $1)
      ORDER BY r.name, o.code`,
    [restaurantId ?? null],
  );
  return r.rows.map((h) => {
    const health = hubLevel(h, now);
    return {
      terminalId: h.terminal_id,
      name: h.terminal_name,
      restaurantId: h.restaurant_id,
      restaurant: h.restaurant_name,
      outletId: h.outlet_id,
      outletCode: h.outlet_code,
      outlet: h.outlet_name,
      lastSeenAt: h.last_seen_at ? new Date(h.last_seen_at).toISOString() : null,
      appVersion: h.app_version,
      queueSize: h.queue_size,
      oldestUnsyncedAt: h.oldest_unsynced_at ? new Date(h.oldest_unsynced_at).toISOString() : null,
      lagSeconds: h.oldest_unsynced_at ? Math.max(0, Math.round((now.getTime() - new Date(h.oldest_unsynced_at).getTime()) / 1000)) : 0,
      sqliteBytes: h.sqlite_bytes === null ? null : Number(h.sqlite_bytes),
      lastBackupAt: h.last_backup_at ? new Date(h.last_backup_at).toISOString() : null,
      lastError: h.last_error,
      reportedAt: h.reported_at ? new Date(h.reported_at).toISOString() : null,
      syncEpoch: h.sync_epoch,
      conflicts: h.conflicts,
      ...health,
    };
  });
}
export type HubView = Awaited<ReturnType<typeof listHubs>>[number];

export async function listConflicts(db: Db, opts: { outletId?: string; open?: boolean; limit?: number } = {}) {
  const r = await db.query(
    `SELECT c.id, c.kind, c.entity, c.entity_id, c.details, c.created_at, c.resolved_at, c.resolved_by,
            o.code AS outlet_code, r.name AS restaurant, t.name AS terminal
       FROM sync_conflicts c JOIN outlets o ON o.id = c.outlet_id JOIN restaurants r ON r.id = c.restaurant_id
       LEFT JOIN terminals t ON t.id = c.terminal_id
      WHERE ($1::uuid IS NULL OR c.outlet_id = $1) AND (NOT $2 OR c.resolved_at IS NULL)
      ORDER BY c.created_at DESC LIMIT $3`,
    [opts.outletId ?? null, opts.open ?? true, Math.min(opts.limit ?? 100, 500)],
  );
  return r.rows.map((c) => ({
    id: c.id,
    kind: c.kind as 'overwrote_newer' | 'replaced_pc',
    entity: c.entity,
    entityId: c.entity_id,
    details: c.details,
    createdAt: new Date(c.created_at).toISOString(),
    resolvedAt: c.resolved_at ? new Date(c.resolved_at).toISOString() : null,
    resolvedBy: c.resolved_by,
    outletCode: c.outlet_code,
    restaurant: c.restaurant,
    terminal: c.terminal,
  }));
}

/**
 * The admin DB health page. `full` adds query text (super admins only): parameters are never in it, but table
 * names and filters are.
 */
export async function dbHealth(db: Db, now: Date, full: boolean) {
  const conn = await db.query<{ state: string | null; n: number }>(
    `SELECT state, count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() GROUP BY state`,
  );
  const max = Number((await db.query(`SELECT setting FROM pg_settings WHERE name = 'max_connections'`)).rows[0].setting);
  const inUse = conn.rows.reduce((s, r) => s + r.n, 0);
  const longest = await db.query(
    `SELECT pid, state, usename::text AS "user", extract(epoch FROM now() - query_start)::int AS seconds, left(query, 200) AS query
       FROM pg_stat_activity
      WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid() AND query_start IS NOT NULL
      ORDER BY query_start LIMIT 5`,
  );
  let slow: { query: string; calls: number; meanMs: number; totalMs: number }[] | null = null;
  let slowNote = 'pg_stat_statements is not installed on this database.';
  if ((await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`)).rowCount) {
    try {
      const s = await db.query(
        `SELECT left(query, 200) AS query, calls::int, mean_exec_time AS mean, total_exec_time AS total
           FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          ORDER BY mean_exec_time DESC LIMIT 10`,
      );
      slow = s.rows.map((x) => ({ query: full ? x.query : '', calls: x.calls, meanMs: Math.round(x.mean), totalMs: Math.round(x.total) }));
      slowNote = '';
    } catch (e) {
      slowNote = `Slow queries cannot be read: ${(e as Error).message}`;
    }
  }
  const tables = await db.query(
    `SELECT relname AS name, pg_total_relation_size(relid)::bigint AS bytes, n_live_tup::bigint AS live, n_dead_tup::bigint AS dead,
            greatest(last_vacuum, last_autovacuum) AS vacuumed, greatest(last_analyze, last_autoanalyze) AS analyzed
       FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY pg_total_relation_size(relid) DESC LIMIT 20`,
  );
  const size = Number((await db.query(`SELECT pg_database_size(current_database())::bigint AS b`)).rows[0].b);
  const mig = (await db.query(`SELECT max(name) AS v, count(*)::int AS n FROM schema_migrations`).catch(() => ({ rows: [{ v: null, n: 0 }] }))).rows[0];
  const backups = await backupStatus(db, now);
  const hubs = await listHubs(db, now);
  const integrity = (
    await db.query(`SELECT status, finished_at, details FROM backup_runs WHERE kind = 'integrity' AND location = 'all' ORDER BY started_at DESC LIMIT 1`)
  ).rows[0];
  const lastSync = await db.query(
    `SELECT r.name AS restaurant, o.code, o.name, o.last_seen_at FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE r.status IN ('active', 'draft') ORDER BY o.last_seen_at ASC NULLS FIRST LIMIT 20`,
  );

  const alerts: { level: Exclude<Level, 'green'>; message: string }[] = [];
  if (inUse > max * 0.8) alerts.push({ level: 'red', message: `${inUse} of ${max} connections in use.` });
  const stuck = longest.rows.find((x) => x.seconds > 60);
  if (stuck) alerts.push({ level: 'amber', message: `A query has run for ${stuck.seconds} seconds.` });
  const bloated = tables.rows.filter((t) => Number(t.dead) > 10_000 && Number(t.dead) > Number(t.live) * 0.2);
  if (bloated.length) alerts.push({ level: 'amber', message: `Many dead rows in ${bloated.map((t) => t.name).join(', ')}; check autovacuum.` });
  const red = hubs.filter((h) => h.level === 'red').length;
  if (red) alerts.push({ level: 'red', message: `${red} Windows apps are red.` });
  if (backups.level !== 'green') alerts.push({ level: backups.level, message: 'Backups need attention. Open Backups.' });
  const level: Level = alerts.some((a) => a.level === 'red') ? 'red' : alerts.length ? 'amber' : 'green';

  return {
    level,
    alerts,
    connections: { inUse, max, byState: Object.fromEntries(conn.rows.map((r) => [r.state ?? 'unknown', r.n])) },
    longest: longest.rows.map((x) => ({ pid: x.pid, state: x.state, user: x.user, seconds: x.seconds, query: full ? x.query : '' })),
    slow,
    slowNote,
    databaseBytes: size,
    tables: tables.rows.map((t) => ({
      name: t.name, bytes: Number(t.bytes), live: Number(t.live), dead: Number(t.dead),
      vacuumedAt: t.vacuumed ? new Date(t.vacuumed).toISOString() : null, analyzedAt: t.analyzed ? new Date(t.analyzed).toISOString() : null,
    })),
    migrations: { latest: mig.v as string | null, applied: mig.n as number },
    backups: { level: backups.level, lastGoodExport: backups.lastGoodExport?.finishedAt ?? null, lastVerify: backups.lastVerify?.status ?? null },
    hubs: {
      total: hubs.length,
      green: hubs.filter((h) => h.level === 'green').length,
      amber: hubs.filter((h) => h.level === 'amber').length,
      red,
      maxLagSeconds: hubs.reduce((m, h) => Math.max(m, h.lagSeconds), 0),
    },
    lastSync: lastSync.rows.map((o) => ({ restaurant: o.restaurant, outletCode: o.code, outlet: o.name, lastSeenAt: o.last_seen_at ? new Date(o.last_seen_at).toISOString() : null })),
    integrity: integrity
      ? { status: integrity.status as string, finishedAt: integrity.finished_at ? new Date(integrity.finished_at).toISOString() : null, failed: (integrity.details?.failed ?? []) as unknown[] }
      : null,
  };
}
export type DbHealth = Awaited<ReturnType<typeof dbHealth>>;
