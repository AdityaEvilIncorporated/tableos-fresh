import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { addItem, resolveLine, sendToKitchen, type OrderScope } from './orders.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const UNAVAILABLE = 'Ordering is unavailable right now. Please ask the staff.';
export const TOO_MANY_WAITING = 'This table already has 5 orders waiting. Please ask the staff.';
export const PLACED = 'Order sent. Waiting for staff to accept.';
export const ACCEPTED = 'Your order was accepted and sent to the kitchen.';
export const REJECTED = 'The staff could not accept your order. Please ask the staff.';
export const MAX_WAITING = 5;
export const ONLINE_WINDOW_MS = 120_000;

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** QR ordering is open only for an active restaurant whose outlet was seen in the last 120 seconds. */
export async function outletAvailable(db: Db, outletId: string, now: Date): Promise<boolean> {
  const r = await db.query(
    `SELECT r.status, o.last_seen_at FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`,
    [outletId],
  );
  const row = r.rows[0];
  if (!row || row.status !== 'active' || !row.last_seen_at) return false;
  const age = now.getTime() - new Date(row.last_seen_at).getTime();
  return age <= ONLINE_WINDOW_MS;
}

interface StoredLine {
  menuItemId: string;
  variantId: string | null;
  addonIds: string[];
  qty: number;
  note: string;
  name: string;
  variant: string | null;
  addons: string[];
  pricePaise: number;
}

export async function placeQrOrder(db: Db, t: { table_id: string; restaurant_id: string; outlet_id: string }, body: Record<string, unknown>, now: Date) {
  if (!(await outletAvailable(db, t.outlet_id, now))) throw conflict(UNAVAILABLE, 'ordering_unavailable');
  const items = body.items;
  if (!Array.isArray(items) || !items.length) throw invalid({ items: 'Add at least one item.' });
  if (items.length > 50) throw invalid({ items: 'Order at most 50 lines at a time.' });
  // One waiting-order check per table at a time.
  await db.query(`SELECT 1 FROM tables WHERE id = $1 FOR UPDATE`, [t.table_id]);
  const waiting = await db.query(`SELECT count(*)::int AS n FROM qr_orders WHERE table_id = $1 AND status = 'pending'`, [t.table_id]);
  if (waiting.rows[0].n >= MAX_WAITING) throw conflict(TOO_MANY_WAITING, 'too_many_waiting');
  const lines: StoredLine[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') throw invalid({ items: 'Each item needs a menu item and a quantity.' });
    const l = await resolveLine(db, t.outlet_id, raw as Record<string, unknown>);
    lines.push({
      menuItemId: l.item.id,
      variantId: l.variant?.id ?? null,
      addonIds: l.addons.map((a) => a.id),
      qty: l.qty,
      note: l.note,
      name: l.item.name,
      variant: l.variant?.name ?? null,
      addons: l.addons.map((a) => a.name),
      pricePaise: (l.unit + l.addonsPaise) * l.qty,
    });
  }
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
  const r = await db.query(
    `INSERT INTO qr_orders(restaurant_id, outlet_id, table_id, items_json, note, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [t.restaurant_id, t.outlet_id, t.table_id, JSON.stringify(lines), note, now],
  );
  return { id: r.rows[0].id as string, status: 'pending' as const, message: PLACED };
}

const STATUS_MESSAGE = { pending: PLACED, accepted: ACCEPTED, rejected: REJECTED } as const;

/** What the customer's page shows for one order (looked up by its unguessable id). */
export async function publicOrderStatus(db: Db, id: string) {
  if (!isUuid(id)) throw notFound('This order does not exist. Please ask the staff.');
  const r = await db.query(`SELECT id, status FROM qr_orders WHERE id = $1`, [id]);
  if (!r.rowCount) throw notFound('This order does not exist. Please ask the staff.');
  const status = r.rows[0].status as keyof typeof STATUS_MESSAGE;
  return { order: { id, status }, message: STATUS_MESSAGE[status] };
}

export async function listQrOrders(db: Db, outletId: string, status = 'pending') {
  const r = await db.query(
    `SELECT q.id, q.status, q.items_json, q.note, q.reason, q.created_at, q.decided_at, t.id AS table_id, t.label, s.name AS decided_by
       FROM qr_orders q JOIN tables t ON t.id = q.table_id LEFT JOIN staff s ON s.id = q.decided_by
      WHERE q.outlet_id = $1 AND q.status = $2 ORDER BY q.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 100`,
    [outletId, status],
  );
  return r.rows.map((x) => ({
    id: x.id as string,
    status: x.status as string,
    tableId: x.table_id as string,
    table: x.label as string,
    items: (x.items_json as StoredLine[]).map((l) => ({ name: l.name, variant: l.variant, addons: l.addons, qty: l.qty, note: l.note, pricePaise: l.pricePaise })),
    totalPaise: (x.items_json as StoredLine[]).reduce((n, l) => n + l.pricePaise, 0),
    note: x.note as string,
    reason: x.reason as string | null,
    decidedBy: x.decided_by as string | null,
    createdAt: new Date(x.created_at).toISOString(),
  }));
}

async function lockPending(db: Db, outletId: string, id: string) {
  if (!isUuid(id)) throw notFound('This QR order does not exist. Reload QR orders to see the current list.');
  const r = await db.query(`SELECT * FROM qr_orders WHERE id = $1 AND outlet_id = $2 FOR UPDATE`, [id, outletId]);
  if (!r.rowCount) throw notFound('This QR order does not exist. Reload QR orders to see the current list.');
  const q = r.rows[0];
  if (q.status !== 'pending') throw conflict(`This QR order was already ${q.status}.`, 'qr_decided');
  return q;
}

/** Accept: add the lines to the table's order (opening one if needed) and send them to the kitchen. */
export async function acceptQrOrder(db: Db, s: OrderScope, id: string) {
  const q = await lockPending(db, s.outletId, id);
  for (const l of q.items_json as StoredLine[]) {
    await addItem(db, s, q.table_id, { menuItemId: l.menuItemId, variantId: l.variantId ?? undefined, addonIds: l.addonIds, qty: l.qty, note: l.note });
  }
  const sent = await sendToKitchen(db, s, q.table_id);
  await db.query(`UPDATE qr_orders SET status = 'accepted', order_id = $2, decided_by = $3, decided_at = $4 WHERE id = $1`, [
    id, sent.order.order?.id ?? null, s.staffId, s.now,
  ]);
  return { ...sent, message: `QR order for table ${sent.order.table.label} accepted and sent to the kitchen.` };
}

export async function rejectQrOrder(db: Db, s: OrderScope, id: string, body: Record<string, unknown>) {
  await lockPending(db, s.outletId, id);
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) || null : null;
  await db.query(`UPDATE qr_orders SET status = 'rejected', reason = $2, decided_by = $3, decided_at = $4 WHERE id = $1`, [id, reason, s.staffId, s.now]);
  return { message: 'QR order rejected.' };
}
