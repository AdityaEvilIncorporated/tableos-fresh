import type { SqliteDb } from '../db/sqlite.ts';
import { compareVersions, isVersion } from '../shared/versions.ts';
import { parsePayload } from '../shared/entitlements.ts';
import { storedEntitlements } from './entitlements.ts';
import { getMeta } from './store.ts';

/**
 * The hub's side of Windows app updates (Wave 0 task 0.6): when it is safe to install, and whether the staged rollout
 * has reached this outlet. The Electron part (src/desktop/updater.ts) asks these before it installs anything.
 */

/** A failed print job this recent still counts as unsent (older ones were given up on). */
export const FAILED_PRINT_WINDOW_MS = 12 * 3600_000;
/** No billing for this long before an update installs by itself. */
export const QUIET_MS = 15 * 60_000;

export const BLOCK_SHIFT = 'A shift is open. The update installs after the shift is closed.';
export const BLOCK_PRINTS = 'Some print jobs have not printed yet. Print or clear them in Prints, then the update installs.';
export const BLOCK_ORDERS = 'Some tables still have open orders. The update installs once they are closed.';
export const BLOCK_BUSY = 'Billing happened in the last 15 minutes. The update waits for a quiet moment.';

/** Why an update cannot install right now; empty when it can. */
export function updateBlockers(db: SqliteDb, now: Date, lastWriteAt: number | null, quietMs = QUIET_MS): string[] {
  const out: string[] = [];
  const n = (sql: string, ...p: unknown[]) => Number((db.prepare(sql).get(...p) as { n: number }).n);
  if (n(`SELECT count(*) AS n FROM shifts WHERE closed_at IS NULL`)) out.push(BLOCK_SHIFT);
  const since = new Date(now.getTime() - FAILED_PRINT_WINDOW_MS).toISOString();
  if (n(`SELECT count(*) AS n FROM print_jobs WHERE status = 'queued' OR (status = 'failed' AND created_at >= ?)`, since)) out.push(BLOCK_PRINTS);
  if (n(`SELECT count(*) AS n FROM orders WHERE status IN ('open', 'billed')`)) out.push(BLOCK_ORDERS);
  if (lastWriteAt !== null && now.getTime() - lastWriteAt < quietMs) out.push(BLOCK_BUSY);
  return out;
}

/** The newest version the staged rollout lets this outlet install (from the signed snapshot), or null. */
export function rolloutUpTo(db: SqliteDb): string | null {
  const signed = storedEntitlements(db);
  const p = signed ? parsePayload(signed) : null;
  if (!p || p.outletId !== getMeta(db, 'outlet_id')) return null;
  const v = p.updates?.upTo;
  return isVersion(v) ? v : null;
}

/** True when the rollout covers `version`: it is at or below the newest version allowed. */
export const rolloutAllows = (upTo: string | null, version: string) => upTo !== null && compareVersions(version, upTo) <= 0;
