import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import { PIN_PATTERN, hashPin, pinLookup, verifyPin } from '../core/pin.ts';
import type { StaffRole } from '../core/permissions.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const PIN_TAKEN = 'This PIN is already used by another staff member. Choose a different PIN.';
export const PIN_FORMAT = 'PIN must be 4 digits.';
export const MAX_PIN_TRIES = 5;
export const LOCK_MINUTES = 5;

export interface StaffView {
  id: string;
  name: string;
  role: StaffRole;
  active: boolean;
  isOwner: boolean;
}

const view = (r: { id: string; name: string; role: StaffRole; active: boolean }): StaffView => ({
  id: r.id, name: r.name, role: r.role, active: r.active, isOwner: r.role === 'owner',
});

async function pinKey(db: Db, outletId: string): Promise<string> {
  return (await db.query<{ pin_key: string }>('SELECT pin_key FROM outlets WHERE id = $1', [outletId])).rows[0].pin_key;
}

function isUniqueViolation(e: unknown) {
  return (e as { code?: string }).code === '23505';
}

export async function listStaff(db: Db, outletId: string): Promise<StaffView[]> {
  const r = await db.query(
    `SELECT id, name, role, active FROM staff WHERE outlet_id = $1 AND deleted_at IS NULL
      ORDER BY (role = 'owner') DESC, active DESC, name`,
    [outletId],
  );
  return r.rows.map(view);
}

function checkName(name: unknown): string {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n || n.length > 40) throw invalid({ name: 'Enter a name of up to 40 characters.' });
  return n;
}

const STAFF_ROLES = ['manager', 'cashier', 'waiter', 'kitchen'];

export async function createStaff(db: Db, t: { restaurantId: string; outletId: string }, input: { name?: unknown; role?: unknown; pin?: unknown }) {
  const fields: Record<string, string> = {};
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 40) fields.name = 'Enter a name of up to 40 characters.';
  if (typeof input.role !== 'string' || !STAFF_ROLES.includes(input.role)) fields.role = 'Choose manager, cashier, waiter or kitchen.';
  if (typeof input.pin !== 'string' || !PIN_PATTERN.test(input.pin)) fields.pin = PIN_FORMAT;
  if (Object.keys(fields).length) throw invalid(fields);
  const pin = input.pin as string;
  try {
    const r = await db.query(
      `INSERT INTO staff(restaurant_id, outlet_id, name, role, pin_hash, pin_lookup) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, role, active`,
      [t.restaurantId, t.outletId, name, input.role, await hashPin(pin), pinLookup(pin, await pinKey(db, t.outletId))],
    );
    return view(r.rows[0]);
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict(PIN_TAKEN, 'pin_taken');
    throw e;
  }
}

export async function updateStaff(db: Db, outletId: string, id: string, input: { name?: unknown; role?: unknown; pin?: unknown; active?: unknown }) {
  const cur = await db.query(`SELECT id, role, active FROM staff WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, outletId]);
  const s = cur.rows[0];
  if (!s) throw notFound('That staff member was not found. Refresh the list and try again.', 'staff_not_found');
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length + 2}`);
  };
  if (input.name !== undefined) set('name', checkName(input.name));
  if (input.role !== undefined) {
    if (s.role === 'owner') throw conflict("The owner's role cannot be changed.", 'owner_role');
    if (typeof input.role !== 'string' || !STAFF_ROLES.includes(input.role)) throw invalid({ role: 'Choose manager, cashier, waiter or kitchen.' });
    set('role', input.role);
  }
  if (input.active !== undefined) {
    if (typeof input.active !== 'boolean') throw invalid({ active: 'Use true or false.' });
    if (s.role === 'owner' && input.active === false) throw conflict('The owner cannot be deactivated.', 'owner_active');
    set('active', input.active);
  }
  if (input.pin !== undefined) {
    if (typeof input.pin !== 'string' || !PIN_PATTERN.test(input.pin)) throw invalid({ pin: PIN_FORMAT });
    set('pin_hash', await hashPin(input.pin));
    set('pin_lookup', pinLookup(input.pin, await pinKey(db, outletId)));
  }
  if (!sets.length) throw invalid({ name: 'Nothing to change. Send a name, role, PIN or active.' });
  try {
    const r = await db.query(`UPDATE staff SET ${sets.join(', ')} WHERE id = $1 AND outlet_id = $2 RETURNING id, name, role, active`, [id, outletId, ...vals]);
    if (input.active === false) await db.query('DELETE FROM staff_sessions WHERE staff_id = $1', [id]);
    return view(r.rows[0]);
  } catch (e) {
    if (isUniqueViolation(e)) throw conflict(PIN_TAKEN, 'pin_taken');
    throw e;
  }
}

export type PinResult =
  | { ok: true; staff: { id: string; name: string; role: StaffRole } }
  | { ok: false; error: AppError };

/**
 * Check a PIN on a terminal. Five wrong PINs lock the terminal for five minutes, refusing even the
 * right PIN. The counter is stored on the terminal, so it applies per till, not per IP.
 */
export async function checkPin(db: Db, terminalId: string, outletId: string, pin: unknown, now: Date): Promise<PinResult> {
  if (typeof pin !== 'string' || !PIN_PATTERN.test(pin)) return { ok: false, error: invalid({ pin: PIN_FORMAT }, PIN_FORMAT) };
  const t = (await db.query(`SELECT failed_pins, locked_until FROM terminals WHERE id = $1 FOR UPDATE`, [terminalId])).rows[0];
  const lockedMsg = `Too many wrong PINs. Try again in ${LOCK_MINUTES} minutes.`;
  if (t.locked_until && new Date(t.locked_until) > now) return { ok: false, error: new AppError(429, 'pin_locked', lockedMsg) };

  const key = await pinKey(db, outletId);
  const s = (
    await db.query(`SELECT id, name, role, pin_hash FROM staff WHERE outlet_id = $1 AND pin_lookup = $2 AND active AND deleted_at IS NULL`, [
      outletId, pinLookup(pin, key),
    ])
  ).rows[0];
  if (s && (await verifyPin(pin, s.pin_hash))) {
    await db.query(`UPDATE terminals SET failed_pins = 0, locked_until = NULL, last_seen_at = $2 WHERE id = $1`, [terminalId, now]);
    return { ok: true, staff: { id: s.id, name: s.name, role: s.role } };
  }
  const failed = t.failed_pins + 1;
  if (failed >= MAX_PIN_TRIES) {
    await db.query(`UPDATE terminals SET failed_pins = 0, locked_until = $2 WHERE id = $1`, [terminalId, new Date(now.getTime() + LOCK_MINUTES * 60_000)]);
    return { ok: false, error: new AppError(429, 'pin_locked', lockedMsg) };
  }
  await db.query(`UPDATE terminals SET failed_pins = $2 WHERE id = $1`, [terminalId, failed]);
  const left = MAX_PIN_TRIES - failed;
  return { ok: false, error: new AppError(401, 'wrong_pin', `Wrong PIN. ${left} attempt${left === 1 ? '' : 's'} left.`) };
}
