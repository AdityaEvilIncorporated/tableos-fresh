import type pg from 'pg';
import { businessDate } from '../core/clock.ts';
import { forbidden, invalid, notFound } from '../core/errors.ts';
import { withTenant } from '../db/tenant.ts';
import { recordAudit, listAudit } from './audit.ts';
import { recordAdminAudit, type AdminActor } from './admin-audit.ts';
import { readMenu } from './menu.ts';
import { CHECKS, getRestaurant, setStatus, type ChecklistRow } from './restaurants.ts';
import { listStaff } from './staff.ts';
import { addDays, daySummary, istStart } from './summary.ts';
import { listTables } from './tables.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export const LIVE_MINUTES = 15;
export const VIEW_MINUTES = 30;
export const VIEW_EXPIRED = 'Start View as owner again. Each visit is logged.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Health = 'healthy' | 'attention' | 'offline' | 'not_live' | 'suspended';
export const HEALTHS: Health[] = ['healthy', 'attention', 'offline', 'not_live', 'suspended'];
export const HEALTH_NAMES: Record<Health, string> = {
  healthy: 'Healthy',
  attention: 'Attention',
  offline: 'Offline',
  not_live: 'Not live',
  suspended: 'Suspended',
};
export type PrinterState = 'ok' | 'failed' | 'not_tested';

export interface HealthInput {
  status: 'active' | 'suspended' | 'draft' | 'archived' | 'deleted';
  heartbeat: Date | null;
  printer: PrinterState;
  errors24h: number;
  now: Date;
}

/** Health rule (docs/v2-spec.md 1.1): suspended, not live, offline, attention, healthy, in that order. */
export function healthOf(h: HealthInput): Health {
  if (h.status !== 'active' && h.status !== 'draft') return 'suspended';
  if (!h.heartbeat) return 'not_live';
  if (h.now.getTime() - h.heartbeat.getTime() > LIVE_MINUTES * 60_000) return 'offline';
  if (h.printer === 'failed' || h.errors24h > 0) return 'attention';
  return 'healthy';
}

export interface DashboardRow {
  id: string;
  name: string;
  address: string;
  gstin: string;
  status: 'active' | 'suspended' | 'draft' | 'archived' | 'deleted';
  outletCode: string;
  outletCodes: string[];
  ownerEmail: string | null;
  ownerJoined: boolean;
  health: Health;
  healthName: string;
  lastHeartbeatAt: string | null;
  ordersToday: number;
  salesTodayPaise: number;
  printer: PrinterState;
  errors24h: number;
  checklist: ChecklistRow[];
  progress: string;
  createdAt: string;
}

const DASHBOARD = `
  SELECT r.id, r.name, r.address, r.gstin, r.status, r.created_at,
         (SELECT array_agg(o.code ORDER BY o.created_at, o.code) FROM outlets o WHERE o.restaurant_id = r.id) AS outlet_codes,
         (SELECT u.email FROM restaurant_members m JOIN "user" u ON u.id = m.user_id WHERE m.restaurant_id = r.id ORDER BY m.created_at LIMIT 1) AS owner_email,
         (SELECT i.email FROM invitations i WHERE i.restaurant_id = r.id ORDER BY i.created_at DESC LIMIT 1) AS invited_email,
         greatest((SELECT max(o.last_seen_at) FROM outlets o WHERE o.restaurant_id = r.id),
                  (SELECT max(t.last_seen_at) FROM terminals t WHERE t.restaurant_id = r.id AND t.revoked_at IS NULL)) AS heartbeat,
         (SELECT count(*) FROM orders x WHERE x.restaurant_id = r.id AND x.business_date = $1)::int AS orders_today,
         (SELECT coalesce(sum(b.total_paise), 0) FROM bills b WHERE b.restaurant_id = r.id AND b.business_date = $1 AND b.status <> 'void')::bigint AS sales_today,
         (SELECT count(*) FROM print_jobs p WHERE p.restaurant_id = r.id AND p.status = 'failed' AND p.created_at > $2::timestamptz - interval '24 hours')::int AS print_errors,
         (SELECT count(*) FROM audit_log a WHERE a.restaurant_id = r.id AND a.action = 'pin.locked' AND a.created_at > $2::timestamptz - interval '24 hours')::int AS lockouts,
         EXISTS (SELECT 1 FROM outlets o WHERE o.restaurant_id = r.id
                  AND (SELECT p.status FROM print_jobs p WHERE p.outlet_id = o.id AND p.status <> 'queued' ORDER BY p.created_at DESC LIMIT 1) = 'failed') AS printer_failed,
         (EXISTS (SELECT 1 FROM print_jobs p WHERE p.restaurant_id = r.id AND p.status = 'printed')
           OR EXISTS (SELECT 1 FROM outlets o WHERE o.restaurant_id = r.id AND o.printer_tested_at IS NOT NULL)) AS printer_ok,
         ${CHECKS.map(([k, , sql]) => `${sql} AS ${k}`).join(',\n         ')}
    FROM restaurants r`;

function dashboardRow(row: Record<string, any>, now: Date): DashboardRow {
  const printer: PrinterState = row.printer_failed ? 'failed' : row.printer_ok ? 'ok' : 'not_tested';
  const heartbeat = row.heartbeat ? new Date(row.heartbeat) : null;
  const errors24h = Number(row.print_errors) + Number(row.lockouts);
  const health = healthOf({ status: row.status, heartbeat, printer, errors24h, now });
  const checklist: ChecklistRow[] = CHECKS.map(([key, label]) => ({ key, label, done: Boolean(row[key]), status: row[key] ? 'Done' : 'Pending' }));
  const codes: string[] = row.outlet_codes ?? [];
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    gstin: row.gstin,
    status: row.status,
    outletCode: codes[0] ?? '',
    outletCodes: codes,
    ownerEmail: row.owner_email ?? row.invited_email ?? null,
    ownerJoined: Boolean(row.owner_email),
    health,
    healthName: HEALTH_NAMES[health],
    lastHeartbeatAt: heartbeat?.toISOString() ?? null,
    ordersToday: Number(row.orders_today),
    salesTodayPaise: Number(row.sales_today),
    printer,
    errors24h,
    checklist,
    progress: `${checklist.filter((c) => c.done).length} of ${checklist.length} done`,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export const SORTS = ['name', 'heartbeat', 'orders', 'sales', 'errors', 'created'] as const;
export type Sort = (typeof SORTS)[number];

export interface DashboardQuery {
  q?: string;
  status?: string;
  health?: string;
  sort?: string;
  dir?: string;
}

export function checkQuery(q: DashboardQuery) {
  const fields: Record<string, string> = {};
  const query = (q.q ?? '').trim().toLowerCase();
  if (query.length > 100) fields.q = 'Search for up to 100 characters.';
  const status = q.status || 'all';
  if (!['all', 'active', 'suspended'].includes(status)) fields.status = 'Choose All, Active or Suspended.';
  const health = (q.health ?? '').split(',').filter(Boolean);
  if (health.some((h) => !HEALTHS.includes(h as Health))) fields.health = 'Choose health from the list.';
  const sort = (q.sort || 'name') as Sort;
  if (!SORTS.includes(sort)) fields.sort = 'Choose a sort from the list.';
  const dir = q.dir || (sort === 'name' ? 'asc' : 'desc');
  if (!['asc', 'desc'].includes(dir)) fields.dir = 'Choose ascending or descending.';
  if (Object.keys(fields).length) throw invalid(fields);
  return { q: query, status, health: health as Health[], sort, dir: dir as 'asc' | 'desc' };
}

const sortKey: Record<Sort, (r: DashboardRow) => number | string> = {
  name: (r) => r.name.toLowerCase(),
  heartbeat: (r) => (r.lastHeartbeatAt ? Date.parse(r.lastHeartbeatAt) : 0),
  orders: (r) => r.ordersToday,
  sales: (r) => r.salesTodayPaise,
  errors: (r) => r.errors24h,
  created: (r) => Date.parse(r.createdAt),
};

/** All restaurants with live health, filtered and sorted, plus totals over every restaurant. */
export async function dashboard(db: Db, query: DashboardQuery, now: Date) {
  const q = checkQuery(query);
  const all = (await db.query(DASHBOARD, [businessDate(now), now.toISOString()])).rows.map((r) => dashboardRow(r, now));
  const rows = all.filter((r) => {
    if (q.status !== 'all' && r.status !== q.status) return false;
    if (q.health.length && !q.health.includes(r.health)) return false;
    if (q.q) {
      const hay = [r.name, r.gstin, r.ownerEmail ?? '', ...r.outletCodes].join(' ').toLowerCase();
      if (!hay.includes(q.q)) return false;
    }
    return true;
  });
  const key = sortKey[q.sort];
  const sign = q.dir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    if (x < y) return -sign;
    if (x > y) return sign;
    return a.name.localeCompare(b.name);
  });
  const totals = {
    restaurants: all.length,
    liveNow: all.filter((r) => r.health === 'healthy' || r.health === 'attention').length,
    ordersToday: all.reduce((s, r) => s + r.ordersToday, 0),
    salesTodayPaise: all.reduce((s, r) => s + r.salesTodayPaise, 0),
    needAttention: all.filter((r) => r.health === 'attention' || r.health === 'offline').length,
  };
  return { restaurants: rows, totals, query: q };
}

export async function dashboardRowFor(db: Db, id: string, now: Date): Promise<DashboardRow> {
  if (!UUID.test(id)) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  const r = await db.query(`${DASHBOARD} WHERE r.id = $3`, [businessDate(now), now.toISOString(), id]);
  if (!r.rowCount) throw notFound('This restaurant does not exist. Go back to the restaurant list and open it again.');
  return dashboardRow(r.rows[0], now);
}

// ---------- detail ----------

export async function overview(db: Db, id: string, now: Date) {
  const health = await dashboardRowFor(db, id, now);
  const outlets = await db.query(
    `SELECT o.id, o.code, o.name, o.printer_mode, o.printer_ip, o.printer_port, o.printer_tested_at, o.hub_terminal_id,
            greatest(o.last_seen_at, (SELECT max(t.last_seen_at) FROM terminals t WHERE t.outlet_id = o.id AND t.revoked_at IS NULL)) AS heartbeat,
            (SELECT count(*) FROM terminals t WHERE t.outlet_id = o.id AND t.revoked_at IS NULL AND t.kind <> 'phone')::int AS tills,
            (SELECT p.status FROM print_jobs p WHERE p.outlet_id = o.id AND p.status <> 'queued' ORDER BY p.created_at DESC LIMIT 1) AS last_print
       FROM outlets o WHERE o.restaurant_id = $1 ORDER BY o.created_at, o.code`,
    [id],
  );
  const staff = await db.query(
    `SELECT outlet_id, role, active, count(*)::int AS n FROM staff WHERE restaurant_id = $1 AND deleted_at IS NULL GROUP BY 1, 2, 3`,
    [id],
  );
  const invites = await db.query(
    `SELECT id, email, created_at, expires_at, accepted_at FROM invitations WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [id],
  );
  const roles = ['owner', 'manager', 'cashier', 'waiter', 'kitchen'] as const;
  return {
    restaurant: health,
    outlets: outlets.rows.map((o) => {
      const counts = Object.fromEntries(roles.map((role) => [role, 0])) as Record<(typeof roles)[number], number>;
      let inactive = 0;
      for (const s of staff.rows.filter((x) => x.outlet_id === o.id)) {
        if (s.active) counts[s.role as (typeof roles)[number]] += s.n;
        else inactive += s.n;
      }
      return {
        id: o.id,
        code: o.code,
        name: o.name,
        tills: o.tills,
        lastHeartbeatAt: o.heartbeat ? new Date(o.heartbeat).toISOString() : null,
        printer: {
          mode: o.printer_mode as 'virtual' | 'network',
          address: o.printer_mode === 'network' && o.printer_ip ? `${o.printer_ip}:${o.printer_port}` : null,
          state: (o.last_print === 'failed' ? 'failed' : o.last_print === 'printed' || o.printer_tested_at ? 'ok' : 'not_tested') as PrinterState,
        },
        hubConnected: Boolean(o.hub_terminal_id),
        staff: { ...counts, active: roles.reduce((s, r) => s + counts[r], 0), inactive },
      };
    }),
    invites: invites.rows.map((i) => ({
      id: i.id,
      email: i.email,
      createdAt: new Date(i.created_at).toISOString(),
      expiresAt: new Date(i.expires_at).toISOString(),
      state: i.accepted_at ? 'accepted' : new Date(i.expires_at) <= now ? 'expired' : 'pending',
    })),
    notes: await listNotes(db, id),
    activity: await restaurantActivity(db, id),
  };
}

export async function listNotes(db: Db, restaurantId: string) {
  const r = await db.query(
    `SELECT id, author_email, body, created_at FROM admin_notes WHERE restaurant_id = $1 ORDER BY created_at DESC, id LIMIT 100`,
    [restaurantId],
  );
  return r.rows.map((n) => ({ id: n.id as string, author: n.author_email as string, body: n.body as string, at: new Date(n.created_at).toISOString() }));
}

export async function addNote(db: Db, restaurantId: string, body: unknown, actor: AdminActor, now: Date) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text || text.length > 1000) throw invalid({ body: 'Write a note of 1 to 1000 characters.' });
  const rest = await getRestaurant(db, restaurantId);
  await db.query(`INSERT INTO admin_notes(restaurant_id, author_user_id, author_email, body, created_at) VALUES ($1, $2, $3, $4, $5)`, [
    restaurantId, actor.id, actor.email, text, now,
  ]);
  await recordAdminAudit(db, {
    actor, action: 'restaurant.note_added', restaurantId, target: rest.name, summary: `Note added to ${rest.name}.`, at: now,
  });
  return listNotes(db, restaurantId);
}

/** The restaurant's own activity log merged with admin actions about it, newest first. */
export async function restaurantActivity(db: Db, restaurantId: string, limit = 50) {
  const r = await db.query(
    `(SELECT a.id::text, a.created_at, a.action, a.details->>'summary' AS summary, coalesce(s.name || ' (' || s.role || ')', 'Owner account') AS actor, 'restaurant' AS source
        FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_staff_id
       WHERE a.restaurant_id = $1 ORDER BY a.created_at DESC LIMIT $2)
     UNION ALL
     (SELECT id::text, created_at, action, summary, actor_email || ' (TableOS)', 'admin'
        FROM admin_audit_log WHERE target_restaurant_id = $1 ORDER BY created_at DESC LIMIT $2)
     ORDER BY created_at DESC, id LIMIT $2`,
    [restaurantId, limit],
  );
  return r.rows.map((x) => ({
    id: x.id as string,
    at: new Date(x.created_at).toISOString(),
    action: x.action as string,
    summary: (x.summary ?? x.action) as string,
    actor: x.actor as string,
    source: x.source as 'restaurant' | 'admin',
  }));
}

// ---------- status changes ----------

export function checkReason(v: unknown, required: boolean): string {
  const reason = typeof v === 'string' ? v.trim() : '';
  if ((required || reason) && (reason.length < 3 || reason.length > 200)) throw invalid({ reason: 'Enter a reason of 3 to 200 characters.' });
  return reason;
}

export async function changeStatus(db: Db, id: string, status: 'active' | 'suspended', reason: string, actor: AdminActor, now: Date, bulk = false) {
  const before = await getRestaurant(db, id);
  if (before.status === status) return { restaurant: before, changed: false };
  // Archived and deleted restaurants change only through Data (restore), never through suspend/reactivate.
  if (before.status === 'archived' || before.status === 'deleted') return { restaurant: before, changed: false };
  const restaurant = await setStatus(db, id, status);
  const verb = status === 'suspended' ? 'suspended' : 'reactivated';
  await recordAdminAudit(db, {
    actor,
    action: `restaurant.${verb}`,
    restaurantId: id,
    target: restaurant.name,
    summary: `${restaurant.name} ${verb}${reason ? `. Reason: ${reason}` : ''}.`,
    details: { reason: reason || null, bulk },
    at: now,
  });
  return { restaurant, changed: true };
}

export const BULK_MAX = 100;

export async function bulkStatus(db: Db, body: Record<string, unknown>, actor: AdminActor, now: Date) {
  const fields: Record<string, string> = {};
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((x): x is string => typeof x === 'string'))] : [];
  if (!ids.length || ids.length > BULK_MAX || ids.length !== (body.ids as unknown[]).length || ids.some((x) => !UUID.test(x))) {
    fields.ids = `Select 1 to ${BULK_MAX} restaurants.`;
  }
  if (body.action !== 'suspend' && body.action !== 'reactivate') fields.action = 'Choose Suspend or Reactivate.';
  let reason = '';
  try {
    reason = checkReason(body.reason, true);
  } catch {
    fields.reason = 'Enter a reason of 3 to 200 characters.';
  }
  if (Object.keys(fields).length) throw invalid(fields);
  const status = body.action === 'suspend' ? 'suspended' : 'active';
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const id of ids) {
    const out = await changeStatus(db, id, status, reason, actor, now, true);
    (out.changed ? changed : skipped).push(out.restaurant.name);
  }
  const verb = status === 'suspended' ? 'suspended' : 'reactivated';
  const already = status === 'suspended' ? 'already suspended' : 'already active';
  const message = [`${changed.length} ${verb}`, skipped.length ? `${skipped.length} ${already}` : ''].filter(Boolean).join(', ') + '.';
  return { changed, skipped, message };
}

// ---------- view as owner ----------

export async function startViewAs(db: Db, id: string, body: Record<string, unknown>, actor: AdminActor, now: Date) {
  const reason = checkReason(body.reason, true);
  const rest = await getRestaurant(db, id);
  await recordAdminAudit(db, {
    actor,
    action: 'restaurant.viewed_as_owner',
    restaurantId: id,
    target: rest.name,
    summary: `Viewed ${rest.name} as owner (read only). Reason: ${reason}.`,
    details: { reason },
    at: now,
  });
  // The owner sees the visit in their own activity log.
  await recordAudit(db, {
    restaurantId: id,
    outletId: rest.outletId,
    userId: actor.id,
    action: 'support.viewed',
    entity: 'restaurant',
    entityId: id,
    summary: `TableOS support viewed your data (read only). Reason: ${reason}.`,
    details: { by: actor.email },
    at: now,
  });
  return { expiresAt: new Date(now.getTime() + VIEW_MINUTES * 60_000).toISOString() };
}

export async function viewWindowOpen(db: Db, id: string, actor: AdminActor, now: Date) {
  const r = await db.query(
    `SELECT 1 FROM admin_audit_log WHERE actor_user_id = $1 AND target_restaurant_id = $2 AND action = 'restaurant.viewed_as_owner'
        AND created_at > $3::timestamptz - make_interval(mins => $4) AND created_at <= $3::timestamptz`,
    [actor.id, id, now.toISOString(), VIEW_MINUTES],
  );
  return Boolean(r.rowCount);
}

/** What the owner sees on the POS, read through row-level security as that restaurant. */
export async function ownerView(db: Db, id: string, outletCode: string | undefined, actor: AdminActor, now: Date) {
  const rest = await getRestaurant(db, id);
  if (!(await viewWindowOpen(db, id, actor, now))) throw forbidden(VIEW_EXPIRED, 'view_not_started');
  const outlets = (await db.query(`SELECT id, code, name FROM outlets WHERE restaurant_id = $1 ORDER BY created_at, code`, [id])).rows;
  const outlet = outletCode ? outlets.find((o) => o.code === outletCode) : outlets[0];
  if (!outlet) throw notFound('This outlet does not exist. Choose an outlet from the list.');
  const today = businessDate(now);
  const data = await withTenant({ restaurantId: id, outletId: outlet.id }, async (t) => ({
    tables: await listTables(t, outlet.id),
    menu: await readMenu(t, outlet.id),
    staff: (await listStaff(t, outlet.id)).map(({ id: sid, name, role, active }) => ({ id: sid, name, role, active })),
    today: await daySummary(t, outlet.id, today),
    activity: await listAudit(t, outlet.id, { from: istStart(addDays(today, -6)), to: istStart(addDays(today, 1)), limit: 50 }),
  }));
  return {
    restaurant: { id: rest.id, name: rest.name, status: rest.status },
    outlet: { code: outlet.code, name: outlet.name },
    outlets: outlets.map((o) => ({ code: o.code, name: o.name })),
    readOnly: true,
    date: today,
    ...data,
  };
}
