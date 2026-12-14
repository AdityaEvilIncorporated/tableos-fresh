import { Hono, type Context } from 'hono';
import { AppError, badRequest } from '../../core/errors.ts';
import { hubContext } from '../../db/context.ts';
import { withTenant } from '../../db/tenant.ts';
import { issueBill, listApprovals, listBills, previewBill, readBill, recordPayment, refundBill, voidBill } from '../../services/billing.ts';
import type { AppEnv } from '../app.ts';
import { operational, requirePos } from '../middleware/pos.ts';
import { planWritable } from '../middleware/pos.ts';
import { printScope, scope } from './orders.ts';
import { assertFeature, guardedInHandler, requireFeature } from '../middleware/features.ts';

export const body = async (c: Context) => {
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

export const RESYNC_NEEDED = 'Restored from backup. Connect to the internet once so invoice numbers continue correctly.';

/** GST bills, payments, voids, refunds and the approvals log. */
export function billRoutes() {
  const r = new Hono<AppEnv>();
  const issue = requirePos('bill.issue');
  guardedInHandler('discounts_with_pin', 'card_payment_record');
  const discount = async (c: Context<AppEnv>, b: Record<string, unknown>) => {
    if (b.discount !== undefined && b.discount !== null) await assertFeature(c, 'discounts_with_pin');
  };

  r.post('/tables/:id/bill/preview', issue, async (c) => {
    const s = scope(c);
    const b = await body(c);
    await discount(c, b);
    return c.json(await withTenant(s, (db) => previewBill(db, s, c.req.param('id'), b)));
  });
  r.post('/tables/:id/bill', issue, operational, planWritable, async (c) => {
    const s = await printScope(c);
    if (hubContext()?.billingBlocked()) throw new AppError(409, 'resync_needed', RESYNC_NEEDED);
    const b = await body(c);
    await discount(c, b);
    const out = await withTenant(s, (db) => issueBill(db, s, c.req.param('id'), b));
    return c.json({ ...out, message: `Bill ${out.bill.invoice} issued.` }, 201);
  });
  r.get('/bills', requirePos('orders.take'), async (c) => {
    const s = scope(c);
    const q = { date: c.req.query('date') || undefined, status: c.req.query('status') || undefined };
    return c.json({ bills: await withTenant(s, (db) => listBills(db, s.outletId, q)) });
  });
  r.get('/bills/:id', requirePos('orders.take'), async (c) => {
    const s = scope(c);
    return c.json({ bill: await withTenant(s, (db) => readBill(db, s.outletId, c.req.param('id'))) });
  });
  r.post('/bills/:id/payments', requirePos('payment.record'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    if (typeof b.method === 'string' && b.method.toLowerCase() === 'card') await assertFeature(c, 'card_payment_record');
    return c.json(await withTenant(s, (db) => recordPayment(db, s, c.req.param('id'), b)), 201);
  });
  r.post('/bills/:id/void', issue, operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    return c.json(await withTenant(s, (db) => voidBill(db, s, c.req.param('id'), b)));
  });
  r.post('/bills/:id/refund', requirePos('payment.record'), requireFeature('void_and_refund'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    return c.json(await withTenant(s, (db) => refundBill(db, s, c.req.param('id'), b)), 201);
  });
  r.get('/approvals', requirePos('approval.give'), async (c) => {
    const s = scope(c);
    return c.json({ approvals: await withTenant(s, (db) => listApprovals(db, s.outletId)) });
  });
  return r;
}
