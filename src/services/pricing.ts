import type pg from 'pg';
import { invalid, notFound } from '../core/errors.ts';
import { FEATURES, PACK_NAMES, featureDef } from '../shared/features.ts';
import { formatPaise } from '../shared/money.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';

type Db = Pick<pg.PoolClient, 'query'>;
const DAY = 86400_000;

/**
 * Live pricing (owner decision, 13 Dec 2026; migration 069).
 * - List price: price_list rows; the price on a date is the latest row in effect then. Changes take effect on a chosen date.
 * - Restaurant price: restaurant_prices rows, locked at the list price on the day the restaurant started the item, or custom
 *   (with a reason). Existing restaurants keep their price until an admin moves them; by default at their next billing cycle.
 * - Invoices use the price in effect at the start of each month they bill, and keep their lines; issued invoices never change.
 * - Additions mid-cycle are charged pro rata (monthly price / 30 per day left); removals take effect from the next cycle.
 */

export interface PriceItem {
  key: string;
  name: string;
  kind: 'plan' | 'level' | 'pack' | 'usage';
}

export async function priceItems(db: Db): Promise<PriceItem[]> {
  const plans = await db.query(`SELECT id, name, kind FROM plans ORDER BY kind DESC, position, name`);
  return [
    ...plans.rows.map((p) => ({ key: p.id as string, name: p.kind === 'level' ? `Level ${p.name}` : `${p.name} plan`, kind: (p.kind === 'level' ? 'level' : 'plan') as PriceItem['kind'] })),
    ...Object.entries(PACK_NAMES).map(([key, name]) => ({ key, name: `${name} pack`, kind: 'pack' as const })),
    ...FEATURES.filter((f) => f.usageAddon).map((f) => ({ key: f.key, name: f.name, kind: 'usage' as const })),
  ];
}

async function itemOf(db: Db, key: unknown): Promise<PriceItem> {
  const it = (await priceItems(db)).find((i) => i.key === key);
  if (!it) throw invalid({ itemKey: 'Choose a plan, level, pack or add-on from the price list.' });
  return it;
}

export interface Price {
  monthlyPaise: number;
  usageRatePaise: number;
  usageCap: number | null;
}
const zero: Price = { monthlyPaise: 0, usageRatePaise: 0, usageCap: null };
/** Invoices bill whole days from 00:00 UTC, so prices a restaurant takes on today count from the start of today. */
export const dayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const priceOf = (r: Record<string, any> | undefined): Price | null =>
  r ? { monthlyPaise: Number(r.monthly_paise), usageRatePaise: Number(r.usage_rate_paise), usageCap: r.usage_cap ?? null } : null;

/** The list price in effect at `at` (0 when the item was never priced). */
export async function listPrice(db: Db, key: string, at: Date): Promise<Price> {
  const r = await db.query(
    `SELECT * FROM price_list WHERE item_key = $1 AND effective_from <= $2 ORDER BY effective_from DESC, created_at DESC LIMIT 1`,
    [key, at],
  );
  return priceOf(r.rows[0]) ?? zero;
}

/** The restaurant's price at `at`: its own row in effect then, else the list price then. */
export async function restaurantPrice(db: Db, restaurantId: string, key: string, at: Date): Promise<Price & { source: 'list' | 'locked' | 'custom' }> {
  const r = await db.query(
    `SELECT * FROM restaurant_prices WHERE restaurant_id = $1 AND item_key = $2 AND effective_from <= $3 ORDER BY effective_from DESC, created_at DESC LIMIT 1`,
    [restaurantId, key, at],
  );
  const own = priceOf(r.rows[0]);
  if (own) return { ...own, source: r.rows[0].kind === 'custom' ? 'custom' : r.rows[0].kind === 'locked' ? 'locked' : 'list' };
  return { ...(await listPrice(db, key, at)), source: 'list' };
}

/** Keep the price of the day a restaurant starts an item (plan, level, pack or add-on), unless it already has one. */
export async function lockPrice(db: Db, restaurantId: string, key: string, now: Date, by: string) {
  const has = await db.query(`SELECT 1 FROM restaurant_prices WHERE restaurant_id = $1 AND item_key = $2 LIMIT 1`, [restaurantId, key]);
  if (has.rowCount) return;
  const p = await listPrice(db, key, now);
  await db.query(
    `INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, usage_rate_paise, usage_cap, effective_from, reason, created_by)
     VALUES ($1, $2, 'locked', $3, $4, $5, $6, 'List price on the day it started', $7)`,
    [restaurantId, key, p.monthlyPaise, p.usageRatePaise, p.usageCap, dayStart(now), by],
  );
}

/**
 * Start of the restaurant's next billing cycle: the day the next invoice starts (the paid-up date: period end, or
 * trial end), else now.
 */
export async function nextCycleStart(db: Db, restaurantId: string, now: Date): Promise<Date> {
  const r = await db.query(`SELECT status, trial_ends_at, current_period_end FROM subscriptions WHERE restaurant_id = $1`, [restaurantId]);
  const s = r.rows[0];
  const end = s?.current_period_end ?? (s?.status === 'trial' ? s.trial_ends_at : null);
  const day = end ? dayStart(new Date(end)) : null;
  return day && day > now ? day : dayStart(now);
}

/** End of the paid period now running, or null (trial, unpaid or no plan): no pro rata charge then. */
async function paidPeriodEnd(db: Db, restaurantId: string, now: Date): Promise<Date | null> {
  const r = await db.query(`SELECT status, current_period_end FROM subscriptions WHERE restaurant_id = $1`, [restaurantId]);
  const s = r.rows[0];
  if (!s || s.status !== 'active' || !s.current_period_end) return null;
  const end = new Date(s.current_period_end);
  return end > now ? end : null;
}

function money(v: unknown, field: string, fields: Record<string, string>, required: boolean): number {
  if (v == null || v === '') {
    if (required) fields[field] = 'Enter an amount in paise, 0 or more.';
    return 0;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 1_000_000_000) fields[field] = 'Enter an amount in paise, 0 or more.';
  return n;
}

function readPrice(body: Record<string, unknown>, now: Date, defaultFrom: Date) {
  const fields: Record<string, string> = {};
  const monthlyPaise = money(body.monthlyPaise, 'monthlyPaise', fields, true);
  const usageRatePaise = money(body.usageRatePaise, 'usageRatePaise', fields, false);
  let usageCap: number | null = null;
  if (body.usageCap != null && body.usageCap !== '') {
    usageCap = Number(body.usageCap);
    if (!Number.isInteger(usageCap) || usageCap < 1) fields.usageCap = 'Use a whole number from 1, or leave empty for no cap.';
  }
  let effectiveFrom = defaultFrom;
  if (body.effectiveFrom != null && body.effectiveFrom !== '') {
    effectiveFrom = new Date(String(body.effectiveFrom));
    // A price may start today or later; past prices would rewrite what was already billed.
    if (Number.isNaN(effectiveFrom.getTime()) || effectiveFrom.getTime() < now.getTime() - DAY) fields.effectiveFrom = 'Choose today or a later date.';
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) fields.reason = 'Write why the price changes, in 3 to 500 characters.';
  if (Object.keys(fields).length) throw invalid(fields);
  return { monthlyPaise, usageRatePaise, usageCap, effectiveFrom, reason };
}

/** Restaurants that hold an item now (subscription plan, level, or an active pack or add-on). */
async function holders(db: Db, key: string, now: Date): Promise<string[]> {
  const r = await db.query(
    `SELECT restaurant_id AS id FROM subscriptions WHERE plan_id = $1
     UNION SELECT id FROM restaurants WHERE level_id = $1
     UNION SELECT restaurant_id FROM restaurant_addons WHERE addon_key = $1 AND (ends_at IS NULL OR ends_at > $2)`,
    [key, now],
  );
  return r.rows.map((x) => x.id as string);
}

/**
 * Change a list price from a date (default now, for restaurants that start the item from then on).
 * With applyToExisting, restaurants that hold the item move to it at their next billing cycle (or the date, if later).
 */
export async function setListPrice(db: Db, actor: AdminActor, body: Record<string, unknown>, now: Date) {
  const item = await itemOf(db, body.itemKey);
  const p = readPrice(body, now, now);
  const before = await listPrice(db, item.key, p.effectiveFrom);
  await db.query(
    `INSERT INTO price_list(item_key, monthly_paise, usage_rate_paise, usage_cap, effective_from, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [item.key, p.monthlyPaise, p.usageRatePaise, p.usageCap, p.effectiveFrom, p.reason, actor.email],
  );
  if (p.effectiveFrom <= now) await db.query(`UPDATE plans SET price_paise_month = $2, updated_at = now() WHERE id = $1`, [item.key, p.monthlyPaise]);
  let moved = 0;
  if (body.applyToExisting === true) {
    for (const rid of await holders(db, item.key, now)) {
      const custom = await db.query(`SELECT 1 FROM restaurant_prices WHERE restaurant_id = $1 AND item_key = $2 AND kind = 'custom' LIMIT 1`, [rid, item.key]);
      if (custom.rowCount) continue; // A custom price stays until an admin changes it for that restaurant.
      const cycle = await nextCycleStart(db, rid, now);
      await db.query(
        `INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, usage_rate_paise, usage_cap, effective_from, reason, created_by)
         VALUES ($1, $2, 'list', $3, $4, $5, $6, $7, $8)`,
        [rid, item.key, p.monthlyPaise, p.usageRatePaise, p.usageCap, cycle > p.effectiveFrom ? cycle : p.effectiveFrom, p.reason, actor.email],
      );
      moved++;
    }
  }
  await recordAdminAudit(db, {
    actor, action: 'price.list_changed', target: item.name,
    summary: `${item.name}: ${formatPaise(before.monthlyPaise)} to ${formatPaise(p.monthlyPaise)} a month from ${p.effectiveFrom.toISOString().slice(0, 10)}${moved ? `; ${moved} restaurants move at their next cycle` : ''}. ${p.reason}`,
    details: { itemKey: item.key, before, after: { monthlyPaise: p.monthlyPaise, usageRatePaise: p.usageRatePaise, usageCap: p.usageCap }, effectiveFrom: p.effectiveFrom.toISOString(), applyToExisting: body.applyToExisting === true, moved },
    at: now,
  });
  return { itemKey: item.key, effectiveFrom: p.effectiveFrom.toISOString(), moved };
}

/** A custom price for one restaurant, with a reason; from its next billing cycle unless a date is given. */
export async function setRestaurantPrice(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const item = await itemOf(db, body.itemKey);
  const p = readPrice(body, now, await nextCycleStart(db, restaurantId, now));
  const before = await restaurantPrice(db, restaurantId, item.key, p.effectiveFrom);
  await db.query(
    `INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, usage_rate_paise, usage_cap, effective_from, reason, created_by)
     VALUES ($1, $2, 'custom', $3, $4, $5, $6, $7, $8)`,
    [restaurantId, item.key, p.monthlyPaise, p.usageRatePaise, p.usageCap, p.effectiveFrom, p.reason, actor.email],
  );
  await recordAdminAudit(db, {
    actor, action: 'price.restaurant_changed', restaurantId, target: item.name,
    summary: `${item.name}: ${formatPaise(before.monthlyPaise)} to ${formatPaise(p.monthlyPaise)} a month from ${p.effectiveFrom.toISOString().slice(0, 10)}. ${p.reason}`,
    details: { itemKey: item.key, before, after: { monthlyPaise: p.monthlyPaise, usageRatePaise: p.usageRatePaise, usageCap: p.usageCap }, effectiveFrom: p.effectiveFrom.toISOString() },
    at: now,
  });
  return { itemKey: item.key, effectiveFrom: p.effectiveFrom.toISOString() };
}

/** Back to the list price for one restaurant (from its next cycle unless a date is given). */
export async function useListPrice(db: Db, actor: AdminActor, restaurantId: string, body: Record<string, unknown>, now: Date) {
  const item = await itemOf(db, body.itemKey);
  const from = body.effectiveFrom ? new Date(String(body.effectiveFrom)) : await nextCycleStart(db, restaurantId, now);
  if (Number.isNaN(from.getTime()) || from.getTime() < now.getTime() - DAY) throw invalid({ effectiveFrom: 'Choose today or a later date.' });
  const reason = typeof body.reason === 'string' && body.reason.trim().length >= 3 ? body.reason.trim().slice(0, 500) : 'Moved to the list price';
  const p = await listPrice(db, item.key, from);
  await db.query(
    `INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, usage_rate_paise, usage_cap, effective_from, reason, created_by)
     VALUES ($1, $2, 'list', $3, $4, $5, $6, $7, $8)`,
    [restaurantId, item.key, p.monthlyPaise, p.usageRatePaise, p.usageCap, from, reason, actor.email],
  );
  await recordAdminAudit(db, { actor, action: 'price.restaurant_changed', restaurantId, target: item.name, summary: `${item.name}: list price ${formatPaise(p.monthlyPaise)} from ${from.toISOString().slice(0, 10)}. ${reason}`, details: { itemKey: item.key, after: p, effectiveFrom: from.toISOString() }, at: now });
  return { itemKey: item.key, effectiveFrom: from.toISOString() };
}

const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Pro rata charge for an item added while a paid period runs: monthly price at `now` / 30 for each day left.
 * Added to the next invoice. Nothing during a trial or without a paid period.
 */
export async function chargeProRata(db: Db, restaurantId: string, key: string, name: string, now: Date, by: string, monthlyOverride?: number): Promise<number> {
  if (!(await paidPeriodEnd(db, restaurantId, now))) return 0;
  const end = await nextCycleStart(db, restaurantId, now);
  if (end <= now) return 0;
  const monthly = monthlyOverride ?? (await restaurantPrice(db, restaurantId, key, now)).monthlyPaise;
  const days = Math.ceil((end.getTime() - now.getTime()) / DAY);
  const amount = Math.round((monthly * days) / 30);
  if (amount <= 0) return 0;
  await db.query(
    `INSERT INTO billing_adjustments(restaurant_id, item_key, description, period_start, period_end, amount_paise, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [restaurantId, key, `${name}, pro rata for ${days} ${days === 1 ? 'day' : 'days'}`, istDay(now), istDay(end), amount, by],
  );
  return amount;
}

export interface InvoiceLine {
  itemKey: string;
  description: string;
  periodStart: string;
  periodEnd: string;
  amountPaise: number;
}

const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate()));
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

/** What the restaurant holds at `at`: its plan, its level and its packs and add-ons (Grandfathered costs nothing). */
async function heldAt(db: Db, restaurantId: string, at: Date): Promise<string[]> {
  const r = await db.query(
    `SELECT plan_id AS k FROM subscriptions WHERE restaurant_id = $1
     UNION ALL SELECT level_id FROM restaurants WHERE id = $1 AND level_id IS NOT NULL
     UNION ALL SELECT addon_key FROM restaurant_addons WHERE restaurant_id = $1 AND addon_key <> 'grandfathered'
        AND started_at <= $2 AND (ends_at IS NULL OR ends_at > $2)`,
    [restaurantId, at],
  );
  return [...new Set(r.rows.map((x) => x.k as string))];
}

/** Invoice lines for `months` months from `start` (each month at the price in effect when it starts), plus pending pro rata charges. */
export async function invoiceLines(db: Db, restaurantId: string, start: Date, months: number): Promise<InvoiceLine[]> {
  const items = await priceItems(db);
  const nameOf = (k: string) => items.find((i) => i.key === k)?.name ?? (FEATURES.some((f) => f.key === k) ? featureDef(k).name : k);
  const lines: InvoiceLine[] = [];
  for (let m = 0; m < months; m++) {
    const from = addMonths(start, m);
    const to = addMonths(start, m + 1);
    const plan = (await db.query(`SELECT plan_id FROM subscriptions WHERE restaurant_id = $1`, [restaurantId])).rows[0]?.plan_id as string | undefined;
    for (const k of await heldAt(db, restaurantId, from)) {
      const p = await restaurantPrice(db, restaurantId, k, from);
      // The plan line is always shown; other items only when they cost something.
      if (p.monthlyPaise === 0 && k !== plan) continue;
      lines.push({ itemKey: k, description: nameOf(k), periodStart: dateOnly(from), periodEnd: dateOnly(to), amountPaise: p.monthlyPaise });
    }
  }
  const adj = await db.query(
    `SELECT item_key, description, period_start, period_end, amount_paise FROM billing_adjustments WHERE restaurant_id = $1 AND invoice_id IS NULL ORDER BY created_at`,
    [restaurantId],
  );
  for (const a of adj.rows) {
    lines.push({ itemKey: a.item_key, description: a.description, periodStart: dateOnly(new Date(a.period_start)), periodEnd: dateOnly(new Date(a.period_end)), amountPaise: Number(a.amount_paise) });
  }
  return lines;
}

/** Where the next invoice starts: the end of the paid period or trial, or today. */
export async function invoiceStart(db: Db, restaurantId: string, now: Date): Promise<Date> {
  const s = (await db.query(`SELECT * FROM subscriptions WHERE restaurant_id = $1`, [restaurantId])).rows[0];
  if (!s) throw notFound('This restaurant has no plan yet. Choose a plan first.', 'no_plan');
  const paidTo = s.current_period_end ? new Date(s.current_period_end).getTime() : s.status === 'trial' && s.trial_ends_at ? new Date(s.trial_ends_at).getTime() : null;
  const st = new Date(Math.max(paidTo ?? now.getTime(), now.getTime()));
  return new Date(Date.UTC(st.getUTCFullYear(), st.getUTCMonth(), st.getUTCDate()));
}

/** What the next invoice would be, without issuing it. */
export async function previewInvoice(db: Db, restaurantId: string, months: unknown, now: Date) {
  const n = Number(months ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 12) throw invalid({ months: 'Bill 1 to 12 months at a time.' });
  const start = await invoiceStart(db, restaurantId, now);
  const lines = await invoiceLines(db, restaurantId, start, n);
  const total = lines.reduce((a, l) => a + l.amountPaise, 0);
  return { periodStart: dateOnly(start), periodEnd: dateOnly(addMonths(start, n)), lines, totalPaise: total, total: formatPaise(total) };
}

/** Store an issued invoice's lines and mark its pending charges as invoiced. */
export async function saveInvoiceLines(db: Db, restaurantId: string, invoiceId: string, lines: InvoiceLine[]) {
  let i = 0;
  for (const l of lines) {
    await db.query(
      `INSERT INTO invoice_lines(restaurant_id, invoice_id, position, item_key, description, period_start, period_end, amount_paise)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [restaurantId, invoiceId, ++i, l.itemKey, l.description, l.periodStart, l.periodEnd, l.amountPaise],
    );
  }
  await db.query(`UPDATE billing_adjustments SET invoice_id = $2 WHERE restaurant_id = $1 AND invoice_id IS NULL`, [restaurantId, invoiceId]);
}

// ---------- reading ----------

/** The price list: every item with the price in effect now, scheduled changes and the full history. */
export async function priceListView(db: Db, now: Date) {
  const items = await priceItems(db);
  const rows = (await db.query(`SELECT * FROM price_list ORDER BY effective_from DESC, created_at DESC`)).rows;
  return items.map((it) => {
    const mine = rows.filter((r) => r.item_key === it.key);
    const cur = mine.find((r) => new Date(r.effective_from) <= now);
    return {
      ...it,
      current: priceOf(cur) ?? zero,
      scheduled: mine.filter((r) => new Date(r.effective_from) > now).map((r) => ({ ...priceOf(r)!, effectiveFrom: new Date(r.effective_from).toISOString(), reason: r.reason })),
      history: mine.map((r) => ({ ...priceOf(r)!, effectiveFrom: new Date(r.effective_from).toISOString(), reason: r.reason, by: r.created_by, at: new Date(r.created_at).toISOString() })),
    };
  });
}

/** One restaurant's prices: what it holds, what it pays now, its price history and pending charges. */
export async function restaurantPricesView(db: Db, restaurantId: string, now: Date) {
  const items = await priceItems(db);
  const held = await heldAt(db, restaurantId, now);
  const out = [];
  for (const k of held) {
    const p = await restaurantPrice(db, restaurantId, k, now);
    out.push({ itemKey: k, name: items.find((i) => i.key === k)?.name ?? k, ...p });
  }
  const hist = await db.query(`SELECT * FROM restaurant_prices WHERE restaurant_id = $1 ORDER BY effective_from DESC, created_at DESC`, [restaurantId]);
  const pending = await db.query(`SELECT description, amount_paise FROM billing_adjustments WHERE restaurant_id = $1 AND invoice_id IS NULL ORDER BY created_at`, [restaurantId]);
  return {
    items: out,
    history: hist.rows.map((r) => ({ itemKey: r.item_key, kind: r.kind, ...priceOf(r)!, effectiveFrom: new Date(r.effective_from).toISOString(), reason: r.reason, by: r.created_by })),
    pending: pending.rows.map((p) => ({ description: p.description, amountPaise: Number(p.amount_paise) })),
    nextCycle: (await nextCycleStart(db, restaurantId, now)).toISOString(),
  };
}

export async function lineItemsOf(db: Db, invoiceId: string) {
  const r = await db.query(`SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY position`, [invoiceId]);
  return r.rows.map((l) => ({ itemKey: l.item_key, description: l.description, periodStart: dateOnly(new Date(l.period_start)), periodEnd: dateOnly(new Date(l.period_end)), amountPaise: Number(l.amount_paise) }));
}

export const NOTHING_TO_INVOICE = 'This plan is free. There is nothing to invoice.';
