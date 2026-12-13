import type pg from 'pg';
import { AppError, conflict, forbidden, invalid, notFound } from '../core/errors.ts';
import { pinLookup, verifyPin } from '../core/pin.ts';
import { businessDate } from '../core/clock.ts';
import { dailyReport } from './reports.ts';

type Db = Pick<pg.PoolClient, 'query'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z0-9]{1,4}$/;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export const SWITCH_ROLES = ['owner', 'manager'] as const;
export const SWITCH_NOT_ALLOWED = 'Only an owner or manager can move this till to another outlet.';
export const SWITCH_NEEDS_MANAGER = 'Enter the PIN of an owner or manager at that outlet.';
export const SWITCH_HUB = 'The Windows app always serves its own outlet. Use a browser till to work at another outlet.';
export const OUTLET_SUSPENDED = 'That restaurant is suspended. Contact TableOS support to reactivate it.';

export interface OutletChoice {
  id: string;
  code: string;
  name: string;
  restaurantId: string;
  restaurantName: string;
  current: boolean;
  windowsApp: boolean;
}

interface Who {
  restaurantId: string;
  outletId: string;
  staff: { id: string; role: string };
}

/**
 * Outlets this till can move to. An owner sees every outlet of every restaurant their account
 * belongs to; a manager sees the outlets of their restaurant. Everyone else sees none.
 * Runs on the owner connection (it reads across restaurants for owners).
 */
export async function switchableOutlets(db: Db, who: Who): Promise<OutletChoice[]> {
  if (!(SWITCH_ROLES as readonly string[]).includes(who.staff.role)) return [];
  const userId =
    who.staff.role === 'owner'
      ? ((await db.query(`SELECT user_id FROM staff WHERE id = $1`, [who.staff.id])).rows[0]?.user_id as string | null) ?? null
      : null;
  const r = await db.query(
    `SELECT o.id, o.code, o.name, o.restaurant_id, r.name AS restaurant_name, o.hub_terminal_id
       FROM outlets o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE r.status = 'active' AND (o.restaurant_id = $1 OR ($2::text IS NOT NULL AND o.restaurant_id IN (SELECT restaurant_id FROM restaurant_members WHERE user_id = $2)))
      ORDER BY lower(r.name), o.created_at, o.code`,
    [who.restaurantId, userId],
  );
  return r.rows.map((o) => ({
    id: o.id,
    code: o.code,
    name: o.name,
    restaurantId: o.restaurant_id,
    restaurantName: o.restaurant_name,
    current: o.id === who.outletId,
    windowsApp: Boolean(o.hub_terminal_id),
  }));
}

/**
 * Check the PIN for a move to another outlet and return the staff member it signs in there.
 * An owner who has never worked at that outlet gets their owner record there on the first move,
 * with the same PIN. Wrong PINs count towards the till's lockout like any other PIN.
 */
export async function staffForSwitch(
  db: Db,
  who: Who,
  target: OutletChoice,
  pin: string,
  checkPin: (outletId: string) => Promise<{ ok: true; staff: { id: string; name: string; role: string } } | { ok: false; error: Error }>,
) {
  if (who.staff.role === 'owner') {
    const me = (await db.query(`SELECT user_id, name, pin_hash FROM staff WHERE id = $1`, [who.staff.id])).rows[0];
    if (me?.user_id) {
      const there = await db.query(
        `SELECT id FROM staff WHERE outlet_id = $1 AND user_id = $2 AND role = 'owner' AND deleted_at IS NULL`,
        [target.id, me.user_id],
      );
      const member = await db.query(`SELECT 1 FROM restaurant_members WHERE user_id = $1 AND restaurant_id = $2`, [me.user_id, target.restaurantId]);
      if (!there.rowCount && member.rowCount && (await verifyPin(pin, me.pin_hash))) {
        const key = (await db.query(`SELECT pin_key FROM outlets WHERE id = $1`, [target.id])).rows[0].pin_key as string;
        try {
          await db.query(`SAVEPOINT owner_staff`);
          await db.query(
            `INSERT INTO staff(restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id) VALUES ($1, $2, $3, 'owner', $4, $5, $6)`,
            [target.restaurantId, target.id, me.name, me.pin_hash, pinLookup(pin, key), me.user_id],
          );
          await db.query(`RELEASE SAVEPOINT owner_staff`);
        } catch (e) {
          await db.query(`ROLLBACK TO SAVEPOINT owner_staff`);
          if ((e as { code?: string }).code === '23505') {
            throw conflict(`Someone at ${target.name} already uses your PIN. Ask them to change it, or change yours, then try again.`, 'pin_taken');
          }
          throw e;
        }
      }
    }
  }
  const res = await checkPin(target.id);
  if (!res.ok) throw res.error;
  if (!(SWITCH_ROLES as readonly string[]).includes(res.staff.role)) throw forbidden(SWITCH_NEEDS_MANAGER, 'permission_denied');
  return res.staff;
}

/** Move a browser till to another outlet: its staff sessions end and it starts at the new outlet. */
export async function moveTerminal(db: Db, terminalId: string, target: OutletChoice) {
  await db.query(`DELETE FROM staff_sessions WHERE terminal_id = $1`, [terminalId]);
  await db.query(`UPDATE terminals SET outlet_id = $2, restaurant_id = $3, failed_pins = 0, locked_until = NULL WHERE id = $1`, [
    terminalId, target.id, target.restaurantId,
  ]);
}

// ---------- owner dashboard ----------

export interface OutletCard {
  id: string;
  code: string;
  name: string;
  windowsApp: boolean;
  sales: number;
  bills: number;
  openTables: number;
  tables: number;
  lastHeartbeat: string | null;
  printer: { mode: 'virtual' | 'network'; address: string | null; lastJob: 'printed' | 'failed' | 'queued' | null; failedToday: number };
}

/** Today's picture for every outlet of the restaurant, plus totals. Run inside withTenant(). */
export async function ownerOverview(db: Db, restaurantId: string, now: Date) {
  const date = businessDate(now);
  const outlets = (
    await db.query(
      `SELECT o.id, o.code, o.name, o.hub_terminal_id, o.printer_mode, o.printer_ip, o.printer_port,
              greatest(o.last_seen_at, (SELECT max(last_seen_at) FROM terminals t WHERE t.outlet_id = o.id AND t.revoked_at IS NULL)) AS last_seen
         FROM outlets o WHERE o.restaurant_id = $1 ORDER BY o.created_at, o.code`,
      [restaurantId],
    )
  ).rows;
  const sales = new Map(
    (
      await db.query(
        `SELECT outlet_id, count(*)::int AS bills, coalesce(sum(total_paise), 0) AS total
           FROM bills WHERE restaurant_id = $1 AND business_date = $2 AND status <> 'void' GROUP BY outlet_id`,
        [restaurantId, date],
      )
    ).rows.map((r) => [r.outlet_id, r]),
  );
  const refunds = new Map(
    (
      await db.query(`SELECT outlet_id, sum(amount_paise) AS amount FROM refunds WHERE restaurant_id = $1 AND business_date = $2 GROUP BY outlet_id`, [
        restaurantId, date,
      ])
    ).rows.map((r) => [r.outlet_id, Number(r.amount)]),
  );
  const tables = new Map(
    (
      await db.query(
        `SELECT t.outlet_id, count(*)::int AS n,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM orders o WHERE o.table_id = t.id AND o.status IN ('open', 'billed')))::int AS busy
           FROM tables t WHERE t.restaurant_id = $1 AND t.deleted_at IS NULL GROUP BY t.outlet_id`,
        [restaurantId],
      )
    ).rows.map((r) => [r.outlet_id, r]),
  );
  const prints = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (outlet_id) outlet_id, status,
                (SELECT count(*)::int FROM print_jobs f WHERE f.outlet_id = p.outlet_id AND f.status = 'failed' AND f.created_at >= $2) AS failed
           FROM print_jobs p WHERE restaurant_id = $1 ORDER BY outlet_id, created_at DESC`,
        [restaurantId, new Date(now.getTime() - 24 * 3600_000)],
      )
    ).rows.map((r) => [r.outlet_id, r]),
  );
  const cards: OutletCard[] = outlets.map((o) => {
    const s = sales.get(o.id);
    const t = tables.get(o.id);
    const p = prints.get(o.id);
    return {
      id: o.id,
      code: o.code,
      name: o.name,
      windowsApp: Boolean(o.hub_terminal_id),
      sales: Number(s?.total ?? 0) - (refunds.get(o.id) ?? 0),
      bills: Number(s?.bills ?? 0),
      openTables: Number(t?.busy ?? 0),
      tables: Number(t?.n ?? 0),
      lastHeartbeat: o.last_seen ? new Date(o.last_seen).toISOString() : null,
      printer: {
        mode: o.printer_mode,
        address: o.printer_mode === 'network' && o.printer_ip ? `${o.printer_ip}:${o.printer_port}` : null,
        lastJob: p?.status ?? null,
        failedToday: Number(p?.failed ?? 0),
      },
    };
  });
  const totals = {
    outlets: cards.length,
    sales: cards.reduce((a, c) => a + c.sales, 0),
    bills: cards.reduce((a, c) => a + c.bills, 0),
    openTables: cards.reduce((a, c) => a + c.openTables, 0),
  };
  return { date, outlets: cards, totals };
}

// ---------- reports across outlets ----------

export async function restaurantOutlets(db: Db, restaurantId: string) {
  return (await db.query(`SELECT id, code, name FROM outlets WHERE restaurant_id = $1 ORDER BY created_at, code`, [restaurantId])).rows as {
    id: string; code: string; name: string;
  }[];
}

/** `all`, empty, or a comma-separated list of the restaurant's outlet ids. */
export function pickOutlets(all: { id: string; code: string; name: string }[], q: string | undefined) {
  if (!q || q === 'all') return all;
  const want = q.split(',').map((x) => x.trim()).filter(Boolean);
  const chosen = all.filter((o) => want.includes(o.id));
  if (!want.length || chosen.length !== want.length) throw invalid({ outlets: 'Choose outlets of this restaurant.' }, 'Choose outlets of this restaurant, then try again.');
  return chosen;
}

/** Sales, tax, top items and payment mix for the chosen outlets added together, plus tax per outlet. */
export async function chainReport(db: Db, restaurant: { id: string; name: string; gstin: string }, outlets: { id: string; code: string; name: string }[], from: string, to: string) {
  const combined = await dailyReport(db, outlets.map((o) => o.id), from, to);
  const tax = await db.query(
    `SELECT b.outlet_id, l.gst_rate AS rate, sum(l.taxable_paise) AS taxable, sum(l.cgst_paise) AS cgst, sum(l.sgst_paise) AS sgst
       FROM bill_lines l JOIN bills b ON b.id = l.bill_id
      WHERE b.outlet_id = ANY($1::uuid[]) AND b.status <> 'void' AND b.business_date BETWEEN $2 AND $3
      GROUP BY b.outlet_id, l.gst_rate ORDER BY b.outlet_id, l.gst_rate`,
    [outlets.map((o) => o.id), from, to],
  );
  const taxByOutlet = outlets.map((o) => ({
    outlet: o,
    rates: tax.rows
      .filter((r) => r.outlet_id === o.id)
      .map((r) => ({ rate: Number(r.rate), taxable: Number(r.taxable), cgst: Number(r.cgst), sgst: Number(r.sgst) })),
  }));
  return { restaurant: { name: restaurant.name, gstin: restaurant.gstin }, outlets, ...combined, taxByOutlet };
}

/** Outlets side by side for a date range. */
export async function compareOutlets(db: Db, outlets: { id: string; code: string; name: string }[], from: string, to: string) {
  const ids = outlets.map((o) => o.id);
  const bills = new Map(
    (
      await db.query(
        `SELECT outlet_id, count(*)::int AS bills, sum(total_paise) AS total, sum(discount_paise) AS discount,
                sum(cgst_paise + sgst_paise) AS tax, sum(taxable_paise) AS taxable
           FROM bills WHERE outlet_id = ANY($1::uuid[]) AND status <> 'void' AND business_date BETWEEN $2 AND $3 GROUP BY outlet_id`,
        [ids, from, to],
      )
    ).rows.map((r) => [r.outlet_id, r]),
  );
  const pay = (
    await db.query(
      `SELECT outlet_id, method, sum(amount_paise) AS amount FROM payments
        WHERE outlet_id = ANY($1::uuid[]) AND business_date BETWEEN $2 AND $3 GROUP BY outlet_id, method`,
      [ids, from, to],
    )
  ).rows;
  const ref = (
    await db.query(
      `SELECT outlet_id, method, sum(amount_paise) AS amount FROM refunds
        WHERE outlet_id = ANY($1::uuid[]) AND business_date BETWEEN $2 AND $3 GROUP BY outlet_id, method`,
      [ids, from, to],
    )
  ).rows;
  const top = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (outlet_id) outlet_id, name, quantity FROM (
           SELECT b.outlet_id, l.name, sum(l.qty)::int AS quantity, sum(l.taxable_paise) AS amount
             FROM bill_lines l JOIN bills b ON b.id = l.bill_id
            WHERE b.outlet_id = ANY($1::uuid[]) AND b.status <> 'void' AND b.business_date BETWEEN $2 AND $3
            GROUP BY b.outlet_id, l.name) x
         ORDER BY outlet_id, quantity DESC, amount DESC, name`,
        [ids, from, to],
      )
    ).rows.map((r) => [r.outlet_id, { name: r.name as string, quantity: Number(r.quantity) }]),
  );
  const rows = outlets.map((o) => {
    const b = bills.get(o.id);
    const mix = { cash: 0, card: 0, upi: 0 } as Record<'cash' | 'card' | 'upi', number>;
    for (const p of pay) if (p.outlet_id === o.id) mix[p.method as 'cash'] += Number(p.amount);
    let refunds = 0;
    for (const p of ref) {
      if (p.outlet_id !== o.id) continue;
      mix[p.method as 'cash'] -= Number(p.amount);
      refunds += Number(p.amount);
    }
    const n = Number(b?.bills ?? 0);
    const total = Number(b?.total ?? 0);
    return {
      outlet: o,
      bills: n,
      total,
      discount: Number(b?.discount ?? 0),
      taxable: Number(b?.taxable ?? 0),
      tax: Number(b?.tax ?? 0),
      refunds,
      net: total - refunds,
      averageBill: n ? Math.round(total / n) : 0,
      paymentMix: mix,
      topItem: top.get(o.id) ?? null,
    };
  });
  const sum = (k: 'bills' | 'total' | 'discount' | 'taxable' | 'tax' | 'refunds' | 'net') => rows.reduce((a, r) => a + r[k], 0);
  const totals = {
    bills: sum('bills'), total: sum('total'), discount: sum('discount'), taxable: sum('taxable'), tax: sum('tax'),
    refunds: sum('refunds'), net: sum('net'), averageBill: sum('bills') ? Math.round(sum('total') / sum('bills')) : 0,
  };
  return { from, to, outlets: rows, totals };
}

// ---------- menu across outlets ----------

async function outletOf(db: Db, restaurantId: string, id: unknown, field: string) {
  if (!isUuid(id)) throw invalid({ [field]: 'Choose an outlet.' });
  const r = await db.query(`SELECT id, code, name FROM outlets WHERE id = $1 AND restaurant_id = $2`, [id, restaurantId]);
  if (!r.rowCount) throw invalid({ [field]: 'Choose an outlet of this restaurant.' });
  return r.rows[0] as { id: string; code: string; name: string };
}

/**
 * Copy outlet A's own menu to outlet B in one go: its categories, items, variants and add-ons,
 * and its overrides of chain items that B has not changed. Items B already has (same name in the
 * same category) are skipped and listed. Nothing is saved if any step fails.
 */
export async function copyMenu(db: Db, restaurantId: string, body: Record<string, unknown>) {
  const from = await outletOf(db, restaurantId, body.fromOutletId, 'fromOutletId');
  const to = await outletOf(db, restaurantId, body.toOutletId, 'toOutletId');
  if (from.id === to.id) throw invalid({ toOutletId: 'Choose a different outlet to copy to.' });

  const cats = (await db.query(`SELECT id, name, position FROM menu_categories WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [from.id])).rows;
  const skipped: string[] = [];
  let items = 0;
  let categoriesAdded = 0;
  for (const c of cats) {
    let target = (
      await db.query(
        `SELECT id FROM menu_categories WHERE (outlet_id = $1 OR outlet_id IS NULL) AND restaurant_id = $2 AND lower(name) = lower($3) AND deleted_at IS NULL`,
        [to.id, restaurantId, c.name],
      )
    ).rows[0]?.id as string | undefined;
    const targetOutlet = target
      ? ((await db.query(`SELECT outlet_id FROM menu_categories WHERE id = $1`, [target])).rows[0].outlet_id as string | null)
      : to.id;
    if (!target) {
      target = (
        await db.query(`INSERT INTO menu_categories(restaurant_id, outlet_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id`, [
          restaurantId, to.id, c.name, c.position,
        ])
      ).rows[0].id as string;
      categoriesAdded++;
    }
    const src = (
      await db.query(
        `SELECT id, name, description, price_paise, gst_rate, position FROM menu_items WHERE category_id = $1 AND outlet_id = $2 AND deleted_at IS NULL ORDER BY position, name`,
        [c.id, from.id],
      )
    ).rows;
    for (const it of src) {
      const dup = await db.query(`SELECT 1 FROM menu_items WHERE category_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL`, [target, it.name]);
      if (dup.rowCount) {
        skipped.push(`${c.name} › ${it.name}`);
        continue;
      }
      const id = (
        await db.query(
          `INSERT INTO menu_items(restaurant_id, outlet_id, category_id, name, description, price_paise, gst_rate, position)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [restaurantId, targetOutlet, target, it.name, it.description, it.price_paise, it.gst_rate, it.position],
        )
      ).rows[0].id as string;
      for (const t of ['item_variants', 'item_addons']) {
        await db.query(
          `INSERT INTO ${t}(restaurant_id, outlet_id, item_id, name, price_paise, position)
           SELECT restaurant_id, $3, $2, name, price_paise, position FROM ${t} WHERE item_id = $1 AND deleted_at IS NULL`,
          [it.id, id, targetOutlet],
        );
      }
      items++;
    }
  }
  const ov = await db.query(
    `INSERT INTO menu_item_overrides(restaurant_id, outlet_id, item_id, price_paise, gst_rate, available)
     SELECT restaurant_id, $2, item_id, price_paise, gst_rate, available FROM menu_item_overrides o
      WHERE o.outlet_id = $1 AND (o.price_paise IS NOT NULL OR o.gst_rate IS NOT NULL OR NOT o.available)
     ON CONFLICT (outlet_id, item_id) DO NOTHING RETURNING id`,
    [from.id, to.id],
  );
  const parts = [`${items} ${items === 1 ? 'item' : 'items'} copied from ${from.name} to ${to.name}`];
  if (categoriesAdded) parts.push(`${categoriesAdded} new ${categoriesAdded === 1 ? 'category' : 'categories'}`);
  if (ov.rowCount) parts.push(`${ov.rowCount} outlet ${ov.rowCount === 1 ? 'price' : 'prices'} copied`);
  let message = `${parts.join(', ')}.`;
  if (skipped.length) message += ` ${skipped.length} skipped because ${to.name} already has ${skipped.length === 1 ? 'it' : 'them'}.`;
  return { from, to, items, categoriesAdded, overrides: ov.rowCount ?? 0, skipped, message };
}

/**
 * Make an outlet's own menu the chain menu, so every outlet sells it. Other outlets keep their own
 * items; a category name another outlet already uses stops the move (rename one of them first).
 * Items that were out of stock stay out of stock at that outlet only.
 */
export async function shareMenu(db: Db, restaurantId: string, body: Record<string, unknown>) {
  const o = await outletOf(db, restaurantId, body.outletId, 'outletId');
  const clash = await db.query(
    `SELECT DISTINCT c.name, x.name AS outlet FROM menu_categories c JOIN menu_categories d ON lower(d.name) = lower(c.name) AND d.id <> c.id AND d.deleted_at IS NULL
       JOIN outlets x ON x.id = d.outlet_id
      WHERE c.outlet_id = $1 AND c.deleted_at IS NULL AND d.restaurant_id = $2 ORDER BY c.name`,
    [o.id, restaurantId],
  );
  if (clash.rowCount) {
    const list = clash.rows.map((r) => `${r.name} (${r.outlet})`).join(', ');
    throw new AppError(409, 'category_name_clash', `Other outlets already have categories with these names: ${list}. Rename or remove them, then try again.`);
  }
  await db.query(
    `INSERT INTO menu_item_overrides(restaurant_id, outlet_id, item_id, out_of_stock)
     SELECT restaurant_id, outlet_id, id, true FROM menu_items WHERE outlet_id = $1 AND out_of_stock AND deleted_at IS NULL
     ON CONFLICT (outlet_id, item_id) DO UPDATE SET out_of_stock = true, updated_at = now()`,
    [o.id],
  );
  const items = await db.query(`UPDATE menu_items SET outlet_id = NULL, out_of_stock = false, updated_at = now() WHERE outlet_id = $1 AND deleted_at IS NULL RETURNING id`, [o.id]);
  const cats = await db.query(`UPDATE menu_categories SET outlet_id = NULL, updated_at = now() WHERE outlet_id = $1 AND deleted_at IS NULL RETURNING id`, [o.id]);
  await db.query(`UPDATE item_variants SET outlet_id = NULL, updated_at = now() WHERE outlet_id = $1 AND deleted_at IS NULL`, [o.id]);
  await db.query(`UPDATE item_addons SET outlet_id = NULL, updated_at = now() WHERE outlet_id = $1 AND deleted_at IS NULL`, [o.id]);
  const n = items.rowCount ?? 0;
  return {
    outlet: o,
    items: n,
    categories: cats.rowCount ?? 0,
    message: `${o.name}'s menu (${n} ${n === 1 ? 'item' : 'items'}) is now shared by all outlets. Set outlet prices on each outlet's Menu screen.`,
  };
}

// ---------- control center ----------

/** Add an outlet to a restaurant (control center). Owner connection. */
export async function addOutlet(db: Db, restaurantId: string, body: Record<string, unknown>) {
  if (!isUuid(restaurantId)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const rest = await db.query(`SELECT id, name FROM restaurants WHERE id = $1`, [restaurantId]);
  if (!rest.rowCount) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  const fields: Record<string, string> = {};
  if (!name || name.length > 80) fields.name = 'Enter the outlet name (up to 80 characters).';
  if (!CODE.test(code)) fields.code = 'Outlet code must be 1 to 4 capital letters or digits.';
  if (Object.keys(fields).length) throw invalid(fields);
  if ((await db.query(`SELECT 1 FROM outlets WHERE code = $1`, [code])).rowCount) {
    throw conflict(`Outlet code ${code} is already in use. Choose another.`, 'outlet_code_taken');
  }
  // The new outlet shares the first outlet's PIN key, so the owner's PIN works there from day one:
  // each owner gets their own staff record at the new outlet with the same PIN.
  const first = (await db.query(`SELECT id, pin_key FROM outlets WHERE restaurant_id = $1 ORDER BY created_at LIMIT 1`, [restaurantId])).rows[0];
  const r = await db.query(
    `INSERT INTO outlets(restaurant_id, code, name, pin_key) VALUES ($1, $2, $3, coalesce($4, encode(gen_random_bytes(32), 'hex'))) RETURNING id`,
    [restaurantId, code, name, first?.pin_key ?? null],
  );
  if (first) {
    await db.query(
      `INSERT INTO staff(restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id)
       SELECT restaurant_id, $2, name, 'owner', pin_hash, pin_lookup, user_id FROM staff
        WHERE outlet_id = $1 AND role = 'owner' AND user_id IS NOT NULL AND active AND deleted_at IS NULL`,
      [first.id, r.rows[0].id],
    );
  }
  return { outlet: { id: r.rows[0].id as string, code, name }, restaurant: { id: restaurantId, name: rest.rows[0].name as string } };
}

/** The outlets of a restaurant with their staff and table counts (control center). Owner connection. */
export async function listOutlets(db: Db, restaurantId: string) {
  if (!isUuid(restaurantId)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const r = await db.query(
    `SELECT o.id, o.code, o.name, o.created_at, o.last_seen_at, o.hub_terminal_id,
            (SELECT count(*)::int FROM staff s WHERE s.outlet_id = o.id AND s.active AND s.deleted_at IS NULL) AS staff,
            (SELECT count(*)::int FROM tables t WHERE t.outlet_id = o.id AND t.deleted_at IS NULL) AS tables
       FROM outlets o WHERE o.restaurant_id = $1 ORDER BY o.created_at, o.code`,
    [restaurantId],
  );
  return r.rows.map((o) => ({
    id: o.id as string,
    code: o.code as string,
    name: o.name as string,
    createdAt: new Date(o.created_at).toISOString(),
    lastHeartbeat: o.last_seen_at ? new Date(o.last_seen_at).toISOString() : null,
    windowsApp: Boolean(o.hub_terminal_id),
    staff: o.staff as number,
    tables: o.tables as number,
  }));
}
