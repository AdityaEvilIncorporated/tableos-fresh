import type pg from 'pg';

type Db = Pick<pg.PoolClient, 'query'>;

/**
 * Retention rules (docs/database-plan.md section 12). Each rule deletes rows older than its age in batches,
 * so no lock is held for long. Bills, payments, refunds, shifts and invoice counters are kept (8 years, GST law);
 * orders stay too because bills point at them.
 */
export interface Rule {
  table: string;
  /** SQL condition for a row past its age; $1 is now. */
  where: string;
  /** Plain words for the runbook and the Backups screen. */
  keep: string;
}

const Y8 = `interval '8 years'`;
export const RULES: Rule[] = [
  { table: 'idempotency_keys', where: `created_at < $1::timestamptz - interval '24 hours'`, keep: '24 hours' },
  { table: 'print_jobs', where: `created_at < $1::timestamptz - interval '90 days'`, keep: '90 days' },
  { table: 'staff_sessions', where: `expires_at < $1::timestamptz - interval '30 days'`, keep: '30 days after expiry' },
  { table: '"session"', where: `"expiresAt" < $1::timestamptz - interval '30 days'`, keep: '30 days after expiry' },
  { table: 'email_outbox', where: `sent_at IS NOT NULL AND sent_at < $1::timestamptz - interval '90 days'`, keep: '90 days after sending' },
  { table: 'sync_receipts', where: `applied_at < $1::timestamptz - interval '90 days'`, keep: '90 days' },
  { table: 'tenant_exports', where: `expires_at < $1::timestamptz`, keep: 'until the export expires (7 days)' },
  { table: 'sync_conflicts', where: `resolved_at IS NOT NULL AND resolved_at < $1::timestamptz - interval '1 year'`, keep: '1 year after it is resolved' },
  { table: 'audit_log', where: `created_at < $1::timestamptz - ${Y8}`, keep: '8 years' },
  { table: 'admin_audit_log', where: `created_at < $1::timestamptz - ${Y8}`, keep: '8 years' },
  { table: 'backup_runs', where: `started_at < $1::timestamptz - ${Y8}`, keep: '8 years' },
];

export const BATCH = 5000;

/**
 * Apply every rule. With dryRun the rows are only counted. Returns rows removed (or due) per table.
 * Each batch is its own short statement with a lock timeout; a table that is busy is skipped and reported.
 */
export async function applyRetention(db: Db, now: Date, opts: { dryRun?: boolean; batch?: number; maxBatches?: number } = {}) {
  const batch = opts.batch ?? BATCH;
  const maxBatches = opts.maxBatches ?? 200;
  const counts: Record<string, number> = {};
  const skipped: Record<string, string> = {};
  await db.query(`SET lock_timeout = '2s'`);
  try {
    for (const r of RULES) {
      const name = r.table.replace(/"/g, '');
      try {
        if (opts.dryRun) {
          counts[name] = (await db.query(`SELECT count(*)::int AS n FROM ${r.table} WHERE ${r.where}`, [now.toISOString()])).rows[0].n;
          continue;
        }
        let total = 0;
        for (let i = 0; i < maxBatches; i++) {
          const d = await db.query(
            `DELETE FROM ${r.table} WHERE ctid IN (SELECT ctid FROM ${r.table} WHERE ${r.where} LIMIT ${batch})`,
            [now.toISOString()],
          );
          total += d.rowCount ?? 0;
          if ((d.rowCount ?? 0) < batch) break;
        }
        counts[name] = total;
      } catch (e) {
        skipped[name] = (e as Error).message;
      }
    }
  } finally {
    await db.query(`RESET lock_timeout`);
  }
  return { counts, skipped, dryRun: Boolean(opts.dryRun) };
}
