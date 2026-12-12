import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { invalid } from '../core/errors.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export interface AuditEntry {
  restaurantId: string;
  outletId: string | null;
  staffId?: string | null;
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  /** Short sentence shown in the activity log, for example `Bill INV/2026-27/00012 voided: Wrong table`. */
  summary: string;
  details?: Record<string, unknown>;
  at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Append one entry. The app role may insert and read the log, never change it. */
export async function recordAudit(db: Db, e: AuditEntry) {
  await db.query(
    `INSERT INTO audit_log(id, restaurant_id, outlet_id, actor_staff_id, actor_user_id, action, entity, entity_id, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      randomUUID(), e.restaurantId, e.outletId, e.staffId ?? null, e.userId ?? null, e.action, e.entity,
      e.entityId && UUID.test(e.entityId) ? e.entityId : null,
      JSON.stringify({ summary: e.summary, ...(e.details ?? {}) }), e.at.toISOString(),
    ],
  );
}

export interface AuditView {
  id: string;
  at: string;
  action: string;
  entity: string;
  entityId: string | null;
  summary: string;
  staff: { name: string; role: string } | null;
  details: Record<string, unknown>;
}

export const AUDIT_LIMIT = 500;

/** Newest first, for the outlet, between two instants; `action` filters by a prefix such as `bill.` or `stock.`. */
export async function listAudit(db: Db, outletId: string, q: { from: Date; to: Date; action?: string; limit?: number }): Promise<AuditView[]> {
  const limit = Math.min(Math.max(q.limit ?? 200, 1), AUDIT_LIMIT);
  if (q.action !== undefined && !/^[a-z]+(\.[a-z_]*)?$/.test(q.action)) throw invalid({ action: 'Choose a kind of activity from the list.' });
  const r = await db.query(
    `SELECT a.id, a.created_at, a.action, a.entity, a.entity_id, a.details, s.name AS staff_name, s.role AS staff_role
       FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_staff_id
      WHERE a.outlet_id = $1 AND a.created_at >= $2 AND a.created_at < $3 AND ($4 = '' OR a.action LIKE $4 || '%')
      ORDER BY a.created_at DESC, a.id LIMIT ${limit}`,
    [outletId, q.from.toISOString(), q.to.toISOString(), q.action ?? ''],
  );
  return r.rows.map((row) => {
    const details = (typeof row.details === 'string' ? JSON.parse(row.details) : row.details ?? {}) as Record<string, unknown>;
    const { summary, ...rest } = details;
    return {
      id: row.id,
      at: new Date(row.created_at).toISOString(),
      action: row.action,
      entity: row.entity,
      entityId: row.entity_id ?? null,
      summary: String(summary ?? row.action),
      staff: row.staff_name ? { name: row.staff_name, role: row.staff_role } : null,
      details: rest,
    };
  });
}

/** When each currently out-of-stock item was marked, and by whom (from the log; null when it predates the log). */
export async function stockMarks(db: Db, outletId: string, itemIds: string[]) {
  const out = new Map<string, { at: string; by: string | null }>();
  if (!itemIds.length) return out;
  const r = await db.query(
    `SELECT a.entity_id, a.created_at, s.name FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_staff_id
      WHERE a.outlet_id = $1 AND a.action = 'stock.out' AND a.entity_id = ANY($2::uuid[]) ORDER BY a.created_at ASC`,
    [outletId, itemIds],
  );
  for (const row of r.rows) out.set(row.entity_id, { at: new Date(row.created_at).toISOString(), by: row.name ?? null });
  return out;
}
