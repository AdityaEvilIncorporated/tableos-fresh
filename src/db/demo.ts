import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { formatPaise } from '../core/money.ts';
import { recordAudit } from '../services/audit.ts';
import { testPrint } from '../services/printing.ts';
import { issueBill, recordPayment, refundBill, voidBill } from '../services/billing.ts';
import { addItem, cancelLine, sendToKitchen, type OrderScope } from '../services/orders.ts';
import { closeShift, currentShift, openShift } from '../services/shifts.ts';
import { addDays } from '../services/summary.ts';
import { SAMPLE, SAMPLE_KEY } from './demo-data.ts';
import { migrate } from './migrate.ts';
import { seedOutlet } from './seed.ts';
import { ids } from './seed-data.ts';

type Db = pg.ClientBase;
type Role = OrderScope['staffRole'];

/** A small seeded random generator, so every run makes the same week of trade. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)],
  };
}

/** A moment on an IST business date: `at('2026-12-10', '13:45')`. */
const at = (date: string, hhmm: string) => new Date(Date.parse(`${date}T${hhmm}:00+05:30`));
const hhmm = (mins: number) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

export interface DemoResult {
  restaurantId: string;
  outletId: string;
  created: boolean;
  days: string[];
  bills: number;
}

/**
 * Load the sample restaurant (Spice Route Kitchen, outlet SRK) and, the first time only, a week of
 * trade before `today`: a shift per day, orders sent to the kitchen, GST bills paid by cash, card
 * and UPI, a few discounts, one cancelled item, one void, one refund and one cash shortfall.
 * Today gets two live tables (one with a ticket in the kitchen, one billed and waiting for payment)
 * and no open shift, so a demo starts with Open shift. Safe to run again: it changes nothing.
 */
export async function seedDemo(url = process.env.DATABASE_URL ?? process.env.ADMIN_DATABASE_URL, opts: { today?: string; days?: number } = {}): Promise<DemoResult> {
  await migrate(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const o = SAMPLE_KEY;
  const restaurantId = ids.restaurant(o);
  const outletId = ids.outlet(o);
  const today = opts.today ?? businessDate(new Date());
  const days = Array.from({ length: opts.days ?? 7 }, (_, i) => addDays(today, i - (opts.days ?? 7)));
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(4271003)');
    await seedOutlet(client, SAMPLE);
    const had = await client.query(`SELECT 1 FROM orders WHERE outlet_id = $1 LIMIT 1`, [outletId]);
    let bills = 0;
    if (!had.rowCount) {
      // The owner's test print on the first morning ticks the Printer row of the setup checklist.
      await testPrint(client, staffScope('Kavya', 'owner', at(days[0], '11:00')));
      const rnd = prng(20261217);
      for (const [i, d] of days.entries()) bills += await tradeDay(client, d, i, rnd);
      await liveTables(client, today);
    }
    bills = Number((await client.query(`SELECT count(*) FROM bills WHERE outlet_id = $1`, [outletId])).rows[0].count);
    await client.query('COMMIT');
    return { restaurantId, outletId, created: !had.rowCount, days, bills };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

const staffScope = (name: string, role: Role, now: Date): OrderScope => ({
  restaurantId: ids.restaurant(SAMPLE_KEY),
  outletId: ids.outlet(SAMPLE_KEY),
  restaurantStatus: 'active',
  staffId: ids.staff(SAMPLE_KEY, name),
  staffName: name,
  staffRole: role,
  now,
});
const cashier = (now: Date) => staffScope('Sneha', 'cashier', now);
const manager = (now: Date) => staffScope('Rohan', 'manager', now);
const waiter = (now: Date, rnd: ReturnType<typeof prng>) => staffScope(rnd.pick(['Imran', 'Lata']), 'waiter', now);

const audit = (db: Db, s: OrderScope, action: string, entity: string, entityId: string | null, summary: string) =>
  recordAudit(db, { restaurantId: s.restaurantId, outletId: s.outletId, staffId: s.staffId, action, entity, entityId, summary, at: s.now });

/** One line for an order, picked from the sample menu (never the out-of-stock item). */
function line(rnd: ReturnType<typeof prng>) {
  const it = rnd.pick(SAMPLE.items.filter((x) => !x.outOfStock));
  const body: Record<string, unknown> = { menuItemId: ids.item(SAMPLE_KEY, it.name), qty: it.category === 'Breads' ? rnd.int(2, 4) : rnd.int(1, 2) };
  if (it.variants?.length) body.variantId = ids.variant(SAMPLE_KEY, it.name, rnd.pick(it.variants).name);
  if (it.addons?.length && rnd.next() < 0.3) body.addonIds = [ids.addon(SAMPLE_KEY, it.name, it.addons[0].name)];
  if (rnd.next() < 0.08) body.note = rnd.pick(['Less spicy', 'No onion', 'Extra spicy', 'Jain, no garlic']);
  return body;
}

async function placeOrder(db: Db, table: string, when: Date, rnd: ReturnType<typeof prng>) {
  const w = waiter(when, rnd);
  const tableId = ids.table(SAMPLE_KEY, table);
  const n = rnd.int(2, 5);
  let lastLine = '';
  for (let k = 0; k < n; k++) lastLine = (await addItem(db, w, tableId, line(rnd))).lineId;
  await sendToKitchen(db, w, tableId);
  // Orders and their lines take the database clock by default; date them to the visit instead.
  await db.query(`UPDATE orders SET created_at = $2, updated_at = $2 WHERE outlet_id = $1 AND table_id = $3 AND status = 'open'`, [
    w.outletId, when, tableId,
  ]);
  return { tableId, lastLine, waiter: w };
}

/** One business day: open shift, the day's tables, close shift. Returns the number of bills. */
async function tradeDay(db: Db, date: string, dayIndex: number, rnd: ReturnType<typeof prng>) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const visits = weekday === 0 || weekday === 6 ? rnd.int(16, 20) : rnd.int(10, 14);
  const open = cashier(at(date, '11:30'));
  const shift = await openShift(db, open, { openingCash: 300000 });
  await audit(db, open, 'shift.opened', 'shift', shift.id, `Shift opened with ${formatPaise(shift.opening)} cash.`);

  const tables = SAMPLE.tables.map((t) => t.label);
  let bills = 0;
  // Spread visits over lunch (12:00–15:30) and dinner (19:00–23:00).
  const slots = Array.from({ length: visits }, (_, i) => (i < visits * 0.4 ? rnd.int(12 * 60, 15 * 60 + 30) : rnd.int(19 * 60, 23 * 60))).sort((a, b) => a - b);
  for (const [v, start] of slots.entries()) {
    const table = tables[(v * 5 + dayIndex) % tables.length];
    const { tableId, lastLine, waiter: w } = await placeOrder(db, table, at(date, hhmm(start)), rnd);
    if (dayIndex === 2 && v === 3) {
      // A guest changes their mind after the kitchen ticket printed.
      await cancelLine(db, { ...w, now: at(date, hhmm(start + 8)) }, lastLine, { reason: 'Guest changed their mind' });
      await audit(db, w, 'item.cancelled', 'order_item', lastLine, 'Item cancelled after sending. Reason: Guest changed their mind.');
    }
    const billAt = at(date, hhmm(Math.min(start + rnd.int(35, 70), 23 * 60 + 50)));
    const discounted = rnd.next() < 0.12;
    const biller = discounted ? manager(billAt) : cashier(billAt);
    let { bill } = await issueBill(db, biller, tableId, discounted ? { discount: { type: 'percent', value: 10 }, reason: 'Regular guest' } : {});
    await audit(db, biller, 'bill.issued', 'bill', bill.id,
      `Bill ${bill.invoice} issued for ${formatPaise(bill.total)}${bill.discount ? ` with a discount of ${formatPaise(bill.discount)}` : ''}.`);
    if (dayIndex === 4 && v === 1) {
      // Billed to the wrong table: the manager voids it and the cashier bills again.
      const m = manager(new Date(billAt.getTime() + 60_000));
      await voidBill(db, m, bill.id, { reason: 'Billed before the dessert was added' });
      await audit(db, m, 'bill.voided', 'bill', bill.id, `Bill ${bill.invoice} voided. Reason: Billed before the dessert was added.`);
      await addItem(db, m, tableId, { menuItemId: ids.item(SAMPLE_KEY, 'Gulab Jamun'), qty: 2 });
      bill = (await issueBill(db, cashier(new Date(billAt.getTime() + 180_000)), tableId, {})).bill;
    }
    const payAt = new Date(billAt.getTime() + rnd.int(3, 10) * 60_000);
    const c = cashier(payAt);
    const r = rnd.next();
    const method = r < 0.45 ? 'upi' : r < 0.8 ? 'cash' : 'card';
    const body: Record<string, unknown> =
      method === 'cash' ? { method, received: Math.ceil(bill.total / 10000) * 10000 } : { method, reference: method === 'upi' ? `UPI${rnd.int(100000, 999999)}` : `CARD${rnd.int(1000, 9999)}` };
    await recordPayment(db, c, bill.id, body);
    await audit(db, c, 'payment.recorded', 'bill', bill.id, `Payment for bill ${bill.invoice} recorded (${method.toUpperCase()}).`);
    bills++;
    if (dayIndex === 5 && v === 2) {
      const m = manager(new Date(payAt.getTime() + 15 * 60_000));
      await refundBill(db, m, bill.id, { amount: 9000, method, reason: 'Cold coffee served warm' });
      await audit(db, m, 'bill.refunded', 'bill', bill.id, `Refund of ${formatPaise(9000)} recorded on bill ${bill.invoice}. Reason: Cold coffee served warm.`);
    }
  }

  const close = cashier(at(date, '23:45'));
  // Count the drawer: exact on most days, ₹50 short on one.
  const expected = (await currentShift(db, close.outletId))!.expected;
  const view = await closeShift(db, close, { countedCash: expected - (dayIndex === 3 ? 5000 : 0) });
  const counted = view.counted!;
  const d = counted - view.expected;
  await audit(db, close, 'shift.closed', 'shift', shift.id,
    `Shift closed. Counted ${formatPaise(counted)}, expected ${formatPaise(view.expected)}${d ? `, short by ${formatPaise(-d)}` : ', no difference'}.`);
  return bills;
}

/** Today: T3 has a ticket in the kitchen, F1 has a bill waiting for payment. */
async function liveTables(db: Db, today: string) {
  const rnd = prng(1217);
  const now = new Date();
  const earlier = (mins: number) => {
    const t = new Date(now.getTime() - mins * 60_000);
    return businessDate(t) === today ? t : at(today, '00:05');
  };
  await placeOrder(db, 'T3', earlier(20), rnd);
  const f1 = await placeOrder(db, 'F1', earlier(55), rnd);
  const s = cashier(earlier(5));
  const { bill } = await issueBill(db, s, f1.tableId, {});
  await audit(db, s, 'bill.issued', 'bill', bill.id, `Bill ${bill.invoice} issued for ${formatPaise(bill.total)}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedDemo()
    .then((r) =>
      console.log(
        r.created
          ? `Sample restaurant loaded: Spice Route Kitchen (SRK), ${r.bills} bills from ${r.days[0]} to ${r.days[r.days.length - 1]}. Sign in as owner@spiceroute.test. See docs/DEMO.md.`
          : 'Sample restaurant already loaded: Spice Route Kitchen (SRK). Nothing changed.',
      ),
    )
    .catch((e) => {
      console.error(`Demo seed failed: ${e.message}`);
      process.exit(1);
    });
}
