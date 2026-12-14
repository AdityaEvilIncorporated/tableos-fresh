import type pg from 'pg';
import { conflict, notFound } from '../core/errors.ts';
import { businessDate } from '../core/clock.ts';
import { COUNTER_SLOTS, counterSlotRow } from '../shared/counter.ts';
import { lockTable, newOrder, readOrder, type OrderScope } from './orders.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/**
 * Make the outlet's counter slots if they are missing (same ids everywhere, so the cloud and an offline Windows app agree).
 * Cheap when they exist. Called before a counter order starts and before the cloud applies or sends an outlet's changes.
 */
export async function ensureCounterSlots(db: Db, restaurantId: string, outletId: string) {
  const have = await db.query(`SELECT count(*) AS n FROM tables WHERE outlet_id = $1 AND kind = 'counter'`, [outletId]);
  if (Number(have.rows[0].n) >= COUNTER_SLOTS) return;
  const rows = Array.from({ length: COUNTER_SLOTS }, (_, i) => counterSlotRow(restaurantId, outletId, i + 1));
  const cols = Object.keys(rows[0]);
  const values = rows.map((_, r) => `(${cols.map((_c, i) => `$${r * cols.length + i + 1}`).join(', ')})`).join(', ');
  await db.query(`INSERT INTO tables(${cols.join(', ')}) VALUES ${values} ON CONFLICT DO NOTHING`, rows.flatMap((r) => Object.values(r)));
}

/**
 * Orders without a table (feature-switches-spec.md section 8): for outlets with tables switched off (Basic and Counter
 * levels) and for takeaway anywhere. Each order sits on a hidden counter slot and is shown as "Order #<no>"; adding items,
 * sending to the kitchen, billing and payment use the same routes as a table, with the slot's id.
 */
export const COUNTER_FULL = `All ${COUNTER_SLOTS} orders without a table are open. Bill or cancel one first.`;

export async function createCounterOrder(db: Db, s: OrderScope) {
  // The outlet lock makes two tills starting an order at once take different slots and numbers.
  await db.query(`SELECT 1 FROM outlets WHERE id = $1 FOR UPDATE`, [s.outletId]);
  await ensureCounterSlots(db, s.restaurantId, s.outletId);
  const free = await db.query(
    `SELECT t.id FROM tables t
      WHERE t.outlet_id = $1 AND t.kind = 'counter' AND t.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.table_id = t.id AND o.status IN ('open', 'billed'))
      ORDER BY t.position LIMIT 1`,
    [s.outletId],
  );
  if (!free.rowCount) throw conflict(COUNTER_FULL, 'counter_full');
  const t = await lockTable(db, s.outletId, free.rows[0].id);
  const o = await newOrder(db, s, t);
  return { orderNo: o.orderNo!, ...(await readOrder(db, s.outletId, t.id)) };
}

export interface CounterOrderView {
  tableId: string;
  orderId: string;
  orderNo: number;
  status: 'open' | 'billed' | 'closed';
  openedAt: string;
  items: number;
  pending: number;
  amountPaise: number;
  billId: string | null;
  invoice: string | null;
}

/** Open and billed orders without a table, then today's paid ones (newest first). */
export async function listCounterOrders(db: Db, outletId: string, now: Date) {
  const r = await db.query(
    `SELECT o.id, o.table_id, o.order_no, o.status, o.created_at,
            (SELECT count(*) FROM order_items i WHERE i.order_id = o.id AND i.status <> 'cancelled') AS items,
            (SELECT count(*) FROM order_items i WHERE i.order_id = o.id AND i.status = 'pending') AS pending,
            (SELECT coalesce(sum((i.unit_price_paise + i.addons_paise) * i.qty), 0) FROM order_items i
              WHERE i.order_id = o.id AND i.status <> 'cancelled') AS amount,
            b.id AS bill_id, b.invoice_no, b.total_paise
       FROM orders o JOIN tables t ON t.id = o.table_id AND t.kind = 'counter'
       LEFT JOIN bills b ON b.id = (SELECT id FROM bills WHERE order_id = o.id AND status <> 'void' ORDER BY created_at DESC LIMIT 1)
      WHERE o.outlet_id = $1 AND o.order_no IS NOT NULL
        AND (o.status IN ('open', 'billed') OR (o.status = 'closed' AND o.business_date = $2))
      ORDER BY CASE WHEN o.status = 'closed' THEN 1 ELSE 0 END, o.order_no DESC
      LIMIT 200`,
    [outletId, businessDate(now)],
  );
  const view = (x: Record<string, any>): CounterOrderView => ({
    tableId: x.table_id, orderId: x.id, orderNo: Number(x.order_no), status: x.status, openedAt: new Date(x.created_at).toISOString(),
    items: Number(x.items), pending: Number(x.pending), amountPaise: x.total_paise != null ? Number(x.total_paise) : Number(x.amount),
    billId: x.bill_id ?? null, invoice: x.invoice_no ?? null,
  });
  const all = r.rows.map(view);
  return { live: all.filter((o) => o.status !== 'closed'), paid: all.filter((o) => o.status === 'closed') };
}

/** Drop an order that has nothing on it yet (a New order tapped by mistake). Its number is not reused. */
export async function cancelEmptyCounterOrder(db: Db, s: OrderScope, tableId: string) {
  const t = await lockTable(db, s.outletId, tableId);
  if (t.kind !== 'counter') throw notFound('This order does not exist. Go back to Orders.');
  const o = await db.query(`SELECT id, status FROM orders WHERE table_id = $1 AND status IN ('open', 'billed') ORDER BY created_at DESC LIMIT 1`, [t.id]);
  if (!o.rowCount) throw notFound('This order is already closed. Go back to Orders.');
  const items = await db.query(`SELECT 1 FROM order_items WHERE order_id = $1 AND status <> 'cancelled' LIMIT 1`, [o.rows[0].id]);
  if (o.rows[0].status !== 'open' || items.rowCount) throw conflict(`Order ${t.label} has items. Remove them, or cancel sent items with a reason, first.`, 'order_not_empty');
  await db.query(`UPDATE orders SET status = 'cancelled', closed_at = $2, updated_at = now() WHERE id = $1`, [o.rows[0].id, s.now]);
  return { label: t.label };
}

/** The table's kind and whether it has a live order (route checks before taking a new order). */
export async function tableState(db: Db, outletId: string, tableId: string) {
  const r = await db.query(
    `SELECT t.kind, EXISTS (SELECT 1 FROM orders o WHERE o.table_id = t.id AND o.status IN ('open', 'billed')) AS live
       FROM tables t WHERE t.id = $1 AND t.outlet_id = $2 AND t.deleted_at IS NULL`,
    [tableId, outletId],
  );
  return r.rows[0] ? { kind: r.rows[0].kind as 'table' | 'counter', live: Boolean(r.rows[0].live) } : null;
}
