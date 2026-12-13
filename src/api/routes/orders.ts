import { Hono, type Context } from 'hono';
import { badRequest } from '../../core/errors.ts';
import { withTenant } from '../../db/tenant.ts';
import {
  addItem, cancelLine, mergeOrders, moveOrder, readOrder, readTicket, removeLine, sendToKitchen, updateLine, type OrderScope,
} from '../../services/orders.ts';
import type { AppEnv } from '../app.ts';
import { operational, posOf, requirePos } from '../middleware/pos.ts';
import { planWritable } from '../middleware/pos.ts';
import { assertFeature, guardedInHandler, requireFeature } from '../middleware/features.ts';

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

/** Orders and kitchen tickets. Every role with a PIN may take orders. */
export function orderRoutes() {
  const r = new Hono<AppEnv>();
  const take = requirePos('orders.take');
  guardedInHandler('order_notes');

  r.get('/tables/:id/order', take, async (c) => {
    const s = scope(c);
    return c.json(await withTenant(s, (db) => readOrder(db, s.outletId, c.req.param('id'))));
  });
  r.post('/tables/:id/items', take, operational, planWritable, async (c) => {
    const s = scope(c);
    const b = await body(c);
    if (typeof b.note === 'string' && b.note.trim()) await assertFeature(c, 'order_notes');
    const out = await withTenant(s, (db) => addItem(db, s, c.req.param('id'), b));
    return c.json({ ...out.order, lineId: out.lineId, message: 'Added.' }, 201);
  });
  r.post('/tables/:id/send', take, operational, async (c) => {
    const s = scope(c);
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
