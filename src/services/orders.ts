import { effectiveItemsSql } from './menu.ts';
import type pg from 'pg';
import { businessDate } from '../core/clock.ts';
import type { StaffRole } from '../core/permissions.ts';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import { printTicket } from './printing.ts';
import { listStations, pendingByStation, stationFor, type KdsStatus } from './kds.ts';
import { PLACE_SQL, placeOf } from '../shared/place.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export interface OrderScope {
  restaurantId: string;
  outletId: string;
  restaurantStatus: 'active' | 'suspended' | 'draft' | 'archived' | 'deleted';
  staffId: string;
  staffName: string;
  staffRole: StaffRole;
  now: Date;
  /** Print kitchen tickets and bills (false when printed_kitchen_ticket / printed_bill are switched off). Default true. */
  print?: { kot?: boolean; bill?: boolean };
}

export const NOTHING_TO_SEND = 'There are no new items to send.';
export const SUSPENDED_NEW_ORDER = 'This restaurant is suspended. You can finish open bills, but new orders are blocked.';
export const CANCEL_REASON_NEEDED = 'Enter a reason to cancel a sent item.';
export const billedMessage = (label: string) => `${placeOf(label)} has a bill issued. Void the bill to change the order.`;
export const outOfStockMessage = (name: string) => `${name} is out of stock. Choose another item.`;

interface TableRow {
  id: string;
  /** The table's label, or "#<order no>" for a counter slot with a live order. */
  label: string;
  code: string;
  kind: 'table' | 'counter';
}
interface LiveOrder {
  id: string;
  status: 'open' | 'billed';
}

export interface Addon {
  id: string;
  name: string;
  pricePaise: number;
}
export interface OrderLine {
  id: string;
  menuItemId: string;
  name: string;
  variantName: string | null;
  addons: Addon[];
  qty: number;
  note: string;
  status: 'pending' | 'sent' | 'cancelled';
  unitPricePaise: number;
  linePaise: number;
  gstRate: number;
  ticketNo: number | null;
  /** The KOT's state on the kitchen display, for sent lines. */
  kitchenStatus: KdsStatus | null;
  cancelReason: string | null;
}
export interface TicketView {
  id: string;
  kind: 'new' | 'cancel';
  number: number;
  /** Station code (kitchen, bar, ...) and its name when the outlet has more than one station. */
  station: string;
  stationName: string | null;
  table: string;
  tableCode: string;
  businessDate: string;
  createdAt: string;
  staff: string;
  reason: string | null;
  lines: { qty: number; name: string; variant: string | null; addons: string[]; note: string }[];
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Lock the table row so changes to one table's order happen one at a time. */
export async function lockTable(db: Db, outletId: string, id: unknown): Promise<TableRow> {
  if (!isUuid(id)) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  const r = await db.query(`SELECT id, label, code, kind FROM tables WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, outletId]);
  if (!r.rowCount) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  const t = r.rows[0] as TableRow;
  if (t.kind === 'counter') {
    const o = await db.query(`SELECT order_no FROM orders WHERE table_id = $1 AND status IN ('open', 'billed') ORDER BY created_at DESC LIMIT 1`, [t.id]);
    if (o.rows[0]?.order_no) t.label = `#${o.rows[0].order_no}`;
  }
  return t;
}

/** Start the live order of a table; a counter slot's order gets the outlet's next order number of the business date. */
export async function newOrder(db: Db, s: OrderScope, t: { id: string; kind: string }, opts: { source?: 'pos' | 'qr' } = {}): Promise<LiveOrder & { orderNo: number | null }> {
  if (s.restaurantStatus === 'suspended') throw conflict(SUSPENDED_NEW_ORDER, 'restaurant_suspended');
  const date = businessDate(s.now);
  let orderNo: number | null = null;
  if (t.kind === 'counter') {
    // One writer per outlet at a time: the outlet row lock (cloud) or the hub's single write transaction.
    await db.query(`SELECT 1 FROM outlets WHERE id = $1 FOR UPDATE`, [s.outletId]);
    const r = await db.query(`SELECT coalesce(max(order_no), 0) + 1 AS n FROM orders WHERE outlet_id = $1 AND business_date = $2`, [s.outletId, date]);
    orderNo = Number(r.rows[0].n);
  }
  const o = await db.query(
    `INSERT INTO orders(restaurant_id, outlet_id, table_id, created_by, business_date, order_no, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, status`,
    [s.restaurantId, s.outletId, t.id, s.staffId, date, orderNo, opts.source ?? 'pos'],
  );
  return { ...(o.rows[0] as LiveOrder), orderNo };
}

export async function liveOrder(db: Db, tableId: string): Promise<LiveOrder | null> {
  const r = await db.query(`SELECT id, status FROM orders WHERE table_id = $1 AND status IN ('open', 'billed') ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [tableId]);
  return r.rows[0] ?? null;
}

function assertChangeable(t: TableRow, o: LiveOrder | null) {
  if (o?.status === 'billed') throw conflict(billedMessage(t.label), 'table_billed');
}

// ---------- reading ----------

export async function orderLines(db: Db, orderId: string): Promise<OrderLine[]> {
  const r = await db.query(
    `SELECT i.id, i.item_id, i.name, i.variant_name, i.addons_json, i.qty, i.note, i.status, i.unit_price_paise, i.addons_paise,
            i.gst_rate, i.cancel_reason, k.ticket_no, k.kds_status
       FROM order_items i LEFT JOIN kitchen_tickets k ON k.id = i.ticket_id
      WHERE i.order_id = $1 ORDER BY i.created_at, i.id`,
    [orderId],
  );
  return r.rows.map((x) => {
    const unit = Number(x.unit_price_paise) + Number(x.addons_paise);
    return {
      id: x.id,
      menuItemId: x.item_id,
      name: x.name,
      variantName: x.variant_name,
      addons: x.addons_json,
      qty: x.qty,
      note: x.note,
      status: x.status,
      unitPricePaise: unit,
      linePaise: x.status === 'cancelled' ? 0 : unit * x.qty,
      gstRate: x.gst_rate,
      ticketNo: x.ticket_no ?? null,
      kitchenStatus: x.status === 'sent' ? (x.kds_status ?? null) : null,
      cancelReason: x.cancel_reason,
    };
  });
}

export async function readOrder(db: Db, outletId: string, tableId: string) {
  if (!isUuid(tableId)) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  const t = await db.query(`SELECT id, label, code, seats, kind FROM tables WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL`, [tableId, outletId]);
  if (!t.rowCount) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  const o = await db.query(`SELECT id, status, created_at, order_no FROM orders WHERE table_id = $1 AND status IN ('open', 'billed') ORDER BY created_at DESC LIMIT 1`, [tableId]);
  const counter = t.rows[0].kind === 'counter';
  const orderNo = (o.rows[0]?.order_no ?? null) as number | null;
  const table = {
    id: t.rows[0].id, label: counter && orderNo ? `#${orderNo}` : t.rows[0].label, code: t.rows[0].code, seats: t.rows[0].seats,
    kind: (counter ? 'counter' : 'table') as 'table' | 'counter', orderNo,
  };
  if (!o.rowCount) return { table, status: 'free' as const, order: null };
  const items = await orderLines(db, o.rows[0].id);
  const bill = await db.query(`SELECT id FROM bills WHERE order_id = $1 AND status = 'unpaid' ORDER BY created_at DESC LIMIT 1`, [o.rows[0].id]);
  const live = items.filter((i) => i.status !== 'cancelled');
  return {
    table,
    status: o.rows[0].status === 'billed' ? ('billed' as const) : ('occupied' as const),
    order: {
      id: o.rows[0].id as string,
      status: o.rows[0].status as 'open' | 'billed',
      openedAt: new Date(o.rows[0].created_at).toISOString(),
      items,
      pendingCount: items.filter((i) => i.status === 'pending').length,
      subtotalPaise: live.reduce((s, i) => s + i.linePaise, 0),
      billId: (bill.rows[0]?.id ?? null) as string | null,
    },
  };
}

// ---------- adding and changing lines ----------

/** Check one requested line against the live menu: stock, variant, add-ons, quantity and note. */
export async function resolveLine(db: Db, outletId: string, body: Record<string, unknown>) {
  const s = { outletId };
  const qty = body.qty === undefined ? 1 : body.qty;
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 99) throw invalid({ qty: 'Quantity must be a whole number from 1 to 99.' });
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > 120) throw invalid({ note: 'Keep the note under 120 characters.' });
  if (!isUuid(body.menuItemId)) throw invalid({ menuItemId: 'Choose an item from the menu.' });

  // The outlet's own item, or a chain item with this outlet's price, GST rate and stock.
  const it = await db.query(effectiveItemsSql('AND i.id = $2'), [s.outletId, body.menuItemId]);
  if (!it.rowCount) throw notFound('This item is no longer on the menu. Reload the menu and pick another item.');
  const item = it.rows[0];
  if (item.out_of_stock === true || item.out_of_stock === 1) throw conflict(outOfStockMessage(item.name), 'out_of_stock');

  const variants = (await db.query(`SELECT id, name, price_paise FROM item_variants WHERE item_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [item.id])).rows;
  let variant: { id: string; name: string; price_paise: string } | null = null;
  if (variants.length) {
    variant = variants.find((v) => v.id === body.variantId) ?? null;
    if (!variant) {
      const names = variants.map((v) => v.name);
      const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : names[0];
      throw new AppError(422, 'variant_required', `Choose a variant for ${item.name}: ${list}.`, { variantId: `Choose ${list}.` });
    }
  } else if (body.variantId !== undefined && body.variantId !== null) {
    throw invalid({ variantId: `${item.name} has no variants.` });
  }

  const addonIds = body.addonIds === undefined || body.addonIds === null ? [] : body.addonIds;
  if (!Array.isArray(addonIds) || !addonIds.every(isUuid) || new Set(addonIds).size !== addonIds.length) {
    throw invalid({ addonIds: 'Choose add-ons from the list.' });
  }
  const addonRows = addonIds.length
    ? (await db.query(`SELECT id, name, price_paise, position FROM item_addons WHERE item_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY position, name`, [item.id, addonIds])).rows
    : [];
  if (addonRows.length !== addonIds.length) throw invalid({ addonIds: `Choose add-ons offered for ${item.name}.` });
  const addons: Addon[] = addonRows.map((a) => ({ id: a.id, name: a.name, pricePaise: Number(a.price_paise) }));
  const addonsPaise = addons.reduce((n, a) => n + a.pricePaise, 0);
  const unit = variant ? Number(variant.price_paise) : Number(item.price_paise);

  return { item, variant, addons, addonsPaise, unit, qty: qty as number, note };
}


export async function addItem(db: Db, s: OrderScope, tableId: string, body: Record<string, unknown>) {
  const t = await lockTable(db, s.outletId, tableId);
  let order = await liveOrder(db, t.id);
  assertChangeable(t, order);

  const { item, variant, addons, addonsPaise, unit, qty, note } = await resolveLine(db, s.outletId, body);

  if (!order) order = await newOrder(db, s, t);

  // Tapping the same item again adds to its unsent line.
  const same = await db.query(
    `SELECT id FROM order_items WHERE order_id = $1 AND status = 'pending' AND item_id = $2 AND variant_id IS NOT DISTINCT FROM $3
        AND addons_json = $4::jsonb AND note = $5 LIMIT 1`,
    [order.id, item.id, variant?.id ?? null, JSON.stringify(addons), note],
  );
  let lineId: string;
  if (same.rowCount) {
    lineId = same.rows[0].id;
    await db.query(`UPDATE order_items SET qty = least(qty + $2, 99), updated_at = now() WHERE id = $1`, [lineId, qty]);
  } else {
    const ins = await db.query(
      `INSERT INTO order_items(restaurant_id, outlet_id, order_id, item_id, name, variant_id, variant_name, unit_price_paise,
                               addons_json, addons_paise, gst_rate, qty, note, created_by, tax_class)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [s.restaurantId, s.outletId, order.id, item.id, item.name, variant?.id ?? null, variant?.name ?? null, unit,
        JSON.stringify(addons), addonsPaise, item.gst_rate, qty, note, s.staffId, item.tax_class ?? null],
    );
    lineId = ins.rows[0].id;
  }
  await touch(db, order.id);
  return { lineId, order: await readOrder(db, s.outletId, t.id) };
}

async function touch(db: Db, orderId: string) {
  await db.query(`UPDATE orders SET updated_at = now() WHERE id = $1`, [orderId]);
}

/** The line, its order and its table, locked. */
async function lockLine(db: Db, outletId: string, id: string) {
  if (!isUuid(id)) throw notFound('This item is no longer on the order. Reload the order to see its current lines.');
  const r = await db.query(
    `SELECT i.id, i.order_id, i.status, i.name, i.qty, i.variant_name, i.addons_json, i.note, o.table_id
       FROM order_items i JOIN orders o ON o.id = i.order_id
      WHERE i.id = $1 AND i.outlet_id = $2 AND o.status IN ('open', 'billed')`,
    [id, outletId],
  );
  if (!r.rowCount) throw notFound('This item is no longer on the order. Reload the order to see its current lines.');
  const t = await lockTable(db, outletId, r.rows[0].table_id);
  const o = await liveOrder(db, t.id);
  assertChangeable(t, o);
  return { line: r.rows[0], table: t };
}

export async function updateLine(db: Db, s: OrderScope, id: string, body: Record<string, unknown>) {
  const { line, table } = await lockLine(db, s.outletId, id);
  if (line.status !== 'pending') throw conflict('This item was already sent to the kitchen. Cancel it with a reason instead.', 'line_sent');
  const fields: Record<string, string> = {};
  if (body.qty !== undefined && (typeof body.qty !== 'number' || !Number.isInteger(body.qty) || body.qty < 1 || body.qty > 99)) {
    fields.qty = 'Quantity must be a whole number from 1 to 99.';
  }
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.trim().length > 120)) fields.note = 'Keep the note under 120 characters.';
  if (Object.keys(fields).length) throw invalid(fields);
  await db.query(`UPDATE order_items SET qty = coalesce($2, qty), note = coalesce($3, note), updated_at = now() WHERE id = $1`, [
    id, body.qty ?? null, typeof body.note === 'string' ? body.note.trim() : null,
  ]);
  return readOrder(db, s.outletId, table.id);
}

/** Close the order when nothing unsent or sent is left on it; the table becomes Free. */
async function closeIfEmpty(db: Db, orderId: string, now: Date) {
  const left = await db.query(`SELECT 1 FROM order_items WHERE order_id = $1 AND status <> 'cancelled' LIMIT 1`, [orderId]);
  if (!left.rowCount) await db.query(`UPDATE orders SET status = 'cancelled', closed_at = $2, updated_at = now() WHERE id = $1`, [orderId, now]);
}

export async function removeLine(db: Db, s: OrderScope, id: string) {
  const { line, table } = await lockLine(db, s.outletId, id);
  if (line.status !== 'pending') throw conflict('This item was already sent to the kitchen. Cancel it with a reason instead.', 'line_sent');
  await db.query(`DELETE FROM order_items WHERE id = $1`, [id]);
  await closeIfEmpty(db, line.order_id, s.now);
  return { removed: line.name as string, order: await readOrder(db, s.outletId, table.id) };
}

// ---------- kitchen tickets ----------

async function nextTicketNo(db: Db, s: OrderScope, date: string): Promise<number> {
  const r = await db.query(
    `INSERT INTO ticket_counters(restaurant_id, outlet_id, business_date, last_no) VALUES ($1, $2, $3, 1)
     ON CONFLICT (outlet_id, business_date) DO UPDATE SET last_no = ticket_counters.last_no + 1 RETURNING last_no`,
    [s.restaurantId, s.outletId, date],
  );
  return r.rows[0].last_no;
}

const ticketLine = (x: { qty: number; name: string; variant_name: string | null; addons_json: Addon[]; note: string }) => ({
  qty: x.qty,
  name: x.name,
  variant: x.variant_name,
  addons: (x.addons_json ?? []).map((a) => a.name),
  note: x.note,
});

export async function readTicket(db: Db, id: string): Promise<TicketView> {
  if (!isUuid(id)) throw notFound('This ticket does not exist. Reload the order to see its tickets.');
  const k = await db.query(
    `SELECT k.id, k.kind, k.ticket_no, k.business_date, k.created_at, k.station, k.outlet_id, ${PLACE_SQL()} AS label, t.code, coalesce(s.name, '') AS staff
       FROM kitchen_tickets k JOIN tables t ON t.id = k.table_id JOIN orders o ON o.id = k.order_id LEFT JOIN staff s ON s.id = k.staff_id WHERE k.id = $1`,
    [id],
  );
  if (!k.rowCount) throw notFound('This ticket does not exist. Reload the order to see its tickets.');
  const kt = k.rows[0];
  const stations = await listStations(db, kt.outlet_id);
  const lines = await db.query(
    `SELECT qty, name, variant_name, addons_json, note, cancel_reason FROM order_items
      WHERE ${kt.kind === 'cancel' ? 'cancel_ticket_id' : 'ticket_id'} = $1 ORDER BY created_at, id`,
    [id],
  );
  return {
    id: kt.id,
    kind: kt.kind,
    number: kt.ticket_no,
    station: kt.station ?? 'kitchen',
    stationName: stations.length > 1 ? stationFor(stations, kt.station).name : null,
    table: kt.label,
    tableCode: kt.code,
    businessDate: kt.business_date,
    createdAt: new Date(kt.created_at).toISOString(),
    staff: kt.staff,
    reason: kt.kind === 'cancel' ? (lines.rows[0]?.cancel_reason ?? null) : null,
    lines: lines.rows.map(ticketLine),
  };
}

/**
 * Send every unsent line of the order: one KOT per kitchen station (kitchen, bar, ...), numbered in
 * station order. The caller holds the table lock. Returns the tickets, or null when nothing is unsent.
 */
export async function sendPendingAll(db: Db, s: OrderScope, t: { id: string }, orderId: string): Promise<TicketView[] | null> {
  const stations = await listStations(db, s.outletId);
  const groups = await pendingByStation(db, orderId, stations);
  if (!groups.length) return null;
  const date = businessDate(s.now);
  const tickets: TicketView[] = [];
  for (const g of groups) {
    const no = await nextTicketNo(db, s, date);
    const k = await db.query(
      `INSERT INTO kitchen_tickets(restaurant_id, outlet_id, order_id, table_id, business_date, ticket_no, kind, staff_id, created_at, station)
       VALUES ($1, $2, $3, $4, $5, $6, 'new', $7, $8, $9) RETURNING id`,
      [s.restaurantId, s.outletId, orderId, t.id, date, no, s.staffId, s.now, g.station.code],
    );
    await db.query(`UPDATE order_items SET status = 'sent', ticket_id = $2, updated_at = now() WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [
      g.lineIds, k.rows[0].id,
    ]);
    tickets.push(await readTicket(db, k.rows[0].id));
  }
  await touch(db, orderId);
  if (s.print?.kot !== false) for (const ticket of tickets) await printTicket(db, s, ticket);
  return tickets;
}

/** Send every unsent line; returns the first KOT (older callers) or null when nothing is unsent. */
export async function sendPending(db: Db, s: OrderScope, t: { id: string }, orderId: string) {
  return (await sendPendingAll(db, s, t, orderId))?.[0] ?? null;
}

export async function sendToKitchen(db: Db, s: OrderScope, tableId: string) {
  const t = await lockTable(db, s.outletId, tableId);
  const order = await liveOrder(db, t.id);
  assertChangeable(t, order);
  const tickets = order ? await sendPendingAll(db, s, t, order.id) : null;
  if (!tickets) throw conflict(NOTHING_TO_SEND, 'nothing_to_send');
  return { ticket: tickets[0], tickets, order: await readOrder(db, s.outletId, t.id) };
}

export async function cancelLine(db: Db, s: OrderScope, id: string, body: Record<string, unknown>) {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const { line, table } = await lockLine(db, s.outletId, id);
  if (line.status === 'cancelled') throw conflict(`${line.name} is already cancelled.`, 'already_cancelled');
  if (line.status === 'pending') throw conflict('This item was not sent yet. Remove it instead.', 'line_not_sent');
  if (!reason) throw new AppError(422, 'reason_required', CANCEL_REASON_NEEDED, { reason: CANCEL_REASON_NEEDED });
  if (reason.length > 120) throw invalid({ reason: 'Keep the reason under 120 characters.' });
  const date = businessDate(s.now);
  const no = await nextTicketNo(db, s, date);
  const k = await db.query(
    `INSERT INTO kitchen_tickets(restaurant_id, outlet_id, order_id, table_id, business_date, ticket_no, kind, staff_id, created_at, station)
     VALUES ($1, $2, $3, $4, $5, $6, 'cancel', $7, $8,
             coalesce((SELECT station FROM kitchen_tickets WHERE id = (SELECT ticket_id FROM order_items WHERE id = $9)), 'kitchen')) RETURNING id`,
    [s.restaurantId, s.outletId, line.order_id, table.id, date, no, s.staffId, s.now, id],
  );
  await db.query(
    `UPDATE order_items SET status = 'cancelled', cancel_reason = $2, cancel_ticket_id = $3, updated_at = now() WHERE id = $1`,
    [id, reason, k.rows[0].id],
  );
  // Cancelling a sent item needs no approval; managers and owners count as their own approver.
  const lineAmount = await db.query(`SELECT (unit_price_paise + addons_paise) * qty AS amount FROM order_items WHERE id = $1`, [id]);
  await db.query(
    `INSERT INTO approvals(restaurant_id, outlet_id, action, ref_id, amount_paise, reason, requested_by, approved_by, created_at)
     VALUES ($1, $2, 'cancel_item', $3, $4, $5, $6, $7, $8)`,
    [s.restaurantId, s.outletId, id, lineAmount.rows[0].amount, reason, s.staffId, s.staffRole === 'manager' || s.staffRole === 'owner' ? s.staffId : null, s.now],
  );
  await closeIfEmpty(db, line.order_id, s.now);
  const ticket = await readTicket(db, k.rows[0].id);
  if (s.print?.kot !== false) await printTicket(db, s, ticket);
  return { ticket, order: await readOrder(db, s.outletId, table.id) };
}

// ---------- move and merge ----------

/** Lock both tables in id order so two opposite moves cannot deadlock. */
async function lockPair(db: Db, outletId: string, a: unknown, b: unknown) {
  if (!isUuid(a) || !isUuid(b)) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  if (a === b) throw conflict('Choose a different table.', 'same_table');
  const [first, second] = a < b ? [a, b] : [b, a];
  const x = await lockTable(db, outletId, first);
  const y = await lockTable(db, outletId, second);
  if (x.kind === 'counter' || y.kind === 'counter') throw conflict('Orders without a table cannot be moved or merged.', 'counter_order');
  return a === first ? [x, y] : [y, x];
}

export async function moveOrder(db: Db, s: OrderScope, fromId: string, body: Record<string, unknown>) {
  const [from, to] = await lockPair(db, s.outletId, fromId, body.toTableId);
  const src = await liveOrder(db, from.id);
  if (!src) throw conflict(`Table ${from.label} has no open order to move.`, 'no_order');
  assertChangeable(from, src);
  const dst = await liveOrder(db, to.id);
  if (dst?.status === 'billed') throw conflict(billedMessage(to.label), 'table_billed');
  if (dst) throw conflict(`Table ${to.label} is occupied. Use Merge to combine the orders.`, 'table_occupied');
  await db.query(`UPDATE orders SET table_id = $2, updated_at = now() WHERE id = $1`, [src.id, to.id]);
  return { message: `Order moved from ${from.label} to ${to.label}.`, order: await readOrder(db, s.outletId, to.id) };
}

export async function mergeOrders(db: Db, s: OrderScope, fromId: string, body: Record<string, unknown>) {
  const [from, into] = await lockPair(db, s.outletId, fromId, body.intoTableId);
  const src = await liveOrder(db, from.id);
  if (!src) throw conflict(`Table ${from.label} has no open order to merge.`, 'no_order');
  assertChangeable(from, src);
  const dst = await liveOrder(db, into.id);
  if (!dst) throw conflict(`Table ${into.label} is free. Use Move instead.`, 'table_free');
  assertChangeable(into, dst);
  await db.query(`UPDATE order_items SET order_id = $2, updated_at = now() WHERE order_id = $1`, [src.id, dst.id]);
  await db.query(`UPDATE orders SET status = 'closed', merged_into = $2, closed_at = $3, updated_at = now() WHERE id = $1`, [src.id, dst.id, s.now]);
  await touch(db, dst.id);
  return { message: `Table ${from.label} merged into ${into.label}.`, order: await readOrder(db, s.outletId, into.id) };
}
