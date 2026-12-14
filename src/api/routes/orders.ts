import { Hono, type Context } from 'hono';
import { badRequest } from '../../core/errors.ts';
import { withTenant } from '../../db/tenant.ts';
import {
  addItem, cancelLine, mergeOrders, moveOrder, readOrder, readTicket, removeLine, sendToKitchen, updateLine, type OrderScope,
} from '../../services/orders.ts';
import type { AppEnv } from '../app.ts';
import { operational, posOf, requirePos } from '../middleware/pos.ts';
import { planWritable } from '../middleware/pos.ts';
import { assertFeature, guardedInHandler, printFlags, requireFeature } from '../middleware/features.ts';
import { cancelEmptyCounterOrder, createCounterOrder, listCounterOrders, tableState } from '../../services/counter.ts';

const body = async (c: Context) => {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let b: unknown;
  try {
    b = JSON.parse(text);
  } catch {
    throw badRequest('The request body is not valid JSON. Fix it and send again.', 'invalid_json');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

export function scope(c: Context<AppEnv>): OrderScope {
  const p = posOf(c);
  return {
    restaurantId: p.restaurantId,
    outletId: p.outletId,
    restaurantStatus: p.restaurantStatus,
    staffId: p.staff.id,
    staffName: p.staff.name,
    staffRole: p.staff.role,
    now: c.get('clock').now(),
  };
}

/** The order scope with this outlet's print switches (kitchen tickets and bills are only printed when switched on). */
export async function printScope(c: Context<AppEnv>): Promise<OrderScope> {
  return { ...scope(c), print: await printFlags(c) };
}

/** Orders and kitchen tickets. Every role with a PIN may take orders. */
export function orderRoutes() {
  const r = new Hono<AppEnv>();
  const take = requirePos('orders.take');
  guardedInHandler('order_notes', 'tables_move_and_merge');

  // Orders without a table (Basic and Counter levels, and takeaway anywhere).
  r.get('/counter-orders', take, async (c) => {
    const s = scope(c);
    c.header('cache-control', 'no-store');
    return c.json(await withTenant(s, (db) => listCounterOrders(db, s.outletId, s.now)));
  });
  r.post('/counter-orders', take, operational, planWritable, async (c) => {
    const s = scope(c);
    const out = await withTenant(s, (db) => createCounterOrder(db, s));
    return c.json({ ...out, message: `Order #${out.orderNo} started.` }, 201);
  });
  r.post('/counter-orders/:id/cancel', take, operational, async (c) => {
    const s = scope(c);
    const out = await withTenant(s, (db) => cancelEmptyCounterOrder(db, s, c.req.param('id')));
    return c.json({ message: `Order ${out.label} cancelled.` });
  });

  r.get('/tables/:id/order', take, async (c) => {
    const s = scope(c);
    return c.json(await withTenant(s, (db) => readOrder(db, s.outletId, c.req.param('id'))));
  });
  r.post('/tables/:id/items', take, operational, planWritable, async (c) => {
    const s = scope(c);
    const b = await body(c);
    if (typeof b.note === 'string' && b.note.trim()) await assertFeature(c, 'order_notes');
    // A new order at a table needs tables; an open one can always be finished, and counter orders never need them.
    const t = await withTenant(s, (db) => tableState(db, s.outletId, c.req.param('id')));
    if (t?.kind === 'table' && !t.live) await assertFeature(c, 'tables_move_and_merge');
    const out = await withTenant(s, (db) => addItem(db, s, c.req.param('id'), b));
    return c.json({ ...out.order, lineId: out.lineId, message: 'Added.' }, 201);
  });
  r.post('/tables/:id/send', take, operational, async (c) => {
    const s = await printScope(c);
    const out = await withTenant(s, (db) => sendToKitchen(db, s, c.req.param('id')));
    const message = out.tickets.length > 1
      ? `Sent to kitchen: ${out.tickets.map((k) => `KOT ${k.number}${k.stationName ? ` (${k.stationName})` : ''}`).join(', ')}.`
      : 'Sent to kitchen';
    return c.json({ ...out.order, ticket: out.ticket, tickets: out.tickets, message });
  });
  r.post('/tables/:id/move', take, requireFeature('tables_move_and_merge'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    const out = await withTenant(s, (db) => moveOrder(db, s, c.req.param('id'), b));
    return c.json({ ...out.order, message: out.message });
  });
  r.post('/tables/:id/merge', take, requireFeature('tables_move_and_merge'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    const out = await withTenant(s, (db) => mergeOrders(db, s, c.req.param('id'), b));
    return c.json({ ...out.order, message: out.message });
  });

  r.patch('/order-items/:id', take, operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    if (typeof b.note === 'string' && b.note.trim()) await assertFeature(c, 'order_notes');
    return c.json({ ...(await withTenant(s, (db) => updateLine(db, s, c.req.param('id'), b))), message: 'Saved.' });
  });
  r.delete('/order-items/:id', take, operational, async (c) => {
    const s = scope(c);
    const out = await withTenant(s, (db) => removeLine(db, s, c.req.param('id')));
    return c.json({ ...out.order, message: `${out.removed} removed.` });
  });
  r.post('/order-items/:id/cancel', take, requireFeature('cancel_kitchen_ticket'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    const out = await withTenant(s, (db) => cancelLine(db, s, c.req.param('id'), b));
    const name = out.ticket.lines[0]?.name ?? 'Item';
    return c.json({ ...out.order, ticket: out.ticket, message: `${name} cancelled. A cancel ticket was sent to the kitchen. Reason: ${out.ticket.reason}` });
  });

  r.get('/kitchen-tickets/:id', take, async (c) => {
    const s = scope(c);
    return c.json({ ticket: await withTenant(s, (db) => readTicket(db, c.req.param('id'))) });
  });
  return r;
}
