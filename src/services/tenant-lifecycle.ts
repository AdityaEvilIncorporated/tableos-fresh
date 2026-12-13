import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import { deleteTenantRows } from '../ops/tenant-data.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const DELETE_WINDOW_DAYS = 30;
export const EXPORT_FRESH_DAYS = 7;
export const CLOSED = 'This restaurant is closed on TableOS. Contact TableOS support.';
export const GST_NOTE = 'GST law requires accounts and invoices to be kept for 72 months. The owner keeps that copy: make sure they downloaded the export.';

export type Lifecycle = 'archive' | 'delete' | 'restore';

async function load(db: Db, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const r = await db.query(`SELECT id, name, status, archived_at, deleted_at, delete_after FROM restaurants WHERE id = $1 FOR UPDATE`, [id]);
  if (!r.rowCount) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  return r.rows[0] as { id: string; name: string; status: string; archived_at: Date | null; deleted_at: Date | null; delete_after: Date | null };
}

export function lifecycleView(r: { status: string; archived_at?: Date | string | null; deleted_at?: Date | string | null; delete_after?: Date | string | null }) {
  const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
  return { status: r.status, archivedAt: iso(r.archived_at), deletedAt: iso(r.deleted_at), deleteAfter: iso(r.delete_after) };
}

/**
 * archive: closed, data kept, export still available. delete: like archive, removed for good after 30 days unless restored.
 * restore: back to active from archived or deleted. Returns the new state and a summary for the admin audit.
 */
export async function changeLifecycle(db: Db, id: string, action: Lifecycle, now: Date) {
  const r = await load(db, id);
  if (action === 'archive') {
    if (r.status === 'archived') throw conflict(`${r.name} is already archived.`, 'already_archived');
    if (r.status === 'deleted') throw conflict(`${r.name} is deleted. Restore it first.`, 'is_deleted');
    await db.query(`UPDATE restaurants SET status = 'archived', archived_at = $2, status_seq = status_seq + 1, updated_at = now() WHERE id = $1`, [id, now]);
    return { summary: `${r.name} archived (closed, data kept).`, from: r.status };
  }
  if (action === 'delete') {
    if (r.status === 'deleted') throw conflict(`${r.name} is already deleted.`, 'already_deleted');
    const after = new Date(now.getTime() + DELETE_WINDOW_DAYS * 86400_000);
    await db.query(`UPDATE restaurants SET status = 'deleted', deleted_at = $2, delete_after = $3, status_seq = status_seq + 1, updated_at = now() WHERE id = $1`, [id, now, after]);
    return { summary: `${r.name} deleted; it can be restored until ${after.toISOString().slice(0, 10)}.`, from: r.status };
  }
  if (r.status !== 'archived' && r.status !== 'deleted') throw conflict(`${r.name} is not archived or deleted.`, 'not_closed');
  await db.query(`UPDATE restaurants SET status = 'active', archived_at = NULL, deleted_at = NULL, delete_after = NULL, status_seq = status_seq + 1, updated_at = now() WHERE id = $1`, [id]);
  return { summary: `${r.name} restored to active.`, from: r.status };
}

/**
 * Remove a deleted restaurant for good: only after the 30-day window, with its name typed to confirm and an export
 * made in the last 7 days. Must run as the database owner role (audit rows are removed with the restaurant).
 * The owner's sign-in account goes too when it belongs to no other restaurant. Returns what the admin audit keeps.
 */
export async function purgeRestaurant(db: Db, id: string, confirmName: unknown, now: Date) {
  const r = await load(db, id);
  if (r.status !== 'deleted') throw conflict('Delete the restaurant first. It can be removed for good 30 days later.', 'not_deleted');
  if (r.delete_after && new Date(r.delete_after) > now) {
    throw conflict(`This restaurant can be removed for good from ${new Date(r.delete_after).toISOString().slice(0, 10)}. Until then it can be restored.`, 'in_window');
  }
  if (typeof confirmName !== 'string' || confirmName.trim() !== r.name) throw invalid({ confirmName: `Type the restaurant name exactly: ${r.name}` });
  const exp = await db.query(
    `SELECT sha256, created_at FROM tenant_exports WHERE restaurant_id = $1 AND created_at >= $2 ORDER BY created_at DESC LIMIT 1`,
    [id, new Date(now.getTime() - EXPORT_FRESH_DAYS * 86400_000)],
  );
  if (!exp.rowCount) throw new AppError(409, 'export_needed', `Make a data export first (in the last ${EXPORT_FRESH_DAYS} days) and give it to the owner. ${GST_NOTE}`);
  const members = (await db.query(`SELECT user_id FROM restaurant_members WHERE restaurant_id = $1`, [id])).rows.map((x) => x.user_id as string);
  const counts = await deleteTenantRows(db, id);
  await db.query(`DELETE FROM restaurants WHERE id = $1`, [id]);
  // Sign-in accounts of owners who have no other restaurant (sessions and keys go with them by cascade).
  const gone = members.length
    ? (await db.query(`DELETE FROM "user" u WHERE u.id = ANY($1) AND u.role = 'owner' AND NOT EXISTS (SELECT 1 FROM restaurant_members m WHERE m.user_id = u.id) RETURNING id`, [members])).rowCount
    : 0;
  return { name: r.name, exportSha256: exp.rows[0].sha256 as string, rows: Object.values(counts).reduce((a, n) => a + n, 0), accounts: gone ?? 0 };
}
