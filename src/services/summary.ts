import { effectiveItemsSql } from './menu.ts';
import type pg from 'pg';
import { formatPaise } from '../core/money.ts';
import { stockMarks } from './audit.ts';
import { dailyReport } from './reports.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** Start of an Asia/Kolkata calendar date, as an instant. */
export const istStart = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 330 * 60_000);
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface OutOfStockItem {
  id: string;
  name: string;
  category: string;
  since: string | null;
  markedBy: string | null;
}

/** Items that cannot be ordered right now, oldest mark first, with who marked them when the log knows. */
export async function outOfStock(db: Db, outletId: string): Promise<OutOfStockItem[]> {
  const r = await db.query(
    `SELECT e.id, e.name, c.name AS category FROM (${effectiveItemsSql()}) e JOIN menu_categories c ON c.id = e.category_id
      WHERE e.out_of_stock AND c.deleted_at IS NULL ORDER BY c.position, lower(e.name)`,
    [outletId],
  );
  const marks = await stockMarks(db, outletId, r.rows.map((x) => x.id));
  return r.rows
    .map((x) => ({ id: x.id as string, name: x.name as string, category: x.category as string, since: marks.get(x.id)?.at ?? null, markedBy: marks.get(x.id)?.by ?? null }))
    .sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''));
}

/** One business day at a glance for the owner: sales against the same weekday last week, leaks and loose ends. */
export async function daySummary(db: Db, outletId: string, date: string) {
  const day = await dailyReport(db, outletId, date, date);
  const lastWeekDate = addDays(date, -7);
  const lastWeek = await dailyReport(db, outletId, lastWeekDate, lastWeekDate);
  const from = istStart(date).toISOString();
  const to = istStart(addDays(date, 1)).toISOString();

  const voids = (await db.query(
    `SELECT count(*) AS n, coalesce(sum(total_paise), 0) AS amount FROM bills WHERE outlet_id = $1 AND business_date = $2 AND status = 'void' AND NOT is_test`,
    [outletId, date],
  )).rows[0];
  const unpaid = (await db.query(
    `SELECT count(*) AS n, coalesce(sum(total_paise - paid_paise), 0) AS amount FROM bills WHERE outlet_id = $1 AND business_date = $2 AND status = 'unpaid'`,
    [outletId, date],
  )).rows[0];
  const cancelled = (await db.query(
    `SELECT coalesce(sum(oi.qty), 0) AS n FROM order_items oi JOIN kitchen_tickets k ON k.id = oi.cancel_ticket_id
      WHERE oi.outlet_id = $1 AND k.business_date = $2`,
    [outletId, date],
  )).rows[0];
  const shifts = (await db.query(
    `SELECT s.difference_paise, s.counted_paise, s.expected_paise, o.name AS opened_by, c.name AS closed_by, s.closed_at
       FROM shifts s JOIN staff o ON o.id = s.opened_by LEFT JOIN staff c ON c.id = s.closed_by
      WHERE s.outlet_id = $1 AND s.business_date = $2 ORDER BY s.opened_at`,
    [outletId, date],
  )).rows;
  const qr = (await db.query(
    `SELECT status, count(*) AS n FROM qr_orders WHERE outlet_id = $1 AND created_at >= $2 AND created_at < $3 GROUP BY status`,
    [outletId, from, to],
  )).rows;
  const refused = (await db.query(
    `SELECT count(*) AS n FROM audit_log WHERE outlet_id = $1 AND action IN ('access.refused', 'pin.locked') AND created_at >= $2 AND created_at < $3`,
    [outletId, from, to],
  )).rows[0];
  const stock = await outOfStock(db, outletId);

  const net = day.totals.net;
  const before = lastWeek.totals.net;
  const bills = day.totals.bills;
  const qrBy = (s: string) => Number(qr.find((x) => x.status === s)?.n ?? 0);
  const shiftRows = shifts.map((s) => ({
    openedBy: s.opened_by as string,
    closedBy: (s.closed_by as string | null) ?? null,
    open: !s.closed_at,
    counted: s.counted_paise === null ? null : Number(s.counted_paise),
    expected: s.expected_paise === null ? null : Number(s.expected_paise),
    difference: s.difference_paise === null ? null : Number(s.difference_paise),
  }));

  const summary = {
    date,
    weekday: WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()],
    sales: {
      bills,
      gross: day.totals.total,
      net,
      discounts: day.totals.discount,
      refunds: day.totals.refunds,
      tax: day.totals.cgst + day.totals.sgst + day.totals.vat,
      averageBill: bills ? Math.round(day.totals.total / bills) : 0,
    },
    lastWeek: { date: lastWeekDate, net: before, changePercent: before > 0 ? Math.round(((net - before) / before) * 1000) / 10 : null },
    paymentMix: day.paymentMix,
    topItems: day.topItems.slice(0, 3),
    voids: { count: Number(voids.n), amount: Number(voids.amount) },
    unpaid: { count: Number(unpaid.n), amount: Number(unpaid.amount) },
    cancelledItems: Number(cancelled.n),
    shifts: shiftRows,
    cashDifference: shiftRows.reduce((a, s) => a + (s.difference ?? 0), 0),
    qrOrders: { accepted: qrBy('accepted'), rejected: qrBy('rejected'), pending: qrBy('pending') },
    refusedActions: Number(refused.n),
    outOfStock: stock,
    highlights: [] as string[],
  };
  summary.highlights = highlights(summary);
  return summary;
}
export type DaySummary = Awaited<ReturnType<typeof daySummary>>;

/** Plain sentences an owner can read in ten seconds; also the body of the summary email. */
export function highlights(s: Omit<DaySummary, 'highlights'>): string[] {
  const out: string[] = [];
  if (!s.sales.bills) out.push('No bills were issued.');
  else {
    const vs = s.lastWeek.changePercent === null
      ? ''
      : s.lastWeek.changePercent === 0
        ? `, the same as last ${s.weekday}`
        : `, ${s.lastWeek.changePercent > 0 ? 'up' : 'down'} ${Math.abs(s.lastWeek.changePercent)}% on last ${s.weekday}`;
    out.push(`Net sales ${formatPaise(s.sales.net)} from ${s.sales.bills} bill${s.sales.bills === 1 ? '' : 's'}${vs}. Average bill ${formatPaise(s.sales.averageBill)}.`);
  }
  if (s.topItems.length) out.push(`Top seller: ${s.topItems[0].name} (${s.topItems[0].quantity} sold).`);
  if (s.sales.discounts) out.push(`Discounts given: ${formatPaise(s.sales.discounts)}.`);
  if (s.voids.count) out.push(`${s.voids.count} bill${s.voids.count === 1 ? '' : 's'} voided (${formatPaise(s.voids.amount)}).`);
  if (s.sales.refunds) out.push(`Refunds: ${formatPaise(s.sales.refunds)}.`);
  if (s.cancelledItems) out.push(`${s.cancelledItems} item${s.cancelledItems === 1 ? '' : 's'} cancelled after being sent to the kitchen.`);
  if (s.unpaid.count) out.push(`${s.unpaid.count} bill${s.unpaid.count === 1 ? ' is' : 's are'} still unpaid (${formatPaise(s.unpaid.amount)} due).`);
  for (const sh of s.shifts) {
    if (sh.open) out.push(`A shift opened by ${sh.openedBy} is still open.`);
    else if (sh.difference) out.push(`Cash ${sh.difference < 0 ? 'short' : 'over'} by ${formatPaise(Math.abs(sh.difference))} at the shift closed by ${sh.closedBy}.`);
  }
  if (s.qrOrders.rejected) out.push(`${s.qrOrders.rejected} QR order${s.qrOrders.rejected === 1 ? ' was' : 's were'} rejected.`);
  if (s.refusedActions) out.push(`${s.refusedActions} refused action${s.refusedActions === 1 ? '' : 's'} or PIN lockout${s.refusedActions === 1 ? '' : 's'}. See Activity.`);
  if (s.outOfStock.length) out.push(`Out of stock now: ${s.outOfStock.map((i) => i.name).join(', ')}.`);
  return out;
}

export function summaryEmail(restaurant: string, s: DaySummary) {
  const subject = `${restaurant}: day summary for ${s.date}`;
  const body = [
    `${restaurant}, ${s.weekday} ${s.date}`,
    '',
    ...s.highlights.map((h) => `- ${h}`),
    '',
    `Payments: cash ${formatPaise(s.paymentMix.cash)}, card ${formatPaise(s.paymentMix.card)}, UPI ${formatPaise(s.paymentMix.upi)}.`,
    `GST collected: ${formatPaise(s.sales.tax)}.`,
    '',
    'Open Reports in the TableOS browser POS for the full figures.',
    '',
  ].join('\n');
  return { subject, body };
}
