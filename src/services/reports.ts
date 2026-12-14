import type pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { invalid } from '../core/errors.ts';
import { lineTaxClass } from '../core/tax.ts';

type Db = Pick<pg.PoolClient, 'query'>;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_DAYS = 366;

function days(from: string, to: string) {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export function parseRange(q: { from?: string; to?: string }, now: Date) {
  const today = businessDate(now);
  const from = q.from || today;
  const to = q.to || q.from || today;
  const valid = (d: string) => DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
  if (!valid(from)) throw invalid({ from: 'Enter the start date as YYYY-MM-DD.' });
  if (!valid(to)) throw invalid({ to: 'Enter the end date as YYYY-MM-DD.' });
  if (from > to) throw invalid({ to: 'The end date must be on or after the start date.' }, 'The end date must be on or after the start date.');
  if (days(from, to).length > MAX_DAYS) throw invalid({ to: 'Choose a range of at most 366 days.' }, 'Choose a range of at most 366 days.');
  return { from, to };
}

const n = (v: unknown) => Number(v ?? 0);

/** VAT rows by rate (percent) from lines grouped by tax class (inclusive and exclusive classes of a rate add up). */
function vatTotals(rows: { tax_class: string; taxable: unknown; vat: unknown }[]) {
  const by = new Map<number, { rate: number; taxable: number; vat: number }>();
  for (const r of rows) {
    const rate = lineTaxClass(r.tax_class, 0).rateBp / 100;
    const t = by.get(rate) ?? { rate, taxable: 0, vat: 0 };
    t.taxable += n(r.taxable);
    t.vat += n(r.vat);
    by.set(rate, t);
  }
  return [...by.values()].sort((a, b) => a.rate - b.rate);
}

/**
 * Daily sales, top items, payment mix and tax totals for business dates from..to (inclusive),
 * for one outlet or several outlets added together.
 */
export async function dailyReport(db: Db, outlets: string | string[], from: string, to: string) {
  const outletId = Array.isArray(outlets) ? outlets : [outlets];
  const sales = await db.query(
    `SELECT business_date AS date, count(*)::int AS bills, sum(subtotal_paise) AS subtotal, sum(discount_paise) AS discount,
            sum(taxable_paise) AS taxable, sum(cgst_paise) AS cgst, sum(sgst_paise) AS sgst, sum(round_off_paise) AS round_off, sum(total_paise) AS total,
            sum(vat_paise) AS vat
       FROM bills WHERE outlet_id = ANY($1::uuid[]) AND status <> 'void' AND business_date BETWEEN $2 AND $3 GROUP BY business_date`,
    [outletId, from, to],
  );
  const refunds = await db.query(
    `SELECT business_date AS date, method, sum(amount_paise) AS amount FROM refunds
      WHERE outlet_id = ANY($1::uuid[]) AND business_date BETWEEN $2 AND $3 GROUP BY business_date, method`,
    [outletId, from, to],
  );
  const payments = await db.query(
    `SELECT method, sum(amount_paise) AS amount FROM payments WHERE outlet_id = ANY($1::uuid[]) AND business_date BETWEEN $2 AND $3 GROUP BY method`,
    [outletId, from, to],
  );
  const top = await db.query(
    `SELECT CASE WHEN l.variant_name IS NULL OR l.variant_name = '' THEN l.name ELSE l.name || ' (' || l.variant_name || ')' END AS name,
            sum(l.qty)::int AS quantity, sum(l.taxable_paise) AS amount
       FROM bill_lines l JOIN bills b ON b.id = l.bill_id
      WHERE b.outlet_id = ANY($1::uuid[]) AND b.status <> 'void' AND b.business_date BETWEEN $2 AND $3
      GROUP BY 1 ORDER BY quantity DESC, amount DESC, name ASC LIMIT 10`,
    [outletId, from, to],
  );
  const taxes = await db.query(
    `SELECT l.gst_rate AS rate, sum(l.taxable_paise) AS taxable, sum(l.cgst_paise) AS cgst, sum(l.sgst_paise) AS sgst
       FROM bill_lines l JOIN bills b ON b.id = l.bill_id
      WHERE b.outlet_id = ANY($1::uuid[]) AND b.status <> 'void' AND b.business_date BETWEEN $2 AND $3
        AND (l.tax_class IS NULL OR substr(l.tax_class, 1, 4) = 'gst_') AND b.tax_regime = 'regular'
      GROUP BY l.gst_rate ORDER BY l.gst_rate`,
    [outletId, from, to],
  );
  // State VAT (tax classes vat_<bp>), by rate.
  const vatLines = await db.query(
    `SELECT l.tax_class, sum(l.taxable_paise) AS taxable, sum(l.vat_paise) AS vat
       FROM bill_lines l JOIN bills b ON b.id = l.bill_id
      WHERE b.outlet_id = ANY($1::uuid[]) AND b.status <> 'void' AND b.business_date BETWEEN $2 AND $3
        AND substr(l.tax_class, 1, 4) = 'vat_'
      GROUP BY l.tax_class`,
    [outletId, from, to],
  );

  const byDate = new Map(sales.rows.map((r) => [r.date as string, r]));
  const refundsByDate = new Map<string, number>();
  for (const r of refunds.rows) refundsByDate.set(r.date, (refundsByDate.get(r.date) ?? 0) + n(r.amount));
  const rows = days(from, to).map((date) => {
    const s = byDate.get(date);
    const total = n(s?.total);
    const refunded = refundsByDate.get(date) ?? 0;
    return {
      date,
      bills: s ? Number(s.bills) : 0,
      subtotal: n(s?.subtotal),
      discount: n(s?.discount),
      taxable: n(s?.taxable),
      cgst: n(s?.cgst),
      sgst: n(s?.sgst),
      roundOff: n(s?.round_off),
      vat: n(s?.vat),
      total,
      refunds: refunded,
      net: total - refunded,
    };
  });
  const sum = (k: keyof (typeof rows)[number]) => rows.reduce((a, r) => a + (r[k] as number), 0);
  const totals = {
    bills: sum('bills'), subtotal: sum('subtotal'), discount: sum('discount'), taxable: sum('taxable'), cgst: sum('cgst'),
    sgst: sum('sgst'), vat: sum('vat'), roundOff: sum('roundOff'), total: sum('total'), refunds: sum('refunds'), net: sum('net'),
  };
  const mix = { cash: 0, card: 0, upi: 0 } as Record<'cash' | 'card' | 'upi', number>;
  for (const p of payments.rows) mix[p.method as 'cash'] += n(p.amount);
  for (const r of refunds.rows) mix[r.method as 'cash'] -= n(r.amount);
  return {
    from,
    to,
    days: rows,
    totals,
    topItems: top.rows.map((r) => ({ name: r.name as string, quantity: r.quantity as number, amount: n(r.amount) })),
    paymentMix: mix,
    taxTotals: taxes.rows.map((r) => ({ rate: Number(r.rate), taxable: n(r.taxable), cgst: n(r.cgst), sgst: n(r.sgst) })),
    vatTotals: vatTotals(vatLines.rows),
  };
}
