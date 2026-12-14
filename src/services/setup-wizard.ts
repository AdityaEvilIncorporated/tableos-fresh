import type pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { conflict, invalid } from '../core/errors.ts';
import { isTaxRegime, type TaxRegime } from '../core/tax.ts';
import { issueBill, readBill } from './billing.ts';
import { ensureCounterSlots } from './counter.ts';
import { lockTable, type OrderScope } from './orders.ts';
import { startTrial } from './plans.ts';
import { STAGES, setStage, type Stage } from './onboarding.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** The owner's setup wizard (docs/onboarding-plan.md section 8), in order. */
export const WIZARD_STEPS = ['details', 'tax', 'menu', 'tables', 'staff', 'printer', 'test', 'live'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
/** Steps the owner marks as done by confirming them (the others are done by what they save or make). */
const CONFIRM_STEPS: WizardStep[] = ['tax', 'menu', 'tables', 'staff'];

const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;
import { featuresFor } from './features.ts';
import { isOn } from '../shared/features.ts';

const FSSAI = /^[0-9]{14}$/;

export interface GateRow {
  key: string;
  label: string;
  required: boolean;
  ok: boolean;
  /** What to do when the row is not ok, in one line. */
  hint: string;
}

const atOrAfter = (stage: Stage, than: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(than);

/** Facts the gate and the wizard are worked out from (read through the caller's connection, filtered by restaurant). */
async function facts(db: Db, restaurantId: string, outletId: string) {
  const r = (
    await db.query(
      `SELECT r.name, r.address, r.gstin, r.fssai, r.gst_registered, r.tax_regime, ob.stage, ob.steps, ob.printer_virtual_ok, ob.template_data,
              o.printer_tested_at, o.printer_mode, o.hub_terminal_id,
              (SELECT count(*)::int FROM menu_items m WHERE m.outlet_id = o.id AND m.deleted_at IS NULL) AS items,
              (SELECT count(*)::int FROM menu_items m WHERE m.outlet_id = o.id AND m.deleted_at IS NULL AND m.price_paise > 0
                  OR m.outlet_id = o.id AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM item_variants v WHERE v.item_id = m.id AND v.price_paise > 0)) AS priced,
              (SELECT count(*)::int FROM tables t WHERE t.outlet_id = o.id AND t.deleted_at IS NULL AND t.kind = 'table') AS tables,
              (SELECT count(*)::int FROM staff s WHERE s.outlet_id = o.id AND s.role = 'owner' AND s.active AND s.deleted_at IS NULL AND s.pin_hash IS NOT NULL) AS owner_pins,
              (SELECT count(*)::int FROM staff s WHERE s.outlet_id = o.id AND s.role <> 'owner' AND s.active AND s.deleted_at IS NULL) AS staff,
              (SELECT b.id FROM bills b WHERE b.outlet_id = o.id AND b.is_test ORDER BY b.created_at DESC LIMIT 1) AS test_bill
         FROM restaurants r JOIN outlets o ON o.id = $2 AND o.restaurant_id = r.id
         LEFT JOIN onboarding ob ON ob.restaurant_id = r.id
        WHERE r.id = $1`,
      [restaurantId, outletId],
    )
  ).rows[0];
  if (!r) throw conflict('This outlet does not belong to the restaurant.', 'wrong_outlet');
  return r as Record<string, unknown> & { stage: Stage | null; steps: Record<string, string> | null };
}

/** Go-live checks (section 9): required rows must all pass; the rest are warnings. */
/** `on` says which features are on: rows for features that are off are left out (spec section 7, onboarding). */
export function gateRows(f: Record<string, unknown>, on: (key: string) => boolean = () => true): GateRow[] {
  const stage = (f.stage ?? 'live') as Stage;
  const gstOk = f.gst_registered === false || (typeof f.gstin === 'string' && GSTIN.test(f.gstin));
  // Templates list items sold outside GST (alcohol, state VAT) under outsideGst.
  const outside = (f.template_data as { outsideGst?: unknown } | null)?.outsideGst;
  const alcohol = Array.isArray(outside) && outside.length > 0;
  const rows: GateRow[] = [
    { key: 'details', label: 'Restaurant details (address, FSSAI)', required: true,
      ok: Boolean(String(f.address ?? '').trim()) && typeof f.fssai === 'string' && FSSAI.test(f.fssai), hint: 'Add the address and the 14-digit FSSAI licence number.' },
    { key: 'gst', label: 'GSTIN, or "Not registered for GST"', required: true, ok: gstOk, hint: 'Enter the 15-character GSTIN, or tick "Not registered for GST".' },
    { key: 'menu', label: 'At least one menu item with a price', required: true, ok: Number(f.priced) > 0, hint: 'Add or import the menu.' },
    { key: 'tables', label: 'At least one table', required: true, ok: Number(f.tables) > 0, hint: 'Add tables, or switch tables off to take orders by number.' },
    { key: 'owner_pin', label: 'Owner PIN set', required: true, ok: Number(f.owner_pins) > 0, hint: 'Set the owner PIN on the Staff page.' },
    { key: 'printer', label: 'Printer tested, or virtual printer chosen', required: true,
      ok: Boolean(f.printer_tested_at) || Boolean(f.printer_virtual_ok), hint: 'Print a test page, or choose "Use virtual printer for now".' },
    { key: 'test_bill', label: 'Test bill done', required: true, ok: Boolean(f.test_bill) || atOrAfter(stage, 'test_bill_done'), hint: 'Make a test bill in step 7.' },
    { key: 'staff', label: 'At least one staff member besides the owner', required: false, ok: Number(f.staff) > 0, hint: 'Add cashiers or waiters so each person bills with their own PIN.' },
    { key: 'windows_app', label: 'Windows app connected (for billing without internet)', required: false, ok: Boolean(f.hub_terminal_id),
      hint: 'Optional: install the Windows app on the billing PC to keep billing when the internet is down.' },
  ];
  const hidden = new Set<string>();
  if (!on('printed_bill') && !on('printed_kitchen_ticket')) hidden.add('printer');
  if (!on('offline_windows_app')) hidden.add('windows_app');
  // Without tables, orders are taken by number (spec section 8): no table is needed to go live.
  if (!on('tables_move_and_merge')) hidden.add('tables');
  if (alcohol) {
    rows.push({ key: 'alcohol', label: 'Alcohol items need VAT, which bills do not show yet', required: false, ok: false,
      hint: 'Bill alcohol separately until VAT on bills is available.' });
  }
  return rows.filter((r) => !hidden.has(r.key));
}

export async function wizardOf(db: Db, restaurantId: string, outletId: string, on: (key: string) => boolean = () => true) {
  const f = await facts(db, restaurantId, outletId);
  const stage = (f.stage ?? 'live') as Stage;
  const live = atOrAfter(stage, 'live');
  const steps = (f.steps ?? {}) as Record<string, string>;
  const gate = gateRows(f, on);
  const row = (k: string) => gate.find((g) => g.key === k);
  const done: Record<WizardStep, boolean> = {
    details: Boolean(steps.details),
    tax: Boolean(steps.tax),
    menu: Boolean(steps.menu),
    tables: Boolean(steps.tables) || !on('tables_move_and_merge'),
    staff: Boolean(steps.staff),
    // A step for a feature that is off counts as done, so the wizard skips it.
    printer: row('printer')?.ok ?? true,
    test: row('test_bill')!.ok,
    live,
  };
  const flagged = (
    await db.query(
      `SELECT m.id, m.name, c.name AS category, m.price_paise, m.gst_rate
         FROM menu_items m JOIN menu_categories c ON c.id = m.category_id
        WHERE m.outlet_id = $1 AND m.deleted_at IS NULL AND m.price_paise = 0
          AND NOT EXISTS (SELECT 1 FROM item_variants v WHERE v.item_id = m.id AND v.price_paise > 0)
        ORDER BY c.position, m.position, m.name LIMIT 50`,
      [outletId],
    )
  ).rows.map((x) => ({ id: x.id as string, name: x.name as string, category: x.category as string, problem: 'Price is 0' }));
  const testBill = f.test_bill ? await readBill(db, outletId, f.test_bill as string) : null;
  return {
    /** Restaurants made before onboarding (v1 and seeded) have no wizard: they are already live. */
    applies: f.stage !== null,
    stage,
    live,
    steps: done,
    current: WIZARD_STEPS.find((s) => !done[s]) ?? 'live',
    details: {
      name: f.name as string,
      address: (f.address ?? '') as string,
      gstin: (f.gstin ?? null) as string | null,
      gstRegistered: f.gst_registered !== false,
      taxRegime: (isTaxRegime(f.tax_regime) ? f.tax_regime : 'regular') as TaxRegime,
      fssai: (f.fssai ?? null) as string | null,
    },
    counts: { items: Number(f.items), tables: Number(f.tables), staff: Number(f.staff) },
    flagged,
    printer: { tested: Boolean(f.printer_tested_at), virtualChosen: Boolean(f.printer_virtual_ok), mode: f.printer_mode as string },
    testBill: testBill ? { id: testBill.id, invoice: testBill.invoice, total: testBill.total, table: testBill.table } : null,
    gate,
    ready: gate.every((g) => !g.required || g.ok),
  };
}
export type WizardView = Awaited<ReturnType<typeof wizardOf>>;

const notLive = (stage: Stage | null) => {
  if (stage === null || atOrAfter(stage, 'live')) throw conflict('This restaurant is already live. Change details on the settings pages.', 'already_live');
};

/** Record a step as done and move the stage to `setup` at the first one. Uses the onboarding columns the app role may update. */
async function markStep(db: Db, restaurantId: string, step: WizardStep, now: Date) {
  await db.query(
    `UPDATE onboarding SET steps = steps || jsonb_build_object($2::text, $3::text), updated_at = now() WHERE restaurant_id = $1`,
    [restaurantId, step, now.toISOString()],
  );
  await setStage(db, restaurantId, 'setup', now);
}

/** Step 1. Runs as the admin role (restaurants are read-only to the app role), always filtered by restaurant id. */
export async function saveDetails(adminDb: Db, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const f = await facts(adminDb, restaurantId, await firstOutlet(adminDb, restaurantId));
  notLive(f.stage);
  const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
  const name = s('name');
  const address = s('address');
  // GST regime (src/core/tax.ts). Older screens send only gstRegistered: registered keeps composition, else regular.
  const current = isTaxRegime(f.tax_regime) ? f.tax_regime : 'regular';
  const regime: TaxRegime = body.taxRegime !== undefined
    ? (isTaxRegime(body.taxRegime) ? body.taxRegime : 'regular')
    : body.gstRegistered === false ? 'unregistered' : current === 'unregistered' ? 'regular' : current;
  const gstRegistered = regime !== 'unregistered';
  const gstin = gstRegistered ? s('gstin').toUpperCase() : '';
  const fssai = s('fssai');
  const fields: Record<string, string> = {};
  if (body.taxRegime !== undefined && !isTaxRegime(body.taxRegime)) fields.taxRegime = 'Choose Regular GST, Composition scheme or Not registered for GST.';
  if (!name || name.length > 80) fields.name = 'Enter the restaurant name (up to 80 characters).';
  if (!address || address.length > 200) fields.address = 'Enter the address printed on bills (up to 200 characters).';
  if (gstRegistered && !GSTIN.test(gstin)) fields.gstin = 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5. Or tick "Not registered for GST".';
  if (!FSSAI.test(fssai)) fields.fssai = 'FSSAI licence number must be 14 digits.';
  if (Object.keys(fields).length) throw invalid(fields);
  await adminDb.query(
    `UPDATE restaurants SET name = $2, address = $3, gstin = $4, gst_registered = $5, fssai = $6, tax_regime = $7, updated_at = now() WHERE id = $1`,
    [restaurantId, name, address, gstin || null, gstRegistered, fssai, regime],
  );
  await markStep(adminDb, restaurantId, 'details', now);
}

async function firstOutlet(db: Db, restaurantId: string) {
  return (await db.query(`SELECT id FROM outlets WHERE restaurant_id = $1 ORDER BY created_at, code LIMIT 1`, [restaurantId])).rows[0].id as string;
}

/** Steps 2 to 5: the owner confirms what they reviewed. */
export async function confirmStep(db: Db, restaurantId: string, step: unknown, now: Date) {
  if (!CONFIRM_STEPS.includes(step as WizardStep)) throw invalid({ step: `Step must be one of ${CONFIRM_STEPS.join(', ')}.` });
  const st = (await db.query(`SELECT stage FROM onboarding WHERE restaurant_id = $1`, [restaurantId])).rows[0]?.stage ?? null;
  notLive(st);
  await markStep(db, restaurantId, step as WizardStep, now);
}

/** Step 6: bill on the screen only until a printer is connected. */
export async function chooseVirtualPrinter(db: Db, restaurantId: string, now: Date) {
  const st = (await db.query(`SELECT stage FROM onboarding WHERE restaurant_id = $1`, [restaurantId])).rows[0]?.stage ?? null;
  notLive(st);
  await db.query(`UPDATE onboarding SET printer_virtual_ok = true, updated_at = now() WHERE restaurant_id = $1`, [restaurantId]);
  await markStep(db, restaurantId, 'printer', now);
}

/**
 * Step 7: a training order and bill on a free table, with up to two priced items. The bill takes the TEST- series,
 * prints "TEST - NOT A TAX INVOICE", is closed straight away (so nothing is owed and no shift or report counts it)
 * and is removed at Go live.
 */
export async function makeTestBill(db: Db, s: OrderScope) {
  const st = (await db.query(`SELECT stage FROM onboarding WHERE restaurant_id = $1`, [s.restaurantId])).rows[0]?.stage ?? null;
  notLive(st);
  const freeTable = async () =>
    (
      await db.query(
        `SELECT t.id, t.kind FROM tables t WHERE t.outlet_id = $1 AND t.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.table_id = t.id AND o.status IN ('open', 'billed'))
          ORDER BY (t.kind = 'table') DESC, t.position, t.label LIMIT 1`,
        [s.outletId],
      )
    ).rows[0] as { id: string; kind: string } | undefined;
  let table = await freeTable();
  // Without tables (Basic level) the training order goes on an order-number slot instead.
  if (!table) {
    await ensureCounterSlots(db, s.restaurantId, s.outletId);
    table = await freeTable();
  }
  if (!table) throw conflict('Add a table first, or close the open order on your tables.', 'no_free_table');
  const items = (
    await db.query(
      `SELECT id, name, price_paise, gst_rate, tax_class FROM menu_items
        WHERE outlet_id = $1 AND deleted_at IS NULL AND price_paise > 0 AND NOT out_of_stock
        ORDER BY position, name LIMIT 2`,
      [s.outletId],
    )
  ).rows;
  if (!items.length) throw conflict('Add at least one menu item with a price first.', 'no_priced_items');
  await lockTable(db, s.outletId, table.id);
  const order = (
    await db.query(
      `INSERT INTO orders(restaurant_id, outlet_id, table_id, created_by, business_date, is_test, created_at, updated_at, order_no)
       VALUES ($1, $2, $3, $4, $5, true, $6, $6,
               CASE WHEN $7 THEN (SELECT coalesce(max(order_no), 0) + 1 FROM orders WHERE outlet_id = $2 AND business_date = $5) END)
       RETURNING id`,
      [s.restaurantId, s.outletId, table.id, s.staffId, businessDate(s.now), s.now, table.kind === 'counter'],
    )
  ).rows[0].id as string;
  for (const it of items) {
    // Marked sent so the training order does not print a kitchen ticket.
    await db.query(
      `INSERT INTO order_items(restaurant_id, outlet_id, order_id, item_id, name, unit_price_paise, gst_rate, qty, status, created_by, created_at, updated_at, tax_class)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'sent', $8, $9, $9, $10)`,
      [s.restaurantId, s.outletId, order, it.id, it.name, it.price_paise, it.gst_rate, s.staffId, s.now, it.tax_class ?? null],
    );
  }
  const { bill } = await issueBill(db, s, table.id, {}, { test: true });
  await db.query(`UPDATE bills SET status = 'void', void_reason = 'Training bill', updated_at = now() WHERE id = $1 AND is_test`, [bill.id]);
  await db.query(`UPDATE orders SET status = 'closed', closed_at = $2, updated_at = now() WHERE id = $1`, [order, s.now]);
  await markStep(db, s.restaurantId, 'test', s.now);
  await setStage(db, s.restaurantId, 'test_bill_done', s.now);
  return readBill(db, s.outletId, bill.id);
}

/**
 * Step 8: Go live. Refused until every required gate row passes. Removes the training orders and bills (and their
 * print jobs) so the first real bill is number 1, moves the stage to live and starts the trial clock.
 * Runs as the admin role (bills are append-only to the app role), always filtered by restaurant id.
 */
export async function goLive(adminDb: Db, restaurantId: string, now: Date) {
  const outletId = await firstOutlet(adminDb, restaurantId);
  const f = await facts(adminDb, restaurantId, outletId);
  notLive(f.stage);
  const feats = await featuresFor(adminDb, { restaurantId, outletId }, now);
  const missing = gateRows(f, (k) => isOn(feats, k)).filter((g) => g.required && !g.ok);
  if (missing.length) {
    throw conflict(`Finish these first: ${missing.map((g) => g.label).join('; ')}.`, 'not_ready');
  }
  const removed = await clearTraining(adminDb, restaurantId);
  await markStep(adminDb, restaurantId, 'live', now);
  await setStage(adminDb, restaurantId, 'live', now);
  await adminDb.query(`UPDATE restaurants SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'draft'`, [restaurantId]);
  await startTrial(adminDb, restaurantId, now);
  return { removedTestBills: removed };
}

/** Delete every training order and bill of a restaurant. */
export async function clearTraining(adminDb: Db, restaurantId: string) {
  const bills = (await adminDb.query(`SELECT id FROM bills WHERE restaurant_id = $1 AND is_test`, [restaurantId])).rows.map((x) => x.id as string);
  const orders = (await adminDb.query(`SELECT id FROM orders WHERE restaurant_id = $1 AND is_test`, [restaurantId])).rows.map((x) => x.id as string);
  if (bills.length) {
    await adminDb.query(`DELETE FROM print_jobs WHERE restaurant_id = $1 AND ref_id = ANY($2::uuid[])`, [restaurantId, bills]);
    for (const t of ['bill_lines', 'payments', 'refunds']) {
      await adminDb.query(`DELETE FROM ${t} WHERE restaurant_id = $1 AND bill_id = ANY($2::uuid[])`, [restaurantId, bills]);
    }
    await adminDb.query(`DELETE FROM bills WHERE restaurant_id = $1 AND id = ANY($2::uuid[])`, [restaurantId, bills]);
  }
  if (orders.length) {
    await adminDb.query(`DELETE FROM order_items WHERE restaurant_id = $1 AND order_id = ANY($2::uuid[])`, [restaurantId, orders]);
    await adminDb.query(`DELETE FROM kitchen_tickets WHERE restaurant_id = $1 AND order_id = ANY($2::uuid[])`, [restaurantId, orders]);
    await adminDb.query(`DELETE FROM orders WHERE restaurant_id = $1 AND id = ANY($2::uuid[])`, [restaurantId, orders]);
  }
  return bills.length;
}
