import type pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { conflict, invalid } from '../core/errors.ts';
import type { OrderScope } from './orders.ts';

type Db = Pick<pg.PoolClient, 'query'>;
export const NO_SHIFT = 'No shift is open. Open a shift first.';

const istTime = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(11, 16);

function cash(v: unknown, field: string, label: string) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10_000_000_00) throw invalid({ [field]: `Enter the ${label} in rupees, 0 or more.` });
  return n;
}

async function shiftView(db: Db, id: string) {
  const r = await db.query(
    `SELECT s.*, o.name AS opened_name, c.name AS closed_name,
            coalesce((SELECT sum(amount_paise) FROM payments p WHERE p.shift_id = s.id AND p.method = 'cash'), 0)::bigint AS cash_in,
            coalesce((SELECT sum(amount_paise) FROM refunds f WHERE f.shift_id = s.id AND f.method = 'cash'), 0)::bigint AS cash_out,
            coalesce((SELECT sum(amount_paise) FROM payments p WHERE p.shift_id = s.id AND p.method = 'card'), 0)::bigint AS card_in,
            coalesce((SELECT sum(amount_paise) FROM payments p WHERE p.shift_id = s.id AND p.method = 'upi'), 0)::bigint AS upi_in
       FROM shifts s JOIN staff o ON o.id = s.opened_by LEFT JOIN staff c ON c.id = s.closed_by WHERE s.id = $1`,
    [id],
  );
  const s = r.rows[0];
  const opening = Number(s.opening_paise);
  const cashPayments = Number(s.cash_in);
  const cashRefunds = Number(s.cash_out);
  const expected = s.expected_paise === null ? opening + cashPayments - cashRefunds : Number(s.expected_paise);
  return {
    id: s.id as string,
    status: (s.closed_at ? 'closed' : 'open') as 'open' | 'closed',
    businessDate: s.business_date as string,
    openedBy: s.opened_name as string,
    openedAt: new Date(s.opened_at).toISOString(),
    opening,
    openingCash: opening,
    cashPayments,
    cashRefunds,
    cardPayments: Number(s.card_in),
    upiPayments: Number(s.upi_in),
    expected,
    expectedCash: expected,
    counted: s.counted_paise === null ? null : Number(s.counted_paise),
    difference: s.difference_paise === null ? null : Number(s.difference_paise),
    closedBy: (s.closed_name as string | null) ?? null,
    closedAt: s.closed_at ? new Date(s.closed_at).toISOString() : null,
  };
}
export type ShiftView = Awaited<ReturnType<typeof shiftView>>;

export async function currentShift(db: Db, outletId: string) {
  const r = await db.query(`SELECT id FROM shifts WHERE outlet_id = $1 AND closed_at IS NULL`, [outletId]);
  return r.rowCount ? shiftView(db, r.rows[0].id) : null;
}

async function alreadyOpen(db: Db, outletId: string) {
  const open = await currentShift(db, outletId);
  return open ? conflict(`A shift is already open (opened by ${open.openedBy} at ${istTime(new Date(open.openedAt))}). Close it first.`, 'shift_open') : null;
}

export async function openShift(db: Db, s: OrderScope, body: Record<string, unknown>) {
  const opening = cash(body.openingCash, 'openingCash', 'opening cash');
  // Serialise opens per outlet; the partial unique index is the final guard.
  await db.query(`SELECT id FROM outlets WHERE id = $1 FOR UPDATE`, [s.outletId]);
  const busy = await alreadyOpen(db, s.outletId);
  if (busy) throw busy;
  const r = await db.query(
    `INSERT INTO shifts(restaurant_id, outlet_id, opened_by, opening_paise, opened_at, business_date) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [s.restaurantId, s.outletId, s.staffId, opening, s.now, businessDate(s.now)],
  );
  return shiftView(db, r.rows[0].id);
}

export async function closeShift(db: Db, s: OrderScope, body: Record<string, unknown>) {
  const r = await db.query(`SELECT id FROM shifts WHERE outlet_id = $1 AND closed_at IS NULL FOR UPDATE`, [s.outletId]);
  if (!r.rowCount) throw conflict(NO_SHIFT, 'no_shift');
  const counted = cash(body.countedCash, 'countedCash', 'counted cash');
  const open = await shiftView(db, r.rows[0].id);
  await db.query(
    `UPDATE shifts SET closed_by = $2, closed_at = $3, counted_paise = $4, expected_paise = $5, difference_paise = $6 WHERE id = $1`,
    [open.id, s.staffId, s.now, counted, open.expected, counted - open.expected],
  );
  return shiftView(db, open.id);
}

export async function recentShifts(db: Db, outletId: string) {
  const r = await db.query(`SELECT id FROM shifts WHERE outlet_id = $1 ORDER BY opened_at DESC LIMIT 10`, [outletId]);
  const out: ShiftView[] = [];
  for (const row of r.rows) out.push(await shiftView(db, row.id));
  return out;
}
