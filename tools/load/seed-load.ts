/**
 * Load and demo data (C8): N restaurants, each with one outlet, T tills (browser terminals), tables, staff and a menu,
 * plus one past business day of closed orders, bills and payments that pass the data checks.
 *
 *   npm run db:seed-load -- [--restaurants 50] [--tills 20] [--orders-per-till 40] [--out tmp/load-tills.json]
 *
 * Writes the tills' tokens and PINs to --out for tools/load/run.ts. Refuses to run with NODE_ENV=production.
 * Safe to run again: restaurants that exist are reused and only get another day of history if --history-day differs.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { tokenHash } from '../../src/api/middleware/pos.ts';
import { businessDate, financialYear } from '../../src/core/clock.ts';
import { computeBill } from '../../src/core/gst.ts';
import { migrate } from '../../src/db/migrate.ts';
import { seedOutlet } from '../../src/db/seed.ts';
import { ids } from '../../src/db/seed-data.ts';

export interface LoadOptions {
  restaurants: number;
  tills: number;
  ordersPerTill: number;
  /** The past day the history is written for (YYYY-MM-DD), default yesterday in India. */
  historyDay?: string;
  out?: string;
}

export const LOAD_OWNER_PASSWORD = 'load-owner-pass';
export const CASHIER_PINS = ['1101', '1102', '1103', '1104'];
const CATEGORIES = ['Starters', 'Mains', 'Drinks'];
const ITEMS = Array.from({ length: 30 }, (_, i) => ({
  name: `Item ${String(i + 1).padStart(2, '0')}`,
  category: CATEGORIES[i % 3],
  pricePaise: 4000 + (i % 10) * 2500,
  gstRate: [5, 5, 12, 18][i % 4] as 5 | 12 | 18,
}));

export const loadCode = (i: number) => `L${String(i + 1).padStart(3, '0')}`;

export interface LoadTill {
  restaurant: string;
  code: string;
  token: string;
  pin: string;
}

export async function seedLoad(url: string, o: LoadOptions, log: (s: string) => void = console.log) {
  if (process.env.NODE_ENV === 'production') throw new Error('Load data is for staging and development only. Unset NODE_ENV=production.');
  if (o.restaurants < 1 || o.restaurants > 999 || o.tills < 1 || o.tills > 100) throw new Error('Use 1 to 999 restaurants and 1 to 100 tills.');
  await migrate(url, { log: () => {} });
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const tills: LoadTill[] = [];
  const day = o.historyDay ?? businessDate(new Date(Date.now() - 86400_000));
  const at = new Date(`${day}T08:00:00+05:30`);
  const fy = financialYear(at);
  const started = Date.now();
  let orders = 0;
  try {
    for (let r = 0; r < o.restaurants; r++) {
      const code = loadCode(r);
      const name = `Load ${code} Kitchen`;
      await db.query('BEGIN');
      await seedOutlet(db, {
        key: code,
        restaurant: { name, address: `${r + 1} Load Street, Pune 411001`, gstin: `27LOADS${String(r).padStart(4, '0')}A1Z${r % 10}`, fssai: '10000000000000' },
        outlet: { code, name },
        owner: { email: `load-${code.toLowerCase()}@load.test`, password: LOAD_OWNER_PASSWORD, name: `Owner ${code}`, staffName: `Owner ${code}`, pin: '9000' },
        staff: CASHIER_PINS.map((pin, i) => ({ name: `Cashier ${i + 1}`, role: 'cashier', pin })),
        tables: Array.from({ length: o.tills * 2 }, (_, i) => ({ label: `T${i + 1}`, seats: 4 })),
        categories: CATEGORIES,
        items: ITEMS,
        invitations: [],
      });
      const rid = ids.restaurant(code);
      const oid = ids.outlet(code);
      // Fresh till tokens on every run (only hashes are stored).
      await db.query(`UPDATE terminals SET revoked_at = now() WHERE outlet_id = $1 AND kind = 'browser' AND name LIKE 'Load till %' AND revoked_at IS NULL`, [oid]);
      for (let t = 0; t < o.tills; t++) {
        const token = randomBytes(24).toString('base64url');
        await db.query(`INSERT INTO terminals(restaurant_id, outlet_id, kind, name, token_hash, last_seen_at) VALUES ($1, $2, 'browser', $3, $4, now())`, [
          rid, oid, `Load till ${t + 1}`, tokenHash(token),
        ]);
        tills.push({ restaurant: name, code, token, pin: CASHIER_PINS[t % CASHIER_PINS.length] });
      }

      // One past day of closed orders, unless this day is already there.
      const have = await db.query(`SELECT 1 FROM orders WHERE outlet_id = $1 AND business_date = $2 LIMIT 1`, [oid, day]);
      if (!have.rowCount && o.ordersPerTill > 0) {
        orders += await history(db, { rid, oid, code, day, fy, at, count: o.tills * o.ordersPerTill, tables: o.tills * 2 });
      }
      await db.query('COMMIT');
      if ((r + 1) % 10 === 0 || r + 1 === o.restaurants) log(`${r + 1} of ${o.restaurants} restaurants ready (${orders} past orders so far).`);
    }
    await db.query('ANALYZE');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
  if (o.out) {
    mkdirSync(path.dirname(o.out), { recursive: true });
    writeFileSync(o.out, JSON.stringify({ tills }, null, 2), { mode: 0o600 });
  }
  log(`Load data ready in ${Math.round((Date.now() - started) / 1000)} s: ${o.restaurants} restaurants, ${tills.length} tills, ${orders} past orders on ${day}.`);
  return { tills, orders, day };
}

/** Closed orders with kitchen tickets, bills, lines and cash or UPI payments, numbered without gaps. */
async function history(db: pg.Client, h: { rid: string; oid: string; code: string; day: string; fy: string; at: Date; count: number; tables: number }) {
  const cashier = ids.staff(h.code, 'Cashier 1');
  const shift = randomUUID();
  await db.query(
    `INSERT INTO shifts(id, restaurant_id, outlet_id, opened_by, opening_paise, opened_at, business_date, closed_by, counted_paise, expected_paise, difference_paise, closed_at)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $4, 0, 0, 0, $7)`,
    [shift, h.rid, h.oid, cashier, h.at, h.day, new Date(h.at.getTime() + 14 * 3600_000)],
  );
  const last = await db.query(`SELECT last_seq FROM invoice_counters WHERE outlet_id = $1 AND fy = $2`, [h.oid, h.fy]);
  let seq = last.rows[0]?.last_seq ?? 0;
  const lastTicket = await db.query(`SELECT last_no FROM ticket_counters WHERE outlet_id = $1 AND business_date = $2`, [h.oid, h.day]);
  let ticketNo = lastTicket.rows[0]?.last_no ?? 0;

  const cols = {
    orders: [] as unknown[][], tickets: [] as unknown[][], items: [] as unknown[][], bills: [] as unknown[][], lines: [] as unknown[][], payments: [] as unknown[][],
  };
  for (let i = 0; i < h.count; i++) {
    const when = new Date(h.at.getTime() + Math.floor((i / h.count) * 14 * 3600_000));
    const orderId = randomUUID();
    const ticketId = randomUUID();
    const tableId = ids.table(h.code, `T${(i % h.tables) + 1}`);
    const picks = Array.from({ length: 1 + (i % 3) }, (_, k) => ITEMS[(i * 7 + k * 11) % ITEMS.length]);
    const lines = picks.map((it, k) => ({ name: it.name, qty: 1 + ((i + k) % 2), rate: it.pricePaise, amount: it.pricePaise * (1 + ((i + k) % 2)), gstRate: it.gstRate }));
    const totals = computeBill(lines.map((l) => ({ amount: l.amount, gstRate: l.gstRate })), null);
    seq++;
    ticketNo++;
    const billId = randomUUID();
    cols.orders.push([orderId, h.rid, h.oid, tableId, 'closed', h.day, when, when]);
    cols.tickets.push([ticketId, h.rid, h.oid, orderId, tableId, h.day, ticketNo, cashier, when]);
    picks.forEach((it, k) => cols.items.push([randomUUID(), h.rid, h.oid, orderId, ids.item(h.code, it.name), it.name, it.pricePaise, it.gstRate, lines[k].qty, 'sent', ticketId, cashier, when]));
    cols.bills.push([billId, h.rid, h.oid, orderId, tableId, `${h.code}/${h.fy}/${String(seq).padStart(6, '0')}`, h.fy, seq, h.day,
      totals.subtotal, totals.discount, totals.taxable, totals.cgst, totals.sgst, totals.roundOff, totals.total, totals.total, 'paid', cashier, when]);
    totals.lines.forEach((l, k) => cols.lines.push([randomUUID(), h.rid, h.oid, billId, k, lines[k].name, lines[k].qty, lines[k].rate, l.amount, l.discount, l.taxable, l.gstRate, l.cgst, l.sgst]));
    cols.payments.push([randomUUID(), h.rid, h.oid, billId, i % 3 === 0 ? 'upi' : 'cash', totals.total, shift, h.day, cashier, when]);
  }
  const insert = async (table: string, names: string[], rows: unknown[][], types: string[]) => {
    for (let i = 0; i < rows.length; i += 2000) {
      const chunk = rows.slice(i, i + 2000);
      const arrays = names.map((_, c) => chunk.map((row) => row[c]));
      await db.query(
        `INSERT INTO ${table}(${names.join(', ')}) SELECT * FROM unnest(${types.map((t, c) => `$${c + 1}::${t}[]`).join(', ')})`,
        arrays,
      );
    }
  };
  await insert('orders', ['id', 'restaurant_id', 'outlet_id', 'table_id', 'status', 'business_date', 'created_at', 'closed_at'], cols.orders,
    ['uuid', 'uuid', 'uuid', 'uuid', 'text', 'text', 'timestamptz', 'timestamptz']);
  await insert('kitchen_tickets', ['id', 'restaurant_id', 'outlet_id', 'order_id', 'table_id', 'business_date', 'ticket_no', 'staff_id', 'created_at'], cols.tickets,
    ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'int', 'uuid', 'timestamptz']);
  await insert('order_items', ['id', 'restaurant_id', 'outlet_id', 'order_id', 'item_id', 'name', 'unit_price_paise', 'gst_rate', 'qty', 'status', 'ticket_id', 'created_by', 'created_at'], cols.items,
    ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'bigint', 'int', 'int', 'text', 'uuid', 'uuid', 'timestamptz']);
  await insert('bills', ['id', 'restaurant_id', 'outlet_id', 'order_id', 'table_id', 'invoice_no', 'fy', 'seq', 'business_date', 'subtotal_paise', 'discount_paise',
    'taxable_paise', 'cgst_paise', 'sgst_paise', 'round_off_paise', 'total_paise', 'paid_paise', 'status', 'created_by', 'created_at'], cols.bills,
    ['uuid', 'uuid', 'uuid', 'uuid', 'uuid', 'text', 'text', 'int', 'text', 'bigint', 'bigint', 'bigint', 'bigint', 'bigint', 'bigint', 'bigint', 'bigint', 'text', 'uuid', 'timestamptz']);
  await insert('bill_lines', ['id', 'restaurant_id', 'outlet_id', 'bill_id', 'position', 'name', 'qty', 'rate_paise', 'amount_paise', 'discount_paise', 'taxable_paise',
    'gst_rate', 'cgst_paise', 'sgst_paise'], cols.lines,
    ['uuid', 'uuid', 'uuid', 'uuid', 'int', 'text', 'int', 'bigint', 'bigint', 'bigint', 'bigint', 'int', 'bigint', 'bigint']);
  await insert('payments', ['id', 'restaurant_id', 'outlet_id', 'bill_id', 'method', 'amount_paise', 'shift_id', 'business_date', 'staff_id', 'created_at'], cols.payments,
    ['uuid', 'uuid', 'uuid', 'uuid', 'text', 'bigint', 'uuid', 'text', 'uuid', 'timestamptz']);
  await db.query(
    `INSERT INTO invoice_counters(restaurant_id, outlet_id, fy, last_seq) VALUES ($1, $2, $3, $4)
     ON CONFLICT (outlet_id, fy) DO UPDATE SET last_seq = GREATEST(invoice_counters.last_seq, EXCLUDED.last_seq)`,
    [h.rid, h.oid, h.fy, seq],
  );
  await db.query(
    `INSERT INTO ticket_counters(restaurant_id, outlet_id, business_date, last_no) VALUES ($1, $2, $3, $4)
     ON CONFLICT (outlet_id, business_date) DO UPDATE SET last_no = GREATEST(ticket_counters.last_no, EXCLUDED.last_no)`,
    [h.rid, h.oid, h.day, ticketNo],
  );
  return h.count;
}

function flag(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const dayIdx = process.argv.indexOf('--history-day');
  seedLoad(process.env.DATABASE_URL!, {
    restaurants: flag('restaurants', 50),
    tills: flag('tills', 20),
    ordersPerTill: flag('orders-per-till', 40),
    historyDay: dayIdx > 0 ? process.argv[dayIdx + 1] : undefined,
    out: outIdx > 0 ? process.argv[outIdx + 1] : 'tmp/load-tills.json',
  })
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`Load seed failed: ${e.message}`);
      process.exit(1);
    });
}
