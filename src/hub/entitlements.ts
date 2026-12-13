import { verifyText } from '../core/feature-signing.ts';
import type { SqliteDb } from '../db/sqlite.ts';
import { evaluateEntitlements, parsePayload, type HubEntitlements, type SignedEntitlements } from '../shared/entitlements.ts';
import { getMeta, setMeta } from './store.ts';

/**
 * The Windows app's side of the entitlement snapshot (spec section 5): keep the latest one the cloud signed for this
 * PC, and work out the features from it at every check, offline included. Stored in hub_meta, so backups carry it.
 */

/** Signature checks are cached (a few per PC), so a request costs a map lookup; the key covers the exact text. */
const verified = new Map<string, boolean>();
function verify(text: string, signature: string, publicKey: string) {
  const k = `${publicKey}\n${signature}\n${text}`;
  let ok = verified.get(k);
  if (ok === undefined) {
    ok = verifyText(text, signature, publicKey);
    if (verified.size > 100) verified.clear();
    verified.set(k, ok);
  }
  return ok;
}

export function storedEntitlements(db: SqliteDb): SignedEntitlements | null {
  const raw = getMeta(db, 'entitlements');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SignedEntitlements;
  } catch {
    return null;
  }
}

/**
 * Keep a snapshot from the cloud when it is signed and for this outlet. The same snapshot sent again keeps the time it
 * first arrived (its days run from then). Returns false when it was refused; the one already stored stays.
 * Call inside the hub's write queue.
 */
export function storeEntitlements(db: SqliteDb, signed: SignedEntitlements | undefined | null, receivedAt: Date): boolean {
  if (!signed || typeof signed.payload !== 'string' || typeof signed.signature !== 'string' || typeof signed.publicKey !== 'string') return false;
  const p = parsePayload(signed);
  const outletId = getMeta(db, 'outlet_id');
  if (!p || (outletId && p.outletId !== outletId) || !verify(signed.payload, signed.signature, signed.publicKey)) return false;
  const was = storedEntitlements(db);
  if (was?.signature === signed.signature) return true;
  // Never step back to an older snapshot (a slow response that overtook a newer one).
  const old = was ? parsePayload(was) : null;
  if (old && Date.parse(old.issuedAt) > Date.parse(p.issuedAt)) return true;
  setMeta(db, 'entitlements', JSON.stringify(signed));
  setMeta(db, 'entitlements_received_at', receivedAt.toISOString());
  setMeta(db, 'entitlements_seen', '1');
  noteClock(db, receivedAt);
  return true;
}

/** The latest time seen since the app started, per database (written to hub_meta every minute and at shutdown). */
const seenHigh = new WeakMap<SqliteDb, number>();
const see = (db: SqliteDb, ms: number) => {
  const m = Math.max(seenHigh.get(db) ?? 0, ms);
  seenHigh.set(db, m);
  return m;
};

/**
 * Remember the latest time this PC's clock has shown; winding the clock back below it changes nothing.
 * Call inside the hub's write queue.
 */
export function noteClock(db: SqliteDb, now: Date) {
  const ms = see(db, now.getTime());
  const hw = getMeta(db, 'clock_high_water');
  if (!hw || ms > Date.parse(hw)) setMeta(db, 'clock_high_water', new Date(ms).toISOString());
}

const time = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null);

/** The features this PC may use now. */
export function hubEntitlements(db: SqliteDb, now: Date, online: boolean): HubEntitlements {
  const stored = time(getMeta(db, 'clock_high_water'))?.getTime() ?? 0;
  const high = Math.max(see(db, now.getTime()), stored);
  return evaluateEntitlements({
    signed: storedEntitlements(db),
    seen: Boolean(getMeta(db, 'entitlements_seen')),
    outletId: getMeta(db, 'outlet_id') ?? '',
    now,
    receivedAt: time(getMeta(db, 'entitlements_received_at')),
    highWater: new Date(high),
    online,
    verify,
  });
}
