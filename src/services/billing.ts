import type pg from 'pg';
import { businessDate, financialYear } from '../core/clock.ts';
import { AppError, conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { type Discount } from '../core/gst.ts';
import { computeTaxBill, isTaxRegime, lineTaxClass, type TaxRegime } from '../core/tax.ts';
import { formatPaise } from '../core/money.ts';
import { pinLookup, verifyPin } from '../core/pin.ts';
import { TOO_MANY_APPROVER_PINS, approverFailures } from '../core/limiter.ts';
import { billToDoc } from '../shared/bill-doc.ts';
import { printDoc } from './printing.ts';
import { PLACE_SQL, placeOf } from '../shared/place.ts';
import { liveOrder, lockTable, sendPending, type OrderScope } from './orders.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const METHODS = ['cash', 'card', 'upi'] as const;
/** Training bills (setup wizard) use this placeholder year and the TEST-000001 series. */
export const TEST_FY = '0000';
export type Method = (typeof METHODS)[number];

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const APPROVER_ROLES = ['manager', 'owner'];
const isApproverRole = (r: string) => APPROVER_ROLES.includes(r);

// ---------- approvals ----------

/** The manager or owner whose PIN was given, or 403. Approvals do not count towards the PIN lockout. */
export async function approverByPin(db: Db, outletId: string, pin: unknown): Promise<{ id: string; name: string }> {
  const wrong = forbidden('That PIN does not belong to a manager or owner of this outlet.', 'wrong_approver');
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) throw wrong;
  const key = (await db.query(`SELECT pin_key FROM outlets WHERE id = $1`, [outletId])).rows[0].pin_key as string;
  const s = (
    await db.query(`SELECT id, name, role, pin_hash FROM staff WHERE outlet_id = $1 AND pin_lookup = $2 AND active AND deleted_at IS NULL`, [
      outletId, pinLookup(pin, key),
    ])
  ).rows[0];
  if (!s || !isApproverRole(s.role) || !(await verifyPin(pin, s.pin_hash))) throw wrong;
  return { id: s.id, name: s.name };
}

/** Managers and owners approve their own actions; others need an approver PIN. */
async function approval(db: Db, s: OrderScope, pin: unknown, what: string): Promise<string> {
  if (isApproverRole(s.staffRole)) return s.staffId;
  if (pin === undefined || pin === null || pin === '') {
    throw forbidden(`A manager or owner must approve this ${what}. Enter their PIN.`, 'approval_required');
  }
  // Approval PINs are not part of the till's sign-in lockout, but repeated wrong ones are refused for a while.
  const key = `${s.outletId}:${s.staffId}`;
  if (approverFailures.blocked(key)) throw new AppError(429, 'too_many_attempts', TOO_MANY_APPROVER_PINS);
  try {
    return (await approverByPin(db, s.outletId, pin)).id;
  } catch (e) {
    if (e instanceof AppError && e.code === 'wrong_approver') approverFailures.hit(key);
    throw e;
  }
}

async function logApproval(
  db: Db, s: OrderScope, a: { action: 'discount' | 'void' | 'refund'; refId: string; amount: number | null; reason: string | null; approvedBy: string },
) {
  await db.query(
    `INSERT INTO approvals(restaurant_id, outlet_id, action, ref_id, amount_paise, reason, requested_by, approved_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [s.restaurantId, s.outletId, a.action, a.refId, a.amount, a.reason, s.staffId, a.approvedBy, s.now],
  );
}

export async function listApprovals(db: Db, outletId: string, limit = 200) {
  const r = await db.query(
    `SELECT a.id, a.action, a.amount_paise, a.reason, a.created_at,
            rq.name AS requested_by, ap.name AS approved_by,
            coalesce(b.invoice_no, rb.invoice_no, oi.name) AS ref_label
       FROM approvals a
       LEFT JOIN staff rq ON rq.id = a.requested_by
       LEFT JOIN staff ap ON ap.id = a.approved_by
       LEFT JOIN bills b ON b.id = a.ref_id
       LEFT JOIN refunds rf ON rf.id = a.ref_id
       LEFT JOIN bills rb ON rb.id = rf.bill_id
       LEFT JOIN order_items oi ON oi.id = a.ref_id
      WHERE a.outlet_id = $1 ORDER BY a.created_at DESC LIMIT $2`,
    [outletId, limit],
  );
  return r.rows.map((x) => ({
    id: x.id as string,
    action: x.action as string,
    ref: (x.ref_label ?? null) as string | null,
    amountPaise: x.amount_paise === null ? null : Number(x.amount_paise),
    reason: x.reason as string | null,
    requestedBy: x.requested_by as string | null,
    approvedBy: (x.approved_by ?? null) as string | null,
    createdAt: new Date(x.created_at).toISOString(),
  }));
}

// ---------- bills ----------

function parseDiscount(v: unknown): Discount | null {
  if (v === undefined || v === null) return null;
  const d = v as { type?: unknown; value?: unknown };
  if (d.type === 'percent') {
    if (typeof d.value !== 'number' || !Number.isInteger(d.value) || d.value < 0 || d.value > 100) {
      throw invalid({ discount: 'A percentage discount must be a whole number from 0 to 100.' });
    }
    return { type: 'percent', value: d.value };
  }
  if (d.type === 'amount') {
    if (typeof d.value !== 'number' || !Number.isInteger(d.value) || d.value < 0) throw invalid({ discount: 'Enter the discount amount in rupees, like 50 or 50.50.' });
    return { type: 'amount', value: d.value };
  }
  throw invalid({ discount: 'Choose a percentage or a flat amount.' });
}

async function billableLines(db: Db, orderId: string) {
  const r = await db.query(
    `SELECT name, variant_name, addons_json, qty, unit_price_paise + addons_paise AS rate, gst_rate, tax_class
       FROM order_items WHERE order_id = $1 AND status <> 'cancelled' ORDER BY created_at, id`,
    [orderId],
  );
  return r.rows.map((x) => {
    const addons = (x.addons_json as { name: string }[]).map((a) => a.name);
    return {
      name: addons.length ? `${x.name} + ${addons.join(', ')}` : (x.name as string),
      variant: x.variant_name as string | null,
      qty: x.qty as number,
      rate: Number(x.rate),
      amount: Number(x.rate) * x.qty,
      gstRate: x.gst_rate as number,
      taxClass: lineTaxClass(x.tax_class as string | null, x.gst_rate as number),
    };
  });
}

/** The restaurant's GST regime (src/core/tax.ts): regular charges GST; composition and unregistered do not. */
export async function taxRegime(db: Db, restaurantId: string): Promise<TaxRegime> {
  const r = (await db.query(`SELECT tax_regime FROM restaurants WHERE id = $1`, [restaurantId])).rows[0]?.tax_regime;
  return isTaxRegime(r) ? r : 'regular';
}

/** Bill totals in the shape bills had before tax classes, plus the tax-class fields. */
function billTotals(lines: Awaited<ReturnType<typeof billableLines>>, discount: Discount | null, regime: TaxRegime) {
  const t = computeTaxBill(lines, discount, regime);
  return {
    subtotal: t.subtotal, discount: t.discount, taxable: t.taxable, cgst: t.cgst, sgst: t.sgst, roundOff: t.roundOff, total: t.total,
    lines: t.lines,
    taxes: t.taxes,
    taxRegime: regime, vat: t.vat, vatTotals: t.vatTotals,
  };
}

/** Totals for the bill summary before it is issued (nothing is saved). */
export async function previewBill(db: Db, s: OrderScope, tableId: string, body: Record<string, unknown>) {
  const t = await lockTable(db, s.outletId, tableId);
  const order = await liveOrder(db, t.id);
  if (!order) throw conflict(`${placeOf(t.label)} has no order to bill.`, 'no_order');
  const lines = await billableLines(db, order.id);
  const discount = parseDiscount(body.discount);
  const totals = billTotals(lines, discount, await taxRegime(db, s.restaurantId));
  if (discount?.type === 'amount' && discount.value > totals.subtotal) throw invalid({ discount: `The discount cannot be more than the subtotal of ${formatPaise(totals.subtotal)}.` });
  return {
    ...totals,
    lines: lines.map((l, i) => ({ ...l, taxClass: l.taxClass.code, discount: totals.lines[i].discount, taxable: totals.lines[i].taxable })),
  };
}

/**
 * Issue the bill for a table. `test` (the setup wizard's training bill) numbers it from the separate TEST- series,
 * so real invoice numbers still start at 1 for the first real bill and are never reused.
 */
export async function issueBill(db: Db, s: OrderScope, tableId: string, body: Record<string, unknown>, opts: { test?: boolean } = {}) {
  const t = await lockTable(db, s.outletId, tableId);
  const order = await liveOrder(db, t.id);
  if (!order) throw conflict(`${placeOf(t.label)} has no order to bill.`, 'no_order');
  if (order.status === 'billed') throw conflict(`${placeOf(t.label)} already has a bill issued.`, 'already_billed');
  const discount = parseDiscount(body.discount);
  let approvedBy: string | null = null;
  if (discount && discount.value > 0) approvedBy = await approval(db, s, body.approverPin, 'discount');

  const ticket = await sendPending(db, s, t, order.id); // unsent items go to the kitchen first
  const lines = await billableLines(db, order.id);
  if (!lines.length) throw conflict(`${placeOf(t.label)} has no items to bill.`, 'no_items');
  const regime = await taxRegime(db, s.restaurantId);
  const totals = billTotals(lines, discount, regime);
  if (discount?.type === 'amount' && discount.value > totals.subtotal) {
    throw invalid({ discount: `The discount cannot be more than the subtotal of ${formatPaise(totals.subtotal)}.` });
  }

  // The counter row lock makes simultaneous bills take consecutive numbers.
  const fy = opts.test ? TEST_FY : financialYear(s.now);
  const seq = opts.test
    ? ((await db.query(`SELECT coalesce(max(seq), 0) + 1 AS n FROM bills WHERE outlet_id = $1 AND fy = $2`, [s.outletId, TEST_FY])).rows[0].n as number)
    : ((
        await db.query(
          `INSERT INTO invoice_counters(restaurant_id, outlet_id, fy, last_seq) VALUES ($1, $2, $3, 1)
           ON CONFLICT (outlet_id, fy) DO UPDATE SET last_seq = invoice_counters.last_seq + 1 RETURNING last_seq`,
          [s.restaurantId, s.outletId, fy],
        )
      ).rows[0].last_seq as number);
  const code = (await db.query(`SELECT code FROM outlets WHERE id = $1`, [s.outletId])).rows[0].code as string;
  const invoice = opts.test ? `TEST-${String(seq).padStart(6, '0')}` : `${code}/${fy}/${String(seq).padStart(6, '0')}`;
  const b = await db.query(
    `INSERT INTO bills(restaurant_id, outlet_id, order_id, table_id, invoice_no, fy, seq, business_date, discount_kind, discount_value,
                       subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, round_off_paise, total_paise, created_by, created_at, is_test,
                       tax_regime, vat_paise)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) RETURNING id`,
    [s.restaurantId, s.outletId, order.id, t.id, invoice, fy, seq, businessDate(s.now), discount?.type ?? null, discount?.value ?? null,
      totals.subtotal, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.roundOff, totals.total, s.staffId, s.now, Boolean(opts.test),
      regime, totals.vat],
  );
  const billId = b.rows[0].id as string;
  for (const [i, l] of lines.entries()) {
    const tl = totals.lines[i];
    await db.query(
      `INSERT INTO bill_lines(restaurant_id, outlet_id, bill_id, position, name, variant_name, qty, rate_paise, amount_paise, discount_paise,
                              taxable_paise, gst_rate, cgst_paise, sgst_paise, tax_class, vat_paise)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [s.restaurantId, s.outletId, billId, i, l.name, l.variant, l.qty, l.rate, l.amount, tl.discount, tl.taxable, l.gstRate, tl.cgst, tl.sgst,
        l.taxClass.code, tl.vat],
    );
  }
  await db.query(`UPDATE orders SET status = 'billed', updated_at = now() WHERE id = $1`, [order.id]);
  if (approvedBy && totals.discount > 0) {
    await logApproval(db, s, { action: 'discount', refId: billId, amount: totals.discount, reason: typeof body.reason === 'string' ? body.reason.trim() || null : null, approvedBy });
  }
  const bill = await readBill(db, s.outletId, billId);
  if (s.print?.bill !== false) await printDoc(db, s, 'bill', billId, billToDoc(bill));
  return { bill, ticket };
}

export async function readBill(db: Db, outletId: string, id: string) {
  if (!isUuid(id)) throw notFound('This bill does not exist. Open the table again to see its current bill.');
  const r = await db.query(
    `SELECT b.*, ${PLACE_SQL()} AS table_label, t.code AS table_code, r.name AS r_name, r.address AS r_address, r.gstin AS r_gstin, r.fssai AS r_fssai,
            s.name AS created_by_name
       FROM bills b JOIN tables t ON t.id = b.table_id JOIN orders o ON o.id = b.order_id JOIN restaurants r ON r.id = b.restaurant_id
       LEFT JOIN staff s ON s.id = b.created_by
      WHERE b.id = $1 AND b.outlet_id = $2`,
    [id, outletId],
  );
  if (!r.rowCount) throw notFound('This bill does not exist. Open the table again to see its current bill.');
  const b = r.rows[0];
  const lines = (await db.query(`SELECT * FROM bill_lines WHERE bill_id = $1 ORDER BY position`, [id])).rows;
  const payments = (await db.query(`SELECT p.*, s.name AS staff_name FROM payments p LEFT JOIN staff s ON s.id = p.staff_id WHERE bill_id = $1 ORDER BY created_at, id`, [id])).rows;
  const refunds = (await db.query(`SELECT f.*, s.name AS staff_name FROM refunds f LEFT JOIN staff s ON s.id = f.staff_id WHERE bill_id = $1 ORDER BY created_at, id`, [id])).rows;
  const regime: TaxRegime = isTaxRegime(b.tax_regime) ? b.tax_regime : 'regular';
  const byRate = new Map<number, { rate: number; taxable: number; cgst: number; sgst: number }>();
  const vatByRate = new Map<number, { rate: number; taxable: number; vat: number }>();
  for (const l of lines) {
    const c = lineTaxClass(l.tax_class, l.gst_rate);
    if (c.kind === 'vat') {
      const v = vatByRate.get(c.rateBp / 100) ?? { rate: c.rateBp / 100, taxable: 0, vat: 0 };
      v.taxable += Number(l.taxable_paise);
      v.vat += Number(l.vat_paise ?? 0);
      vatByRate.set(v.rate, v);
      continue;
    }
    // GST rows only on a regular restaurant's bill; exempt lines carry no tax row.
    if (c.kind !== 'gst' || regime !== 'regular') continue;
    const t = byRate.get(l.gst_rate) ?? { rate: l.gst_rate, taxable: 0, cgst: 0, sgst: 0 };
    t.taxable += Number(l.taxable_paise);
    t.cgst += Number(l.cgst_paise);
    t.sgst += Number(l.sgst_paise);
    byRate.set(l.gst_rate, t);
  }
  const total = Number(b.total_paise);
  const paid = Number(b.paid_paise);
  const issuedAt = new Date(b.created_at);
  const ist = new Date(issuedAt.getTime() + 330 * 60_000).toISOString();
  return {
    id: b.id as string,
    invoice: b.invoice_no as string,
    invoiceNumber: b.invoice_no as string,
    status: b.status as 'unpaid' | 'paid' | 'refunded' | 'void',
    tableId: b.table_id as string,
    table: b.table_label as string,
    orderId: b.order_id as string,
    businessDate: b.business_date as string,
    issuedAt: issuedAt.toISOString(),
    date: `${ist.slice(8, 10)}-${ist.slice(5, 7)}-${ist.slice(0, 4)}`,
    time: ist.slice(11, 16),
    issuedBy: b.created_by_name as string | null,
    restaurant: { name: b.r_name, address: b.r_address, gstin: b.r_gstin, fssai: b.r_fssai },
    discountKind: b.discount_kind as 'percent' | 'amount' | null,
    discountValue: b.discount_value === null ? null : Number(b.discount_value),
    subtotal: Number(b.subtotal_paise),
    discount: Number(b.discount_paise),
    taxable: Number(b.taxable_paise),
    cgst: Number(b.cgst_paise),
    sgst: Number(b.sgst_paise),
    roundOff: Number(b.round_off_paise),
    total,
    paid,
    refunded: Number(b.refunded_paise),
    balance: b.status === 'unpaid' ? total - paid : 0,
    voidReason: b.void_reason as string | null,
    isTest: Boolean(b.is_test),
    taxes: [...byRate.values()].sort((a, c) => a.rate - c.rate),
    taxRegime: regime,
    vat: Number(b.vat_paise ?? 0),
    vatTotals: [...vatByRate.values()].sort((a, c) => a.rate - c.rate),
    lines: lines.map((l) => ({
      name: l.name as string, variant: l.variant_name as string | null, qty: l.qty as number,
      rate: Number(l.rate_paise), amount: Number(l.amount_paise), gstRate: l.gst_rate as number,
      taxClass: lineTaxClass(l.tax_class, l.gst_rate).code,
    })),
    payments: payments.map((p) => ({
      id: p.id as string, method: p.method as Method, amount: Number(p.amount_paise), reference: p.reference as string | null,
      by: p.staff_name as string | null, at: new Date(p.created_at).toISOString(),
    })),
    refunds: refunds.map((f) => ({
      id: f.id as string, method: f.method as Method, amount: Number(f.amount_paise), reason: f.reason as string,
      by: f.staff_name as string | null, at: new Date(f.created_at).toISOString(),
    })),
  };
}
export type BillView = Awaited<ReturnType<typeof readBill>>;

async function lockBill(db: Db, outletId: string, id: string) {
  if (!isUuid(id)) throw notFound('This bill does not exist. Open the table again to see its current bill.');
  const r = await db.query(`SELECT * FROM bills WHERE id = $1 AND outlet_id = $2 FOR UPDATE`, [id, outletId]);
  if (!r.rowCount) throw notFound('This bill does not exist. Open the table again to see its current bill.');
  return r.rows[0];
}

async function openShiftId(db: Db, outletId: string): Promise<string | null> {
  return (await db.query(`SELECT id FROM shifts WHERE outlet_id = $1 AND closed_at IS NULL`, [outletId])).rows[0]?.id ?? null;
}

const parseMethod = (m: unknown): Method => {
  if (typeof m !== 'string' || !METHODS.includes(m.toLowerCase() as Method)) throw invalid({ method: 'Choose Cash, Card or UPI.' });
  return m.toLowerCase() as Method;
};
const parsePositive = (v: unknown, field: string, msg: string) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw invalid({ [field]: msg });
  return v;
};

export async function recordPayment(db: Db, s: OrderScope, billId: string, body: Record<string, unknown>) {
  const b = await lockBill(db, s.outletId, billId);
  if (b.status === 'void') throw conflict('This bill is void. Bill the table again.', 'bill_void');
  if (b.status !== 'unpaid') throw conflict('This bill is already paid. Open Bills to see its payments.', 'bill_paid');
  const method = parseMethod(body.method);
  const balance = Number(b.total_paise) - Number(b.paid_paise);
  const amount = body.amount === undefined || body.amount === null ? balance : parsePositive(body.amount, 'amount', 'Enter an amount more than zero.');
  if (amount > balance) {
    throw conflict(`Amount is more than the balance due of ${formatPaise(balance)}. Enter ${formatPaise(balance)} or less.`, 'overpayment');
  }
  const reference = typeof body.reference === 'string' ? body.reference.trim().slice(0, 60) || null : null;
  let change: number | null = null;
  if (method === 'cash' && body.received !== undefined && body.received !== null) {
    const received = parsePositive(body.received, 'received', 'Enter the amount received.');
    if (received < amount) throw invalid({ received: `Amount received must be at least ${formatPaise(amount)}.` });
    change = received - amount;
  }
  await db.query(
    `INSERT INTO payments(restaurant_id, outlet_id, bill_id, method, amount_paise, reference, shift_id, business_date, staff_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [s.restaurantId, s.outletId, billId, method, amount, method === 'cash' ? null : reference, await openShiftId(db, s.outletId), businessDate(s.now), s.staffId, s.now],
  );
  const paid = Number(b.paid_paise) + amount;
  const full = paid === Number(b.total_paise);
  await db.query(`UPDATE bills SET paid_paise = $2, status = $3, updated_at = now() WHERE id = $1`, [billId, paid, full ? 'paid' : 'unpaid']);
  if (full) await db.query(`UPDATE orders SET status = 'closed', closed_at = $2, updated_at = now() WHERE id = $1`, [b.order_id, s.now]);
  return { bill: await readBill(db, s.outletId, billId), change, message: 'Payment recorded' };
}

export async function voidBill(db: Db, s: OrderScope, billId: string, body: Record<string, unknown>) {
  const b = await lockBill(db, s.outletId, billId);
  if (b.status === 'void') throw conflict('This bill is already void. Bill the table again if the guests still need to pay.', 'bill_void');
  if (b.status !== 'unpaid') throw conflict('This bill is paid. Record a refund instead.', 'bill_paid');
  if (Number(b.paid_paise) > 0) throw conflict('This bill has payments recorded. Record the remaining payment, then record a refund.', 'bill_has_payments');
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) throw new AppError(422, 'reason_required', 'Enter a reason to void the bill.', { reason: 'Enter a reason to void the bill.' });
  if (reason.length > 200) throw invalid({ reason: 'Keep the reason under 200 characters.' });
  const approvedBy = await approval(db, s, body.approverPin, 'void');
  await lockTable(db, s.outletId, b.table_id);
  await db.query(`UPDATE bills SET status = 'void', void_reason = $2, updated_at = now() WHERE id = $1`, [billId, reason]);
  await db.query(`UPDATE orders SET status = 'open', updated_at = now() WHERE id = $1`, [b.order_id]);
  await logApproval(db, s, { action: 'void', refId: billId, amount: Number(b.total_paise), reason, approvedBy });
  return { bill: await readBill(db, s.outletId, billId), message: `Bill ${b.invoice_no} is void. The table is open for changes.` };
}

export async function refundBill(db: Db, s: OrderScope, billId: string, body: Record<string, unknown>) {
  const b = await lockBill(db, s.outletId, billId);
  if (b.status === 'void') throw conflict('This bill is void. There is nothing to refund; check the bill number.', 'bill_void');
  if (b.status === 'unpaid') {
    const due = Number(b.total_paise) - Number(b.paid_paise);
    throw conflict(`Refunds are only for fully paid bills. Record the remaining ${formatPaise(due)} first.`, 'bill_not_paid');
  }
  const amount = parsePositive(body.amount, 'amount', 'Enter a refund amount more than zero.');
  const method = parseMethod(body.method);
  const left = Number(b.paid_paise) - Number(b.refunded_paise);
  if (amount > left) throw conflict(`Refund cannot be more than ${formatPaise(left)} (the amount paid and not yet refunded).`, 'refund_too_much');
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) throw new AppError(422, 'reason_required', 'Enter a reason for the refund.', { reason: 'Enter a reason for the refund.' });
  if (reason.length > 200) throw invalid({ reason: 'Keep the reason under 200 characters.' });
  const approvedBy = await approval(db, s, body.approverPin, 'refund');
  const f = await db.query(
    `INSERT INTO refunds(restaurant_id, outlet_id, bill_id, method, amount_paise, reason, shift_id, business_date, staff_id, approved_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [s.restaurantId, s.outletId, billId, method, amount, reason, await openShiftId(db, s.outletId), businessDate(s.now), s.staffId, approvedBy, s.now],
  );
  const refunded = Number(b.refunded_paise) + amount;
  await db.query(`UPDATE bills SET refunded_paise = $2, status = $3, updated_at = now() WHERE id = $1`, [
    billId, refunded, refunded === Number(b.paid_paise) ? 'refunded' : 'paid',
  ]);
  await logApproval(db, s, { action: 'refund', refId: f.rows[0].id, amount, reason, approvedBy });
  return { bill: await readBill(db, s.outletId, billId), message: `Refund of ${formatPaise(amount)} recorded.` };
}

/** Bills of the outlet, newest first (for the bills list and reprints). */
export async function listBills(db: Db, outletId: string, opts: { date?: string; status?: string }) {
  const r = await db.query(
    `SELECT b.id, b.invoice_no, b.status, b.total_paise, b.paid_paise, b.business_date, b.created_at, ${PLACE_SQL()} AS label
       FROM bills b JOIN tables t ON t.id = b.table_id JOIN orders o ON o.id = b.order_id
      WHERE b.outlet_id = $1 AND ($2::text IS NULL OR b.business_date = $2) AND ($3::text IS NULL OR b.status = $3)
      ORDER BY b.created_at DESC LIMIT 200`,
    [outletId, opts.date ?? null, opts.status ?? null],
  );
  return r.rows.map((x) => ({
    id: x.id as string, invoice: x.invoice_no as string, status: x.status as string, total: Number(x.total_paise),
    paid: Number(x.paid_paise), businessDate: x.business_date as string, table: x.label as string, issuedAt: new Date(x.created_at).toISOString(),
  }));
}
