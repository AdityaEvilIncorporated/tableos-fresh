import type pg from 'pg';
import { conflict, invalid } from '../core/errors.ts';
import { STAGES, STAGE_NAMES, setStage, type Stage } from './onboarding.ts';

type Db = Pick<pg.PoolClient, 'query'>;

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** No stage change for this long while not live: amber on the board and an email to the agent. */
export const STUCK_AFTER_MS = 24 * HOUR;
/** On-the-day target from create to the first real bill (docs/onboarding-plan.md 2). */
export const TARGET_MINUTES = 20;

const minutes = (from: Date | string | null | undefined, to: Date) => (from ? Math.max(0, Math.round((to.getTime() - new Date(from).getTime()) / 60_000)) : null);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

// ---------- first-week care (docs/onboarding-plan.md 12) ----------

export const CARE_CHECKS = [
  { key: 'd1_first_bill', day: 1, label: 'First real bill done', computed: true },
  { key: 'd1_printer', day: 1, label: 'A real printer works (not virtual)', computed: true },
  { key: 'd1_errors', day: 1, label: 'No failed prints since go-live', computed: true },
  { key: 'd3_two_days', day: 3, label: 'Bills on at least 2 days', computed: true },
  { key: 'd3_menu_edits', day: 3, label: 'Menu edits since go-live looked at (missing items?)', computed: false },
  { key: 'd3_own_pins', day: 3, label: 'Staff bill with their own PINs', computed: true },
  { key: 'd7_shifts', day: 7, label: 'A shift closed on every day with bills', computed: true },
  { key: 'd7_reports', day: 7, label: 'Owner has opened Reports', computed: false },
  { key: 'd7_tickets', day: 7, label: 'No support questions left open', computed: false },
] as const;
export type CareKey = (typeof CARE_CHECKS)[number]['key'];

export interface CareRow {
  key: CareKey;
  day: number;
  label: string;
  ok: boolean;
  /** How it became ok: worked out from the data, or ticked by an agent. */
  source: 'data' | 'agent' | null;
  note: string | null;
}

async function careOf(db: Db, restaurantId: string, liveAt: string | null, ticks: Record<string, { at: string; by: string }>): Promise<CareRow[]> {
  const since = liveAt ?? '1970-01-01T00:00:00Z';
  const f = (
    await db.query(
      `SELECT
         EXISTS (SELECT 1 FROM bills b WHERE b.restaurant_id = $1 AND NOT b.is_test AND b.status <> 'void') AS first_bill,
         EXISTS (SELECT 1 FROM outlets o WHERE o.restaurant_id = $1 AND o.printer_mode = 'network' AND o.printer_tested_at IS NOT NULL) AS real_printer,
         (SELECT count(*)::int FROM print_jobs j WHERE j.restaurant_id = $1 AND j.status = 'failed' AND j.created_at >= $2::timestamptz) AS failed_prints,
         (SELECT count(DISTINCT b.business_date)::int FROM bills b WHERE b.restaurant_id = $1 AND NOT b.is_test AND b.status <> 'void') AS bill_days,
         (SELECT count(*)::int FROM menu_items m WHERE m.restaurant_id = $1 AND m.updated_at > $2::timestamptz) AS menu_edits,
         (SELECT count(DISTINCT b.created_by)::int FROM bills b JOIN staff s ON s.id = b.created_by
            WHERE b.restaurant_id = $1 AND NOT b.is_test AND s.role <> 'owner') AS staff_billers,
         (SELECT count(*)::int FROM (SELECT DISTINCT b.outlet_id, b.business_date FROM bills b WHERE b.restaurant_id = $1 AND NOT b.is_test) d
            WHERE NOT EXISTS (SELECT 1 FROM shifts sh WHERE sh.outlet_id = d.outlet_id AND sh.business_date = d.business_date AND sh.closed_at IS NOT NULL)) AS days_without_close`,
      [restaurantId, since],
    )
  ).rows[0];
  const data: Partial<Record<CareKey, { ok: boolean; note: string | null }>> = {
    d1_first_bill: { ok: f.first_bill, note: null },
    d1_printer: { ok: f.real_printer, note: f.real_printer ? null : 'Still on the virtual printer.' },
    d1_errors: { ok: f.first_bill && f.failed_prints === 0, note: f.failed_prints ? `${f.failed_prints} failed print(s).` : null },
    d3_two_days: { ok: f.bill_days >= 2, note: `${f.bill_days} day(s) with bills.` },
    d3_menu_edits: { ok: false, note: `${f.menu_edits} item(s) changed since go-live.` },
    d3_own_pins: { ok: f.staff_billers > 0, note: f.staff_billers ? null : 'Only the owner has billed so far.' },
    d7_shifts: { ok: f.bill_days > 0 && f.days_without_close === 0, note: f.days_without_close ? `${f.days_without_close} day(s) without a closed shift.` : null },
  };
  return CARE_CHECKS.map((c) => {
    const d = data[c.key];
    const tick = ticks[c.key];
    const fromData = Boolean(c.computed && d?.ok);
    return { key: c.key, day: c.day, label: c.label, ok: fromData || Boolean(tick), source: fromData ? 'data' : tick ? 'agent' : null, note: d?.note ?? null };
  });
}

// ---------- the board ----------

export interface BoardRow {
  id: string;
  name: string;
  outletCode: string;
  agent: string | null;
  stage: Stage;
  stageName: string;
  stageStartedAt: string;
  minutesInStage: number;
  /** From create (or now, for a draft not created yet) to the first real bill, or to now while there is none. */
  totalMinutes: number | null;
  createdAt: string | null;
  firstRealBillAt: string | null;
  blockedReason: string | null;
  lastActivityAt: string;
  stuck: boolean;
  oldDraft: boolean;
  care: CareRow[] | null;
}

/**
 * Restaurants in onboarding: every stage from draft to live, plus those confirmed in the last 7 days.
 * Read with the owner pool or the admin role; every query names the restaurant.
 */
export async function onboardingBoard(db: Db, now: Date) {
  const rows = (
    await db.query(
      `SELECT r.id, r.name, o.code AS outlet_code, ob.stage, ob.stage_started_at, ob.stage_times, ob.blocked_reason, ob.care, ob.updated_at,
              ob.created_at AS ob_created_at, u.email AS agent_email,
              (SELECT min(b.created_at) FROM bills b WHERE b.restaurant_id = r.id AND NOT b.is_test) AS first_bill_at,
              (SELECT max(a.created_at) FROM audit_log a WHERE a.restaurant_id = r.id) AS last_audit_at
         FROM onboarding ob JOIN restaurants r ON r.id = ob.restaurant_id
         JOIN outlets o ON o.id = (SELECT o2.id FROM outlets o2 WHERE o2.restaurant_id = r.id ORDER BY o2.created_at, o2.code LIMIT 1)
         LEFT JOIN "user" u ON u.id = ob.assigned_agent_id
        WHERE r.status NOT IN ('archived', 'deleted')
          AND (ob.stage <> 'confirmed' OR ob.stage_started_at > $1::timestamptz - interval '7 days')
        ORDER BY ob.stage_started_at`,
      [now],
    )
  ).rows;
  const board: BoardRow[] = [];
  for (const x of rows) {
    const stage = x.stage as Stage;
    const times = (x.stage_times ?? {}) as Record<string, string>;
    const createdAt = times.created ?? null;
    const firstBill = iso(x.first_bill_at);
    const live = STAGES.indexOf(stage) >= STAGES.indexOf('live');
    const last = [x.updated_at, x.last_audit_at].filter(Boolean).map((v) => new Date(v).getTime());
    board.push({
      id: x.id,
      name: x.name,
      outletCode: x.outlet_code,
      agent: x.agent_email ?? null,
      stage,
      stageName: STAGE_NAMES[stage],
      stageStartedAt: new Date(x.stage_started_at).toISOString(),
      minutesInStage: minutes(x.stage_started_at, now) ?? 0,
      totalMinutes: createdAt ? minutes(createdAt, firstBill ? new Date(firstBill) : now) : null,
      createdAt,
      firstRealBillAt: firstBill,
      blockedReason: x.blocked_reason ?? null,
      lastActivityAt: new Date(Math.max(...last)).toISOString(),
      stuck: !live && stage !== 'draft' && now.getTime() - new Date(x.stage_started_at).getTime() >= STUCK_AFTER_MS,
      oldDraft: stage === 'draft' && now.getTime() - new Date(x.ob_created_at).getTime() >= 30 * DAY,
      care: live ? await careOf(db, x.id, times.live ?? null, (x.care ?? {}) as Record<string, { at: string; by: string }>) : null,
    });
  }
  return { rows: board, tiles: await boardTiles(db, board) };
}

/** Summary tiles: how many are onboarding, time from create to first real bill (last 30), share within 20 minutes, top blocker. */
async function boardTiles(db: Db, board: BoardRow[]) {
  const done = (
    await db.query(
      `SELECT (ob.stage_times->>'created')::timestamptz AS created_at,
              (SELECT min(b.created_at) FROM bills b WHERE b.restaurant_id = ob.restaurant_id AND NOT b.is_test) AS first_bill_at
         FROM onboarding ob
        WHERE ob.stage_times ? 'created'
          AND EXISTS (SELECT 1 FROM bills b WHERE b.restaurant_id = ob.restaurant_id AND NOT b.is_test)
        ORDER BY 2 DESC LIMIT 30`,
    )
  ).rows.map((x) => minutes(x.created_at, new Date(x.first_bill_at)) ?? 0);
  const sorted = [...done].sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)) : null;
  const blocked = new Map<string, number>();
  for (const r of board) if (r.blockedReason) blocked.set(r.stageName, (blocked.get(r.stageName) ?? 0) + 1);
  const top = [...blocked.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    inOnboarding: board.filter((r) => STAGES.indexOf(r.stage) < STAGES.indexOf('live')).length,
    stuck: board.filter((r) => r.stuck).length,
    measured: done.length,
    averageMinutes: done.length ? Math.round(done.reduce((s, m) => s + m, 0) / done.length) : null,
    medianMinutes: median,
    withinTargetPct: done.length ? Math.round((done.filter((m) => m <= TARGET_MINUTES).length * 100) / done.length) : null,
    topBlockedStep: top ? `${top[0]} (${top[1]})` : null,
  };
}

// ---------- actions ----------

export async function setBlocked(db: Db, restaurantId: string, reason: unknown) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw invalid({ reason: 'Say what is blocking this restaurant.' }, 'Say what is blocking this restaurant.');
  if (text.length > 200) throw invalid({ reason: 'Keep the reason under 200 characters.' });
  const r = await db.query(
    `UPDATE onboarding SET blocked_reason = $2, blocked_at = now(), updated_at = now() WHERE restaurant_id = $1 RETURNING stage`,
    [restaurantId, text],
  );
  if (!r.rowCount) throw conflict('This restaurant has no onboarding record.', 'no_onboarding');
  return text;
}

export async function clearBlocked(db: Db, restaurantId: string) {
  const r = await db.query(
    `UPDATE onboarding SET blocked_reason = NULL, blocked_at = NULL, updated_at = now() WHERE restaurant_id = $1 RETURNING stage`,
    [restaurantId],
  );
  if (!r.rowCount) throw conflict('This restaurant has no onboarding record.', 'no_onboarding');
}

async function liveRow(db: Db, restaurantId: string) {
  const o = (await db.query(`SELECT stage, stage_times, care FROM onboarding WHERE restaurant_id = $1 FOR UPDATE`, [restaurantId])).rows[0];
  if (!o) throw conflict('This restaurant has no onboarding record.', 'no_onboarding');
  if (o.stage !== 'live') throw conflict('First-week checks start when the restaurant is live.', 'not_live');
  return o as { stage: Stage; stage_times: Record<string, string>; care: Record<string, { at: string; by: string }> };
}

/** An agent ticks (or unticks) a first-week check that the data cannot show. */
export async function tickCare(db: Db, restaurantId: string, key: unknown, done: boolean, by: string, now: Date) {
  const check = CARE_CHECKS.find((c) => c.key === key);
  if (!check) throw invalid({ key: 'Unknown first-week check.' });
  await liveRow(db, restaurantId);
  if (done) {
    await db.query(`UPDATE onboarding SET care = care || jsonb_build_object($2::text, jsonb_build_object('at', $3::text, 'by', $4::text)), updated_at = now() WHERE restaurant_id = $1`,
      [restaurantId, check.key, now.toISOString(), by]);
  } else {
    await db.query(`UPDATE onboarding SET care = care - $2::text, updated_at = now() WHERE restaurant_id = $1`, [restaurantId, check.key]);
  }
  return check;
}

/** All first-week checks done: `Go-live confirmed`. */
export async function confirmGoLive(db: Db, restaurantId: string, now: Date) {
  const o = await liveRow(db, restaurantId);
  const care = await careOf(db, restaurantId, o.stage_times.live ?? null, o.care ?? {});
  const open = care.filter((c) => !c.ok);
  if (open.length) throw conflict(`These first-week checks are still open: ${open.map((c) => c.label).join('; ')}.`, 'care_open');
  await setStage(db, restaurantId, 'confirmed', now);
}

// ---------- stuck alerts ----------

/**
 * Restaurants with no stage change for 24 hours while not live get one email to their agent per stage (when email is set
 * up). Returns how many alerts were queued. Safe to run often.
 */
export async function alertStuck(db: Db, now: Date, sendEmail: boolean) {
  const rows = (
    await db.query(
      `SELECT ob.restaurant_id, r.name, ob.stage, u.email
         FROM onboarding ob JOIN restaurants r ON r.id = ob.restaurant_id
         LEFT JOIN "user" u ON u.id = ob.assigned_agent_id
        WHERE ob.stage IN ('created', 'owner_joined', 'setup', 'test_bill_done')
          AND r.status NOT IN ('archived', 'deleted')
          AND ob.stage_started_at <= $1::timestamptz - make_interval(secs => $2)
          AND (ob.stuck_alerted_at IS NULL OR ob.stuck_alerted_at < ob.stage_started_at)
        FOR UPDATE OF ob SKIP LOCKED`,
      [now, STUCK_AFTER_MS / 1000],
    )
  ).rows;
  let queued = 0;
  for (const x of rows) {
    if (sendEmail && x.email) {
      await db.query(`INSERT INTO email_outbox(to_email, subject, body) VALUES ($1, $2, $3)`, [
        x.email,
        `${x.name} is stuck at "${STAGE_NAMES[x.stage as Stage]}"`,
        `${x.name} has been at "${STAGE_NAMES[x.stage as Stage]}" for more than 24 hours.\n\nOpen the onboarding board in the TableOS control center to help the owner, or mark it blocked with a reason.`,
      ]);
      queued++;
    }
    await db.query(`UPDATE onboarding SET stuck_alerted_at = $2 WHERE restaurant_id = $1`, [x.restaurant_id, now]);
  }
  return { stuck: rows.length, emailed: queued };
}
