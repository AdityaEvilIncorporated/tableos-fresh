import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';

type Db = Pick<pg.PoolClient, 'query'>;
export interface Scope {
  restaurantId: string;
  outletId: string;
}

export type TableStatus = 'free' | 'occupied' | 'billed';
export interface TableView {
  id: string;
  label: string;
  code: string;
  seats: number;
  status: TableStatus;
  orderId: string | null;
  openedAt: string | null;
  amountPaise: number;
}

export const LABEL_PATTERN = /^[A-Za-z0-9-]{1,10}$/;
const LABEL_HELP = 'Use 1 to 10 letters, digits or -.';
const SEATS_HELP = 'Seats must be a whole number from 1 to 99.';

/** Every table of the outlet with its status: Free, Occupied (open order) or Billed (bill not fully paid). */
export async function listTables(db: Db, outletId: string): Promise<TableView[]> {
  const r = await db.query(
    `SELECT t.id, t.label, t.code, t.seats, o.id AS order_id, o.status AS order_status, o.created_at AS opened_at,
            (SELECT coalesce(sum((i.unit_price_paise + i.addons_paise) * i.qty), 0) FROM order_items i
              WHERE i.order_id = o.id AND i.status <> 'cancelled') AS amount_paise
       FROM tables t
       -- The newest live order (two can exist after a hub restore brings an older bill back).
       LEFT JOIN orders o ON o.id = (
         SELECT id FROM orders WHERE table_id = t.id AND status IN ('open', 'billed') AND merged_into IS NULL
          ORDER BY created_at DESC LIMIT 1)
      WHERE t.outlet_id = $1 AND t.deleted_at IS NULL AND t.kind = 'table'
      ORDER BY t.position, length(t.label), t.label`,
    [outletId],
  );
  return r.rows.map((t) => ({
    id: t.id,
    label: t.label,
    code: t.code,
    seats: t.seats,
    status: t.order_status === 'billed' ? 'billed' : t.order_status === 'open' ? 'occupied' : 'free',
    orderId: t.order_id ?? null,
    openedAt: t.opened_at ? new Date(t.opened_at).toISOString() : null,
    amountPaise: t.order_id ? Number(t.amount_paise) : 0,
  }));
}

export async function getTable(db: Db, outletId: string, id: string): Promise<TableView> {
  const t = (await listTables(db, outletId)).find((x) => x.id === id);
  if (!t) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  return t;
}

function tableInput(body: Record<string, unknown>, partial: boolean) {
  const fields: Record<string, string> = {};
  const out: { label?: string; seats?: number } = {};
  if (!partial || body.label !== undefined) {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!LABEL_PATTERN.test(label)) fields.label = LABEL_HELP;
    else out.label = label;
  }
  if (body.seats !== undefined || !partial) {
    const seats = body.seats ?? 4;
    if (typeof seats !== 'number' || !Number.isInteger(seats) || seats < 1 || seats > 99) fields.seats = SEATS_HELP;
    else out.seats = seats;
  }
  if (Object.keys(fields).length) throw invalid(fields);
  return out;
}

async function assertLabelFree(db: Db, outletId: string, label: string, exceptId?: string) {
  const r = await db.query(
    `SELECT label FROM tables WHERE outlet_id = $1 AND deleted_at IS NULL AND lower(label) = lower($2)
        AND id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')`,
    [outletId, label, exceptId ?? null],
  );
  if (r.rowCount) throw conflict(`A table named ${r.rows[0].label} already exists.`, 'table_exists');
}

export async function createTable(db: Db, s: Scope & { outletCode: string }, body: Record<string, unknown>): Promise<TableView> {
  const input = tableInput(body, false);
  await assertLabelFree(db, s.outletId, input.label!);
  const code = `${s.outletCode}-${input.label!.toUpperCase()}`;
  // Codes outlive renames and deletes, so a code can be taken by a table with another label now.
  const taken = await db.query(`SELECT 1 FROM tables WHERE code = $1`, [code]);
  if (taken.rowCount) throw conflict(`Table code ${code} is already in use. Choose another label.`, 'table_code_taken');
  const r = await db
    .query(
      `INSERT INTO tables(restaurant_id, outlet_id, label, seats, code, position)
       VALUES ($1, $2, $3, $4, $5, (SELECT coalesce(max(position), 0) + 1 FROM tables WHERE outlet_id = $2 AND kind = 'table'))
       RETURNING id`,
      [s.restaurantId, s.outletId, input.label, input.seats, code],
    )
    .catch((e: { code?: string }) => {
      // Two tills adding the same label at the same moment: the second gets the normal message.
      if (e.code === '23505') throw conflict(`A table named ${input.label} already exists.`, 'table_exists');
      throw e;
    });
  return getTable(db, s.outletId, r.rows[0].id);
}

export async function updateTable(db: Db, outletId: string, id: string, body: Record<string, unknown>): Promise<TableView> {
  const input = tableInput(body, true);
  if (input.label) await assertLabelFree(db, outletId, input.label, id);
  const r = await db.query(
    `UPDATE tables SET label = coalesce($3, label), seats = coalesce($4, seats), updated_at = now()
      WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL AND kind = 'table'`,
    [id, outletId, input.label ?? null, input.seats ?? null],
  );
  if (!r.rowCount) throw notFound('This table no longer exists. Go back to Tables and choose another table.');
  return getTable(db, outletId, id);
}

export async function deleteTable(db: Db, outletId: string, id: string) {
  const t = await getTable(db, outletId, id);
  if (t.status !== 'free') throw conflict(`Table ${t.label} has an open order. Finish it before deleting the table.`, 'table_busy');
  await db.query(`UPDATE tables SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
  return t;
}
