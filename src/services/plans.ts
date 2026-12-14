import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';
import { formatPaise } from '../shared/money.ts';
import { limitOf, syncPlanLimits } from './features.ts';
import { NOTHING_TO_INVOICE, invoiceLines, invoiceStart, lockPrice, saveInvoiceLines } from './pricing.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** Plans and subscriptions (docs/v2-spec.md section 4). No payment gateway: payments are recorded by an admin. */
export type SubStatus = 'trial' | 'active' | 'grace' | 'read_only' | 'cancelled';
export const BANNER_DAYS = 7;
const DAY = 86400_000;

export interface PlanView {
  id: string;
  name: string;
  maxOutlets: number | null;
  maxStaff: number | null;
  maxTills: number | null;
  pricePaiseMonth: number;
  trialDays: number;
  active: boolean;
}

export const planView = (p: Record<string, any>): PlanView => ({
  id: p.id, name: p.name, maxOutlets: p.max_outlets, maxStaff: p.max_staff, maxTills: p.max_tills,
  pricePaiseMonth: Number(p.price_paise_month), trialDays: p.trial_days, active: p.active,
});

export interface SubRow {
  plan_id: string;
  status: SubStatus;
  trial_ends_at: Date | string | null;
  current_period_end: Date | string | null;
  grace_days: number;
}

const ms = (d: Date | string | null) => (d ? new Date(d).getTime() : null);

/**
 * Where a subscription stands at `now`. A trial without an end date has not started (the clock starts at go-live).
 * After the paid-up date (trial end or period end) come `grace_days` of grace, then read only. Cancelled is read only.
 */
export function effectiveStatus(s: SubRow, now: Date): { status: Exclude<SubStatus, 'cancelled'>; endsAt: Date | null; readOnlyAt: Date | null } {
  if (s.status === 'cancelled') return { status: 'read_only', endsAt: null, readOnlyAt: null };
  const end = s.status === 'trial' ? ms(s.trial_ends_at) : ms(s.current_period_end) ?? ms(s.trial_ends_at);
  if (end == null) return { status: s.status === 'trial' ? 'trial' : 'active', endsAt: null, readOnlyAt: null };
  const readOnlyAt = end + s.grace_days * DAY;
  const t = now.getTime();
  const base = s.status === 'trial' ? 'trial' : 'active';
  if (t < end) return { status: base, endsAt: new Date(end), readOnlyAt: new Date(readOnlyAt) };
  if (t < readOnlyAt) return { status: 'grace', endsAt: new Date(end), readOnlyAt: new Date(readOnlyAt) };
  return { status: 'read_only', endsAt: new Date(end), readOnlyAt: new Date(readOnlyAt) };
}

const ist = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
const daysUntil = (d: Date, now: Date) => Math.max(0, Math.ceil((d.getTime() - now.getTime()) / DAY));

export const READ_ONLY_MESSAGE = 'TableOS is read only because the plan has expired. You can view, reprint and close shifts. Ask TableOS support to renew the plan.';

export interface Banner {
  kind: 'warn' | 'error';
  text: string;
}

/** POS banner: trial ending in 7 days or less, grace with days left, or read only. */
export function bannerFor(planName: string, s: SubRow, now: Date): Banner | null {
  const e = effectiveStatus(s, now);
  if (e.status === 'read_only') return { kind: 'error', text: READ_ONLY_MESSAGE };
  if (e.status === 'grace' && e.readOnlyAt) {
    const n = daysUntil(e.readOnlyAt, now);
    return { kind: 'error', text: `Your ${planName} plan has expired. ${n} ${n === 1 ? 'day' : 'days'} left before TableOS becomes read only. Ask TableOS support to renew.` };
  }
  if (e.endsAt && e.endsAt.getTime() - now.getTime() <= BANNER_DAYS * DAY) {
    const n = daysUntil(e.endsAt, now);
    const what = e.status === 'trial' ? 'free trial' : `${planName} plan`;
    return { kind: 'warn', text: `Your ${what} ends in ${n} ${n === 1 ? 'day' : 'days'} (${ist(e.endsAt)}). Ask TableOS support to ${e.status === 'trial' ? 'choose a plan' : 'renew'}.` };
  }
  return null;
}

export interface Usage {
  outlets: number;
  staff: number;
  tills: number;
}

/** Tills in use: browser and hub terminals not revoked and seen in the last 30 days (phones do not count). */
export async function currentUsage(db: Db, restaurantId: string, now: Date): Promise<Usage> {
  const r = await db.query(
    `SELECT (SELECT count(*) FROM outlets WHERE restaurant_id = $1)::int AS outlets,
            (SELECT count(*) FROM staff WHERE restaurant_id = $1 AND active AND deleted_at IS NULL)::int AS staff,
            (SELECT count(*) FROM terminals WHERE restaurant_id = $1 AND kind IN ('browser', 'hub') AND revoked_at IS NULL
               AND coalesce(last_seen_at, created_at) > $2::timestamptz - interval '30 days')::int AS tills`,
    [restaurantId, now],
  );
  return r.rows[0];
}

export interface Subscription {
  plan: PlanView;
  status: Exclude<SubStatus, 'cancelled'>;
  storedStatus: SubStatus;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  readOnlyAt: string | null;
  graceDays: number;
  banner: Banner | null;
}

/** The restaurant's plan, or null for restaurants without one (v1 and seeded: unlimited and active). */
export async function subscriptionOf(db: Db, restaurantId: string, now: Date): Promise<Subscription | null> {
  const r = await db.query(
    `SELECT s.plan_id, s.status, s.trial_ends_at, s.current_period_end, s.grace_days, p.*
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.restaurant_id = $1`,
    [restaurantId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const sub: SubRow = { plan_id: row.plan_id, status: row.status, trial_ends_at: row.trial_ends_at, current_period_end: row.current_period_end, grace_days: row.grace_days };
  const e = effectiveStatus(sub, now);
  return {
    plan: planView(row),
    status: e.status,
    storedStatus: row.status,
    trialEndsAt: row.trial_ends_at ? new Date(row.trial_ends_at).toISOString() : null,
    currentPeriodEnd: row.current_period_end ? new Date(row.current_period_end).toISOString() : null,
    readOnlyAt: e.readOnlyAt?.toISOString() ?? null,
    graceDays: row.grace_days,
    banner: bannerFor(row.name, sub, now),
  };
}

/** Plan state for a request: null (no plan) or the effective status. Kept on restaurants.plan_state for the hub. */
export async function planState(db: Db, restaurantId: string, now: Date): Promise<Subscription['status'] | null> {
  // Reads subscriptions only, which the app role may read (plans is control-center only).
  const r = await db.query(`SELECT plan_id, status, trial_ends_at, current_period_end, grace_days FROM subscriptions WHERE restaurant_id = $1`, [restaurantId]);
  return r.rows[0] ? effectiveStatus(r.rows[0], now).status : null;
}

/** Store the effective state on the restaurant row so the outlet hub honours it at its next sync. */
export async function refreshPlanState(db: Db, restaurantId: string, now: Date) {
  const s = await planState(db, restaurantId, now);
  await db.query(`UPDATE restaurants SET plan_state = $2 WHERE id = $1 AND plan_state IS DISTINCT FROM $2`, [restaurantId, s ?? 'active']);
  return s;
}

const LIMIT_NAMES = { outlets: ['outlet', 'outlets'], staff: ['staff member', 'staff members'], tills: ['till', 'tills'] } as const;

/** Refuse a new outlet, staff member or till over the plan's limit, with a plain message. */
export async function assertWithinLimit(db: Db, restaurantId: string, what: keyof Usage, now: Date, adding = 1) {
  // Limits are numeric entitlements in the feature system (plan, then admin override); no plan = unlimited.
  const limit = await limitOf(db, restaurantId, what, now);
  if (!limit) return;
  const { max, planName } = limit;
  const used = (await currentUsage(db, restaurantId, now))[what];
  if (used + adding > max) {
    const [one, many] = LIMIT_NAMES[what];
    throw new AppError(403, 'plan_limit', `Your ${planName} plan allows ${max} ${max === 1 ? one : many}. Ask TableOS support to change your plan.`);
  }
}

/** Start the trial clock (at go-live). Does nothing when the trial already started or the plan is paid. */
export async function startTrial(db: Db, restaurantId: string, now: Date) {
  await db.query(
    `UPDATE subscriptions s SET trial_ends_at = $2::timestamptz + make_interval(days => p.trial_days), updated_at = now()
       FROM plans p WHERE p.id = s.plan_id AND s.restaurant_id = $1 AND s.status = 'trial' AND s.trial_ends_at IS NULL`,
    [restaurantId, now],
  );
  await refreshPlanState(db, restaurantId, now);
}

// ---------- admin: plans ----------
/** Plans for limits and invoices (Starter, Growth, Chain and any added later). Level plans are listed by listLevels. */
export async function listPlans(db: Db): Promise<PlanView[]> {
  return (await db.query(`SELECT * FROM plans WHERE kind = 'legacy' ORDER BY position, name`)).rows.map(planView);
}

/** The five level plans (Basic to Automated) with the features each includes. */
export async function listLevels(db: Db) {
  const r = await db.query(
    `SELECT p.id, p.name, p.level, p.price_paise_month, p.active,
            coalesce((SELECT json_agg(pf.feature_key ORDER BY pf.feature_key) FROM plan_features pf WHERE pf.plan_id = p.id AND pf.enabled), '[]') AS features
       FROM plans p WHERE p.kind = 'level' ORDER BY p.level`,
  );
  return r.rows.map((p) => ({ id: p.id as string, name: p.name as string, level: p.level as number, pricePaiseMonth: Number(p.price_paise_month), active: p.active as boolean, features: p.features as string[] }));
}

function limitField(v: unknown, field: string, fields: Record<string, string>) {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 10000) {
    fields[field] = 'Use a whole number from 1, or leave empty for unlimited.';
    return null;
  }
  return n;
}

export function checkPlan(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, string> = {};
  const id = typeof body.id === 'string' ? body.id.trim().toLowerCase() : '';
  if (creating && !/^[a-z0-9_]{2,30}$/.test(id)) fields.id = 'Use 2 to 30 lowercase letters, digits or _, like pro.';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 40) fields.name = 'Enter a name of up to 40 characters.';
  const out = {
    id, name,
    maxOutlets: limitField(body.maxOutlets, 'maxOutlets', fields),
    maxStaff: limitField(body.maxStaff, 'maxStaff', fields),
    maxTills: limitField(body.maxTills, 'maxTills', fields),
    pricePaiseMonth: Number(body.pricePaiseMonth),
    trialDays: Number(body.trialDays ?? 14),
    active: body.active === undefined ? true : Boolean(body.active),
  };
  if (!Number.isInteger(out.pricePaiseMonth) || out.pricePaiseMonth < 0 || out.pricePaiseMonth > 100_000_000) fields.pricePaiseMonth = 'Enter the monthly price in rupees.';
  if (!Number.isInteger(out.trialDays) || out.trialDays < 0 || out.trialDays > 90) fields.trialDays = 'Trial days must be from 0 to 90.';
  if (Object.keys(fields).length) throw invalid(fields);
  return out;
}

export async function savePlan(db: Db, body: Record<string, unknown>, id?: string) {
  const p = checkPlan(body, !id);
  if (id) {
    const old = (await db.query(`SELECT price_paise_month FROM plans WHERE id = $1`, [id])).rows[0];
    if (old && Number(old.price_paise_month) !== p.pricePaiseMonth) {
      // A price saved on the plan form is a list price change from now, for restaurants that start the plan from now on.
      await db.query(
        `INSERT INTO price_list(item_key, monthly_paise, effective_from, reason, created_by) VALUES ($1, $2, now(), 'Saved on the plans page', 'control center')`,
        [id, p.pricePaiseMonth],
      );
    }
    const r = await db.query(
      `UPDATE plans SET name = $2, max_outlets = $3, max_staff = $4, max_tills = $5, price_paise_month = $6, trial_days = $7, active = $8, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, p.name, p.maxOutlets, p.maxStaff, p.maxTills, p.pricePaiseMonth, p.trialDays, p.active],
    );
    if (!r.rowCount) throw notFound('This plan does not exist.', 'plan_not_found');
    if (r.rows[0].kind === 'legacy') await syncPlanLimits(db, id, p);
    return planView(r.rows[0]);
  }
  const r = await db.query(
    `INSERT INTO plans(id, name, max_outlets, max_staff, max_tills, price_paise_month, trial_days, active, position)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT coalesce(max(position), 0) + 1 FROM plans)) ON CONFLICT (id) DO NOTHING RETURNING *`,
    [p.id, p.name, p.maxOutlets, p.maxStaff, p.maxTills, p.pricePaiseMonth, p.trialDays, p.active],
  );
  if (!r.rowCount) throw invalid({ id: 'A plan with this id already exists.' });
  await syncPlanLimits(db, p.id, p);
  await db.query(
    `INSERT INTO price_list(item_key, monthly_paise, effective_from, reason, created_by) VALUES ($1, $2, now(), 'New plan', 'control center')`,
    [p.id, p.pricePaiseMonth],
  );
  return planView(r.rows[0]);
}

// ---------- admin: one restaurant ----------
async function requireSub(db: Db, restaurantId: string) {
  const r = await db.query(`SELECT * FROM subscriptions WHERE restaurant_id = $1 FOR UPDATE`, [restaurantId]);
  if (r.rowCount) return r.rows[0];
  // Older restaurants get a subscription the first time an admin manages their plan: active, on Chain (unlimited).
  const ins = await db.query(`INSERT INTO subscriptions(restaurant_id, plan_id, status) VALUES ($1, 'chain', 'active') RETURNING *`, [restaurantId]);
  await lockPrice(db, restaurantId, 'chain', new Date(), 'control center');
  return ins.rows[0];
}

export async function changePlan(db: Db, restaurantId: string, planId: unknown, now: Date) {
  if (typeof planId !== 'string') throw invalid({ planId: 'Choose a plan from the list.' });
  const p = await db.query(`SELECT * FROM plans WHERE id = $1 AND active AND kind = 'legacy'`, [planId]);
  if (!p.rowCount) throw invalid({ planId: 'Choose a plan from the list.' });
  const before = await requireSub(db, restaurantId);
  await db.query(`UPDATE subscriptions SET plan_id = $2, updated_at = now() WHERE restaurant_id = $1`, [restaurantId, planId]);
  await lockPrice(db, restaurantId, planId, now, 'control center');
  await refreshPlanState(db, restaurantId, now);
  return { from: before.plan_id as string, to: planId, plan: planView(p.rows[0]) };
}

export async function extendTrial(db: Db, restaurantId: string, days: unknown, now: Date) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > 60) throw invalid({ days: 'Extend by 1 to 60 days.' });
  const s = await requireSub(db, restaurantId);
  if (s.status !== 'trial') throw conflict('This restaurant is not on a trial. Record a payment to extend a paid plan.', 'not_trial');
  const from = Math.max(ms(s.trial_ends_at) ?? now.getTime(), now.getTime());
  const end = new Date(from + n * DAY);
  await db.query(`UPDATE subscriptions SET trial_ends_at = $2, updated_at = now() WHERE restaurant_id = $1`, [restaurantId, end]);
  await refreshPlanState(db, restaurantId, now);
  return end;
}

export interface InvoiceView {
  id: string;
  number: string;
  planId: string;
  periodStart: string;
  periodEnd: string;
  amountPaise: number;
  status: 'due' | 'paid' | 'void';
  dueAt: string;
  paidAt: string | null;
  lines: { description: string; periodStart: string; periodEnd: string; amountPaise: number }[];
  payments: { amountPaise: number; method: string; reference: string; recordedBy: string; recordedAt: string; source: string }[];
}

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

export async function listInvoices(db: Db, restaurantId: string): Promise<InvoiceView[]> {
  const inv = await db.query(`SELECT * FROM invoices WHERE restaurant_id = $1 ORDER BY created_at DESC`, [restaurantId]);
  const pays = await db.query(`SELECT * FROM payment_records WHERE restaurant_id = $1 ORDER BY recorded_at`, [restaurantId]);
  const lines = await db.query(`SELECT * FROM invoice_lines WHERE restaurant_id = $1 ORDER BY position`, [restaurantId]);
  return inv.rows.map((i) => ({
    id: i.id, number: i.number, planId: i.plan_id,
    periodStart: dateOnly(new Date(i.period_start)), periodEnd: dateOnly(new Date(i.period_end)),
    amountPaise: Number(i.amount_paise), status: i.status, dueAt: new Date(i.due_at).toISOString(), paidAt: i.paid_at ? new Date(i.paid_at).toISOString() : null,
    lines: lines.rows.filter((l) => l.invoice_id === i.id).map((l) => ({ description: l.description as string, periodStart: dateOnly(new Date(l.period_start)), periodEnd: dateOnly(new Date(l.period_end)), amountPaise: Number(l.amount_paise) })),
    payments: pays.rows.filter((p) => p.invoice_id === i.id).map((p) => ({
      amountPaise: Number(p.amount_paise), method: p.method, reference: p.reference, recordedBy: p.recorded_by_email, recordedAt: new Date(p.recorded_at).toISOString(), source: p.source,
    })),
  }));
}

/** An invoice for the next `months` of the current plan, starting where the paid period (or trial) ends. */
export async function createInvoice(db: Db, restaurantId: string, months: unknown, by: string, now: Date) {
  const n = Number(months ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 12) throw invalid({ months: 'Bill 1 to 12 months at a time.' });
  const s = await requireSub(db, restaurantId);
  const open = await db.query(`SELECT 1 FROM invoices WHERE restaurant_id = $1 AND status = 'due'`, [restaurantId]);
  if (open.rowCount) throw conflict('An invoice is already due. Mark it paid before making the next one.', 'invoice_due');
  // Lines at the price in effect at the start of each month billed (live pricing, src/services/pricing.ts).
  const startDay = await invoiceStart(db, restaurantId, now);
  const end = new Date(Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth() + n, startDay.getUTCDate()));
  const lines = await invoiceLines(db, restaurantId, startDay, n);
  const total = lines.reduce((a, l) => a + l.amountPaise, 0);
  if (total === 0) throw conflict(NOTHING_TO_INVOICE, 'free_plan');
  const fy = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const seq = (await db.query(`SELECT count(*)::int + 1 AS n FROM invoices WHERE number LIKE $1`, [`TOS/${fy}/%`])).rows[0].n as number;
  const number = `TOS/${fy}/${String(seq).padStart(5, '0')}`;
  const r = await db.query(
    `INSERT INTO invoices(restaurant_id, number, plan_id, period_start, period_end, amount_paise, due_at, created_by_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [restaurantId, number, s.plan_id, dateOnly(startDay), dateOnly(end), total, new Date(now.getTime() + 7 * DAY), by],
  );
  await saveInvoiceLines(db, restaurantId, r.rows[0].id, lines);
  return { id: r.rows[0].id as string, number, amount: formatPaise(total), lines };
}

export const PAYMENT_METHODS = ['upi', 'bank_transfer', 'cash', 'cheque', 'card'] as const;

/**
 * Mark an invoice paid: one payment record (kept apart from invoices so a gateway can write the same rows later),
 * the invoice paid, and the plan active up to the invoice's period end.
 */
export async function markPaid(db: Db, invoiceId: string, body: Record<string, unknown>, by: string, now: Date) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw notFound('This invoice does not exist.', 'invoice_not_found');
  const fields: Record<string, string> = {};
  const method = typeof body.method === 'string' ? body.method : '';
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) fields.method = 'Choose UPI, bank transfer, cash, cheque or card.';
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  if (reference.length > 100) fields.reference = 'Use at most 100 characters.';
  if (method && method !== 'cash' && !reference) fields.reference = 'Enter the UTR, cheque or transaction number.';
  if (Object.keys(fields).length) throw invalid(fields);
  const r = await db.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
  const inv = r.rows[0];
  if (!inv) throw notFound('This invoice does not exist.', 'invoice_not_found');
  if (inv.status !== 'due') throw conflict(`Invoice ${inv.number} is already ${inv.status}.`, 'invoice_not_due');
  await recordPayment(db, { restaurantId: inv.restaurant_id, invoiceId, amountPaise: Number(inv.amount_paise), method, reference, source: 'manual', by, at: now });
  return { restaurantId: inv.restaurant_id as string, number: inv.number as string, amountPaise: Number(inv.amount_paise) };
}

/** The one place payments are written. A future gateway webhook calls this with source 'gateway'. */
export async function recordPayment(
  db: Db,
  p: { restaurantId: string; invoiceId: string; amountPaise: number; method: string; reference: string; source: 'manual' | 'gateway'; by: string; at: Date },
) {
  await db.query(
    `INSERT INTO payment_records(restaurant_id, invoice_id, amount_paise, method, reference, source, recorded_by_email, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [p.restaurantId, p.invoiceId, p.amountPaise, p.method, p.reference, p.source, p.by, p.at],
  );
  const inv = (await db.query(`UPDATE invoices SET status = 'paid', paid_at = $2 WHERE id = $1 RETURNING period_end, plan_id`, [p.invoiceId, p.at])).rows[0];
  await db.query(
    `UPDATE subscriptions SET status = 'active', plan_id = $3, current_period_end = greatest(coalesce(current_period_end, $2::timestamptz), $2::timestamptz), updated_at = now()
      WHERE restaurant_id = $1`,
    [p.restaurantId, new Date(`${dateOnly(new Date(inv.period_end))}T18:29:59.999Z`), inv.plan_id],
  );
  await refreshPlanState(db, p.restaurantId, p.at);
}

// ---------- usage metering ----------
/** Daily snapshot of outlets, active staff, active tills and bills for every restaurant with a plan (idempotent per day). */
export async function recordUsage(db: Db, now: Date) {
  const day = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10); // IST date
  const subs = await db.query(`SELECT restaurant_id FROM subscriptions`);
  for (const { restaurant_id: id } of subs.rows) {
    const u = await currentUsage(db, id, now);
    const bills = (await db.query(`SELECT count(*)::int AS n FROM bills WHERE restaurant_id = $1 AND business_date = $2 AND NOT is_test`, [id, day])).rows[0].n;
    await db.query(
      `INSERT INTO usage_snapshots(restaurant_id, day, outlets, staff, tills, bills) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (restaurant_id, day) DO UPDATE SET outlets = $3, staff = $4, tills = $5, bills = $6, created_at = now()`,
      [id, day, u.outlets, u.staff, u.tills, bills],
    );
    await refreshPlanState(db, id, now);
  }
  return subs.rowCount ?? 0;
}

export async function usageHistory(db: Db, restaurantId: string, days = 30) {
  const r = await db.query(
    `SELECT day, outlets, staff, tills, bills FROM usage_snapshots WHERE restaurant_id = $1 ORDER BY day DESC LIMIT $2`,
    [restaurantId, days],
  );
  return r.rows.map((x) => ({ day: dateOnly(new Date(x.day)), outlets: x.outlets, staff: x.staff, tills: x.tills, bills: x.bills }));
}
