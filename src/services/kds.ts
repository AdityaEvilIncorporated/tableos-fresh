import { PLACE_SQL } from '../shared/place.ts';
import type pg from 'pg';
import { AppError, conflict, invalid, notFound } from '../core/errors.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** Kitchen display screen (docs/v2-spec.md section 5). Runs unchanged on the cloud and on the hub. */

export const KDS_STATUSES = ['new', 'preparing', 'ready', 'served'] as const;
export type KdsStatus = (typeof KDS_STATUSES)[number];

export interface Station {
  code: string;
  name: string;
  lateMinutes: number;
}

/** What an outlet uses until the owner saves its own stations. */
export const DEFAULT_STATIONS: Station[] = [
  { code: 'kitchen', name: 'Kitchen', lateMinutes: 15 },
  { code: 'bar', name: 'Bar', lateMinutes: 15 },
];
export const DEFAULT_LATE_MINUTES = 15;
const CODE = /^[a-z][a-z0-9_]{1,11}$/;
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export const staleTap = (no: number) => `Someone already moved KOT ${no}. The board is up to date.`;
export const UNKNOWN_STATION = 'This station does not exist at this outlet. Choose a station from the list.';
const TICKET_GONE = 'This KOT is no longer on the board. The board is up to date.';

/** The outlet's stations in board order; the defaults when none are saved. */
export async function listStations(db: Db, outletId: string): Promise<Station[]> {
  const r = await db.query(
    `SELECT code, name, late_minutes FROM kitchen_stations WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`,
    [outletId],
  );
  if (!r.rowCount) return DEFAULT_STATIONS.map((s) => ({ ...s }));
  return r.rows.map((x) => ({ code: x.code, name: x.name, lateMinutes: Number(x.late_minutes) }));
}

/** The station a category sends to at this outlet (kitchen when the outlet lacks it). */
export const stationFor = (stations: Station[], code: string | null | undefined) =>
  stations.find((s) => s.code === code) ?? stations.find((s) => s.code === 'kitchen') ?? stations[0];

/** Unsent lines grouped by station, in the outlet's station order. */
export async function pendingByStation(db: Db, orderId: string, stations: Station[]) {
  const r = await db.query(
    `SELECT i.id, c.station FROM order_items i JOIN menu_items m ON m.id = i.item_id JOIN menu_categories c ON c.id = m.category_id
      WHERE i.order_id = $1 AND i.status = 'pending' ORDER BY i.created_at, i.id`,
    [orderId],
  );
  const groups = new Map<string, string[]>();
  for (const row of r.rows) {
    const code = stationFor(stations, row.station).code;
    groups.set(code, [...(groups.get(code) ?? []), row.id]);
  }
  return stations.filter((s) => groups.has(s.code)).map((s) => ({ station: s, lineIds: groups.get(s.code)! }));
}

// ---------- board ----------

export interface BoardTicket {
  id: string;
  kind: 'new' | 'cancel';
  number: number;
  table: string;
  staff: string;
  station: string;
  createdAt: string;
  status: KdsStatus;
  ageSeconds: number;
  late: boolean;
  lateMinutes: number;
  reason: string | null;
  lines: { qty: number; name: string; variant: string | null; addons: string[]; note: string; cancelled: boolean }[];
}

export interface Board {
  station: Station;
  stations: Station[];
  now: string;
  tickets: BoardTicket[];
}

/** Tickets older than this leave the board even when nobody marked them served. */
const BOARD_HOURS = 24;

export async function readBoard(db: Db, outletId: string, stationCode: unknown, now: Date): Promise<Board> {
  const stations = await listStations(db, outletId);
  const code = stationCode === undefined || stationCode === '' ? stations[0].code : stationCode;
  const station = stations.find((s) => s.code === code);
  if (!station) throw notFound(UNKNOWN_STATION);
  const since = new Date(now.getTime() - BOARD_HOURS * 3600_000);
  const k = await db.query(
    `SELECT k.id, k.kind, k.ticket_no, k.created_at, k.kds_status, k.station, ${PLACE_SQL()} AS label, coalesce(s.name, '') AS staff
       FROM kitchen_tickets k JOIN tables t ON t.id = k.table_id JOIN orders o ON o.id = k.order_id LEFT JOIN staff s ON s.id = k.staff_id
      WHERE k.outlet_id = $1 AND k.kds_status <> 'served' AND k.created_at >= $2 AND k.station = $3
      ORDER BY k.created_at, k.ticket_no`,
    [outletId, since, station.code],
  );
  const ids = k.rows.map((x) => x.id as string);
  const lines = ids.length
    ? (
        await db.query(
          `SELECT ticket_id, cancel_ticket_id, qty, name, variant_name, addons_json, note, status, cancel_reason FROM order_items
            WHERE ticket_id = ANY($1::uuid[]) OR cancel_ticket_id = ANY($1::uuid[]) ORDER BY created_at, id`,
          [ids],
        )
      ).rows
    : [];
  const tickets = k.rows.map((x): BoardTicket => {
    const cancel = x.kind === 'cancel';
    const own = lines.filter((l) => (cancel ? l.cancel_ticket_id === x.id : l.ticket_id === x.id));
    const created = new Date(x.created_at);
    const ageSeconds = Math.max(0, Math.floor((now.getTime() - created.getTime()) / 1000));
    const status = x.kds_status as KdsStatus;
    return {
      id: x.id,
      kind: x.kind,
      number: Number(x.ticket_no),
      table: x.label,
      staff: x.staff,
      station: x.station,
      createdAt: created.toISOString(),
      status,
      ageSeconds,
      late: !cancel && (status === 'new' || status === 'preparing') && ageSeconds >= station.lateMinutes * 60,
      lateMinutes: station.lateMinutes,
      reason: cancel ? (own[0]?.cancel_reason ?? null) : null,
      lines: own.map((l) => ({
        qty: Number(l.qty),
        name: l.name,
        variant: l.variant_name ?? null,
        addons: ((typeof l.addons_json === 'string' ? JSON.parse(l.addons_json) : l.addons_json) ?? []).map((a: { name: string }) => a.name),
        note: l.note ?? '',
        cancelled: !cancel && l.status === 'cancelled',
      })),
    };
  });
  return { station, stations, now: now.toISOString(), tickets };
}

/** A cheap fingerprint of one station's board, so the live stream only sends when something changed. */
export async function boardVersion(db: Db, outletId: string, station: string, now: Date) {
  const since = new Date(now.getTime() - BOARD_HOURS * 3600_000);
  const r = await db.query(
    `SELECT count(*) AS n, max(k.created_at) AS a, max(coalesce(k.served_at, k.ready_at, k.preparing_at, k.created_at)) AS b,
            (SELECT count(*) FROM order_items i JOIN kitchen_tickets x ON x.id = i.ticket_id
              WHERE x.outlet_id = $1 AND x.kds_status <> 'served' AND x.station = $3 AND i.status = 'cancelled') AS c,
            (SELECT max(updated_at) FROM kitchen_stations WHERE outlet_id = $1) AS d
       FROM kitchen_tickets k
      WHERE k.outlet_id = $1 AND k.station = $3 AND (k.kds_status <> 'served' OR k.served_at >= $2)`,
    [outletId, since, station],
  );
  const x = r.rows[0];
  const t = (v: unknown) => (v ? new Date(v as string).toISOString() : '');
  return `${x.n}:${t(x.a)}:${t(x.b)}:${x.c}:${t(x.d)}`;
}

// ---------- taps ----------

const NEXT: Record<KdsStatus, KdsStatus | null> = { new: 'preparing', preparing: 'ready', ready: 'served', served: null };
const PREV: Record<KdsStatus, KdsStatus | null> = { new: null, preparing: 'new', ready: 'preparing', served: null };
const STAMP: Record<KdsStatus, string | null> = { new: null, preparing: 'preparing_at', ready: 'ready_at', served: 'served_at' };

/** Move a ticket one step forward (or back with `undo`). `from` is the state the cook saw, so a stale tap is refused. */
export async function moveTicket(db: Db, outletId: string, id: string, body: Record<string, unknown>, now: Date, undo = false) {
  if (!isUuid(id)) throw notFound(TICKET_GONE);
  const r = await db.query(`SELECT id, kind, ticket_no, kds_status FROM kitchen_tickets WHERE id = $1 AND outlet_id = $2 FOR UPDATE`, [id, outletId]);
  if (!r.rowCount) throw notFound(TICKET_GONE);
  const t = r.rows[0];
  const from = body.from;
  if (typeof from !== 'string' || !(KDS_STATUSES as readonly string[]).includes(from)) {
    throw invalid({ from: 'Send the state the ticket showed: new, preparing, ready or served.' });
  }
  if (from !== t.kds_status) throw conflict(staleTap(t.ticket_no), 'kds_stale');
  const current = t.kds_status as KdsStatus;
  // A cancel ticket has one step: the cook taps Got it.
  const to = undo ? PREV[current] : t.kind === 'cancel' ? (current === 'served' ? null : 'served') : NEXT[current];
  if (!to) {
    throw new AppError(409, 'kds_no_step', undo ? `KOT ${t.ticket_no} cannot go back from here.` : `KOT ${t.ticket_no} is already served.`);
  }
  const stamp = STAMP[to];
  // Going back clears the step being undone, so its time is taken again on the next tap.
  const clear = undo ? STAMP[current] : null;
  await db.query(
    `UPDATE kitchen_tickets SET kds_status = $2${stamp && !undo ? `, ${stamp} = $3` : ''}${clear ? `, ${clear} = NULL` : ''} WHERE id = $1`,
    stamp && !undo ? [id, to, now] : [id, to],
  );
  return { id, number: Number(t.ticket_no), status: to, message: messageFor(Number(t.ticket_no), to, t.kind === 'cancel', undo) };
}

function messageFor(no: number, to: KdsStatus, cancel: boolean, undo: boolean) {
  if (cancel) return `Cancel ticket ${no} cleared.`;
  if (undo) return `KOT ${no} moved back to ${to === 'new' ? 'New' : 'Preparing'}.`;
  return { new: `KOT ${no} is new.`, preparing: `KOT ${no} is being prepared.`, ready: `KOT ${no} is ready.`, served: `KOT ${no} served.` }[to];
}

// ---------- settings ----------

export async function stationSettings(db: Db, outletId: string, restaurantId: string) {
  const stations = await listStations(db, outletId);
  const c = await db.query(
    `SELECT id, name, station, outlet_id IS NULL AS chain FROM menu_categories
      WHERE (outlet_id = $1 OR (outlet_id IS NULL AND restaurant_id = $2)) AND deleted_at IS NULL ORDER BY position, name`,
    [outletId, restaurantId],
  );
  return {
    stations,
    categories: c.rows.map((x) => ({ id: x.id, name: x.name, station: stationFor(stations, x.station).code, chain: Boolean(x.chain) })),
  };
}

/** Replace the outlet's stations. Kitchen always stays; categories on a removed station go back to kitchen. */
export async function saveStations(db: Db, t: { restaurantId: string; outletId: string }, body: Record<string, unknown>, now: Date) {
  const list = body.stations;
  if (!Array.isArray(list) || list.length < 1 || list.length > 8) throw invalid({ stations: 'Add from 1 to 8 stations.' });
  const seen = new Set<string>();
  const clean: Station[] = list.map((raw, i) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const code = typeof s.code === 'string' ? s.code.trim().toLowerCase() : '';
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    const late = s.lateMinutes === undefined ? DEFAULT_LATE_MINUTES : s.lateMinutes;
    if (!CODE.test(code)) throw invalid({ [`stations.${i}.code`]: 'Use 2 to 12 small letters or digits, starting with a letter, such as bar or tandoor.' });
    if (seen.has(code)) throw invalid({ [`stations.${i}.code`]: `${code} is listed twice. Keep one.` });
    if (!name || name.length > 30) throw invalid({ [`stations.${i}.name`]: 'Enter a station name of up to 30 characters.' });
    if (typeof late !== 'number' || !Number.isInteger(late) || late < 1 || late > 120) {
      throw invalid({ [`stations.${i}.lateMinutes`]: 'Late after must be a whole number of minutes from 1 to 120.' });
    }
    seen.add(code);
    return { code, name, lateMinutes: late };
  });
  if (!seen.has('kitchen')) throw invalid({ stations: 'Keep the kitchen station. Rename it if you like.' });

  await db.query(`UPDATE kitchen_stations SET deleted_at = $2, updated_at = $2 WHERE outlet_id = $1 AND deleted_at IS NULL`, [t.outletId, now]);
  for (const [i, s] of clean.entries()) {
    const was = await db.query(`SELECT id FROM kitchen_stations WHERE outlet_id = $1 AND code = $2 ORDER BY created_at DESC LIMIT 1`, [t.outletId, s.code]);
    if (was.rowCount) {
      await db.query(`UPDATE kitchen_stations SET name = $2, late_minutes = $3, position = $4, deleted_at = NULL, updated_at = $5 WHERE id = $1`, [
        was.rows[0].id, s.name, s.lateMinutes, i, now,
      ]);
    } else {
      await db.query(
        `INSERT INTO kitchen_stations(restaurant_id, outlet_id, code, name, late_minutes, position, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [t.restaurantId, t.outletId, s.code, s.name, s.lateMinutes, i, now],
      );
    }
  }
  // The outlet's own categories on a removed station go back to the kitchen. Chain categories keep
  // their code (another outlet may have that station); here they fall back to kitchen when sent.
  const moved = await db.query(
    `UPDATE menu_categories SET station = 'kitchen', updated_at = now() WHERE outlet_id = $1 AND deleted_at IS NULL AND NOT (station = ANY($2::text[])) RETURNING id`,
    [t.outletId, [...seen]],
  );
  return { stations: clean, movedCategories: moved.rowCount ?? 0, message: `Stations saved: ${clean.map((s) => s.name).join(', ')}.` };
}

export async function setCategoryStation(db: Db, t: { restaurantId: string; outletId: string }, id: string, body: Record<string, unknown>) {
  if (!isUuid(id)) throw notFound('This category no longer exists. Reload the page.');
  const stations = await listStations(db, t.outletId);
  const code = body.station;
  if (typeof code !== 'string' || !stations.some((s) => s.code === code)) throw invalid({ station: UNKNOWN_STATION });
  const r = await db.query(
    `UPDATE menu_categories SET station = $3, updated_at = now()
      WHERE id = $1 AND deleted_at IS NULL AND (outlet_id = $2 OR (outlet_id IS NULL AND restaurant_id = $4)) RETURNING id, name, station`,
    [id, t.outletId, code, t.restaurantId],
  );
  if (!r.rowCount) throw notFound('This category no longer exists. Reload the page.');
  const name = stations.find((s) => s.code === code)!.name;
  return { category: { id: r.rows[0].id, name: r.rows[0].name, station: code }, message: `${r.rows[0].name} now goes to ${name}.` };
}

/** Each sent line's KOT state, for the waiter's order screen. */
export const KITCHEN_STATE_LABEL: Record<KdsStatus, string> = { new: 'Sent', preparing: 'Preparing', ready: 'Ready', served: 'Served' };
