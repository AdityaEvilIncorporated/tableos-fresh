import type pg from 'pg';
import { invalid } from '../core/errors.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export interface AdminActor {
  id: string;
  email: string;
}

export interface AdminAuditEntry {
  actor: AdminActor;
  action: string;
  restaurantId?: string | null;
  /** What was changed, for example the restaurant name or the admin's email. */
  target?: string;
  summary: string;
  details?: Record<string, unknown>;
  at: Date;
}

export async function recordAdminAudit(db: Db, e: AdminAuditEntry) {
  await db.query(
    `INSERT INTO admin_audit_log(created_at, actor_user_id, actor_email, action, target_restaurant_id, target, summary, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.at.toISOString(), e.actor.id, e.actor.email, e.action, e.restaurantId ?? null, (e.target ?? '').slice(0, 200), e.summary.slice(0, 500), JSON.stringify(e.details ?? {})],
  );
}

export interface AdminAuditView {
  id: string;
  at: string;
  adminEmail: string;
  action: string;
  restaurantId: string | null;
  restaurantName: string | null;
  target: string;
  summary: string;
  details: Record<string, unknown>;
}

const PAGE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Newest first, 100 at a time; `before` is the `at` of the last entry already shown. */
export async function listAdminAudit(
  db: Db,
  q: { admin?: string; action?: string; restaurant?: string; from?: string; to?: string; before?: string; limit?: number },
): Promise<{ entries: AdminAuditView[]; more: boolean }> {
  const fields: Record<string, string> = {};
  if (q.restaurant && !UUID.test(q.restaurant)) fields.restaurant = 'Choose a restaurant from the list.';
  if (q.action && !/^[a-z_]+(\.[a-z_]*)?$/.test(q.action)) fields.action = 'Choose a kind of action from the list.';
  if (q.from && !DAY.test(q.from)) fields.from = 'Enter the start date as YYYY-MM-DD.';
  if (q.to && !DAY.test(q.to)) fields.to = 'Enter the end date as YYYY-MM-DD.';
  const [beforeAt, beforeId] = (q.before ?? '').split('~');
  if (q.before && (Number.isNaN(Date.parse(beforeAt)) || (beforeId !== undefined && !UUID.test(beforeId)))) fields.before = 'Reload the page and try again.';
  if (Object.keys(fields).length) throw invalid(fields);
  const limit = Math.min(Math.max(q.limit ?? PAGE, 1), PAGE);
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replace('$?', `$${args.length}`));
  };
  if (q.admin) add(`lower(a.actor_email) = lower($?)`, q.admin.trim());
  if (q.action) add(`a.action LIKE $? || '%'`, q.action);
  if (q.restaurant) add(`a.target_restaurant_id = $?`, q.restaurant);
  // Dates are IST business days.
  if (q.from) add(`a.created_at >= ($?::date::timestamp AT TIME ZONE 'Asia/Kolkata')`, q.from);
  if (q.to) add(`a.created_at < (($?::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`, q.to);
  if (q.before) {
    // Order is created_at DESC, id ASC: continue after the last entry shown, ties included.
    args.push(new Date(beforeAt).toISOString());
    const at = `$${args.length}`;
    if (beforeId) {
      args.push(beforeId);
      where.push(`(a.created_at < ${at} OR (a.created_at = ${at} AND a.id > $${args.length}))`);
    } else where.push(`a.created_at < ${at}`);
  }
  const r = await db.query(
    `SELECT a.*, r.name AS restaurant_name FROM admin_audit_log a LEFT JOIN restaurants r ON r.id = a.target_restaurant_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.created_at DESC, a.id LIMIT ${limit + 1}`,
    args,
  );
  const rows = r.rows.slice(0, limit).map((row) => ({
    id: row.id,
    at: new Date(row.created_at).toISOString(),
    adminEmail: row.actor_email,
    action: row.action,
    restaurantId: row.target_restaurant_id ?? null,
    restaurantName: row.restaurant_name ?? null,
    target: row.target,
    summary: row.summary,
    details: row.details ?? {},
  }));
  return { entries: rows, more: r.rows.length > limit };
}
