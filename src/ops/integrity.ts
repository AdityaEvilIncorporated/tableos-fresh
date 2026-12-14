import type pg from 'pg';

type Db = Pick<pg.PoolClient, 'query'>;
import type { Check } from './backups.ts';

/**
 * Data integrity checks for one restaurant (docs/database-plan.md, C5). Read-only: they report, never repair.
 * Run as the owner or admin role (they read across tables of the restaurant without a tenant setting).
 */

export interface IntegrityCheck extends Check {
  /** A few example rows for support (ids and numbers only, no customer data). */
  samples?: unknown[];
}

const SAMPLE = 10;

/** Foreign keys between two tenant tables (both have restaurant_id), single column. */
async function tenantLinks(db: Db) {
  const r = await db.query<{ child: string; col: string; parent: string; pcol: string }>(
    `SELECT c.relname AS child, a.attname::text AS col, p.relname AS parent, pa.attname::text AS pcol
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class p ON p.oid = k.confrelid
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.conkey[1]
       JOIN pg_attribute pa ON pa.attrelid = p.oid AND pa.attnum = k.confkey[1]
      WHERE k.contype = 'f' AND n.nspname = 'public' AND array_length(k.conkey, 1) = 1
        AND a.attname <> 'restaurant_id'
        AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.oid AND x.attname = 'restaurant_id' AND NOT x.attisdropped)
        AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = p.oid AND x.attname = 'restaurant_id' AND NOT x.attisdropped)
      ORDER BY 1, 2`,
  );
  return r.rows;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

export async function checkRestaurant(db: Db, restaurantId: string): Promise<IntegrityCheck[]> {
  const checks: IntegrityCheck[] = [];

  // 1. Rows that point at another restaurant's rows (a tenant leak).
  const leaks: unknown[] = [];
  for (const l of await tenantLinks(db)) {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM ${q(l.child)} c JOIN ${q(l.parent)} p ON p.${q(l.pcol)} = c.${q(l.col)}
        WHERE c.restaurant_id = $1 AND p.restaurant_id <> c.restaurant_id`,
      [restaurantId],
    );
    if (r.rows[0].n) leaks.push({ table: l.child, column: l.col, rows: r.rows[0].n });
  }
  checks.push({
    name: 'Rows belong to this restaurant',
    ok: !leaks.length,
    detail: leaks.length ? `${leaks.length} links point at another restaurant's rows.` : 'Every link stays inside the restaurant.',
    samples: leaks.slice(0, SAMPLE),
  });

  // 2. Orphans: billed orders without a bill, and bills without lines.
  const billedNoBill = await db.query(
    `SELECT o.id FROM orders o WHERE o.restaurant_id = $1 AND o.status = 'billed'
        AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.order_id = o.id AND b.status <> 'void') LIMIT ${SAMPLE}`,
    [restaurantId],
  );
  const billNoLines = await db.query(
    `SELECT b.invoice_no FROM bills b WHERE b.restaurant_id = $1
        AND NOT EXISTS (SELECT 1 FROM bill_lines l WHERE l.bill_id = b.id) LIMIT ${SAMPLE}`,
    [restaurantId],
  );
  const orphans = billedNoBill.rowCount! + billNoLines.rowCount!;
  checks.push({
    name: 'No orphan orders or bills',
    ok: orphans === 0,
    detail: orphans
      ? `${billedNoBill.rowCount} billed orders have no bill; ${billNoLines.rowCount} bills have no lines.`
      : 'Every billed order has a bill and every bill has lines.',
    samples: [...billedNoBill.rows.map((r) => ({ order: r.id })), ...billNoLines.rows.map((r) => ({ invoice: r.invoice_no }))],
  });

  // 3. Invoice numbers: no gaps per outlet and financial year, and the counter is at or past the last number.
  const series = await db.query<{ outlet_id: string; code: string; fy: string; n: number; max: number; last_seq: number | null }>(
    `SELECT b.outlet_id, o.code, b.fy, count(*)::int AS n, max(b.seq)::int AS max, c.last_seq
       FROM bills b JOIN outlets o ON o.id = b.outlet_id
       LEFT JOIN invoice_counters c ON c.outlet_id = b.outlet_id AND c.fy = b.fy
      WHERE b.restaurant_id = $1 AND b.fy <> '0000' -- setup-wizard training bills (TEST-) have no counter
      GROUP BY b.outlet_id, o.code, b.fy, c.last_seq ORDER BY o.code, b.fy`,
    [restaurantId],
  );
  const gaps: unknown[] = [];
  const behind: unknown[] = [];
  for (const s of series.rows) {
    if (s.n !== s.max) {
      const missing = await db.query<{ seq: number }>(
        `SELECT g AS seq FROM generate_series(1, $3::int) g
          WHERE NOT EXISTS (SELECT 1 FROM bills b WHERE b.outlet_id = $1 AND b.fy = $2 AND b.seq = g) ORDER BY g LIMIT ${SAMPLE}`,
        [s.outlet_id, s.fy, s.max],
      );
      gaps.push({ outlet: s.code, fy: s.fy, missing: s.max - s.n, first: missing.rows.map((m) => m.seq) });
    }
    if (s.last_seq === null || s.last_seq < s.max) behind.push({ outlet: s.code, fy: s.fy, counter: s.last_seq, lastBill: s.max });
  }
  checks.push({
    name: 'Invoice numbers have no gaps',
    ok: !gaps.length,
    detail: gaps.length ? `${gaps.length} outlet years have missing invoice numbers.` : `${series.rowCount} outlet years checked.`,
    samples: gaps.slice(0, SAMPLE),
  });
  checks.push({
    name: 'Invoice counters are ahead of the last bill',
    ok: !behind.length,
    detail: behind.length ? `${behind.length} counters are behind their last bill; the next bill would clash.` : 'Every counter is at or past its last bill.',
    samples: behind.slice(0, SAMPLE),
  });

  // 4. Bill arithmetic: totals add up and lines add up to the bill.
  const sums = await db.query(
    `SELECT b.invoice_no FROM bills b
       LEFT JOIN LATERAL (SELECT coalesce(sum(taxable_paise), 0) AS t, coalesce(sum(cgst_paise), 0) AS c, coalesce(sum(sgst_paise), 0) AS s,
                                 coalesce(sum(vat_paise), 0) AS v,
                                 -- tax-inclusive classes (src/core/tax.ts) keep their tax inside the price
                                 coalesce(sum(CASE WHEN right(tax_class, 5) = '_incl' THEN cgst_paise + sgst_paise + vat_paise ELSE 0 END), 0) AS inside
                            FROM bill_lines WHERE bill_id = b.id) l ON true
      WHERE b.restaurant_id = $1
        AND (b.total_paise <> b.taxable_paise + b.cgst_paise + b.sgst_paise + b.vat_paise + b.round_off_paise
          OR b.taxable_paise + l.inside <> b.subtotal_paise - b.discount_paise
          OR (EXISTS (SELECT 1 FROM bill_lines WHERE bill_id = b.id) AND (l.t <> b.taxable_paise OR l.c <> b.cgst_paise OR l.s <> b.sgst_paise OR l.v <> b.vat_paise)))
      LIMIT ${SAMPLE}`,
    [restaurantId],
  );
  checks.push({
    name: 'Bill totals add up',
    ok: !sums.rowCount,
    detail: sums.rowCount ? `${sums.rowCount}${sums.rowCount === SAMPLE ? '+' : ''} bills do not add up.` : 'Every bill total equals its lines, tax and round-off.',
    samples: sums.rows.map((r) => ({ invoice: r.invoice_no })),
  });

  // 5. Payments: what was paid and refunded matches the payment rows and the bill status.
  const pays = await db.query(
    `SELECT b.invoice_no, b.status, b.total_paise::bigint AS total, b.paid_paise::bigint AS paid, p.sum::bigint AS payments,
            b.refunded_paise::bigint AS refunded, r.sum::bigint AS refunds
       FROM bills b
       LEFT JOIN LATERAL (SELECT coalesce(sum(amount_paise), 0) AS sum FROM payments WHERE bill_id = b.id) p ON true
       LEFT JOIN LATERAL (SELECT coalesce(sum(amount_paise), 0) AS sum FROM refunds WHERE bill_id = b.id) r ON true
      WHERE b.restaurant_id = $1
        AND (b.paid_paise <> p.sum OR b.refunded_paise <> r.sum
          OR (b.status = 'paid' AND b.paid_paise <> b.total_paise)
          OR (b.status = 'void' AND p.sum > 0)
          OR b.refunded_paise > b.paid_paise)
      LIMIT ${SAMPLE}`,
    [restaurantId],
  );
  checks.push({
    name: 'Payments match bills',
    ok: !pays.rowCount,
    detail: pays.rowCount ? `${pays.rowCount}${pays.rowCount === SAMPLE ? '+' : ''} bills disagree with their payments or refunds.` : 'Paid and refunded amounts match the payment rows.',
    samples: pays.rows.map((r) => ({ invoice: r.invoice_no, status: r.status, total: Number(r.total), paid: Number(r.paid), payments: Number(r.payments), refunded: Number(r.refunded), refunds: Number(r.refunds) })),
  });
  return checks;
}

/** Every restaurant that holds data (archived ones too; deleted ones are waiting to be removed). */
export async function checkAll(db: Db) {
  const ids = (await db.query<{ id: string; name: string }>(`SELECT id, name FROM restaurants WHERE status <> 'deleted' ORDER BY name`)).rows;
  const failed: { restaurantId: string; name: string; checks: string[] }[] = [];
  for (const r of ids) {
    const bad = (await checkRestaurant(db, r.id)).filter((c) => !c.ok);
    if (bad.length) failed.push({ restaurantId: r.id, name: r.name, checks: bad.map((c) => c.name) });
  }
  return { restaurants: ids.length, failed };
}
