import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { AppError, badRequest } from '../../core/errors.ts';
import { Limiter } from '../../core/limiter.ts';
import { withTenant } from '../../db/tenant.ts';
import { boardVersion, moveTicket, readBoard, saveStations, setCategoryStation, stationSettings } from '../../services/kds.ts';
import type { AppEnv } from '../app.ts';
import { cloudOnly, operational, posOf, requirePos } from '../middleware/pos.ts';
import { requireFeature } from '../middleware/features.ts';

const body = async (c: Context) => {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let b: unknown;
  try {
    b = JSON.parse(text);
  } catch {
    throw badRequest('The request body is not valid JSON. Fix it and send again.', 'invalid_json');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** 120 ticket taps a minute per staff member (a busy pass is far below this). */
export const kdsTaps = new Limiter(120, 60_000);
export const KDS_TAPS_LIMIT = 'Too many taps in a minute. Wait a moment, then tap again.';
/** Open live connections per outlet. */
export const MAX_STREAMS_PER_OUTLET = 20;
export const TOO_MANY_SCREENS = 'Too many kitchen screens are open for this outlet. Close one, then reload.';
const openStreams = new Map<string, number>();

export const STREAM_CHECK_MS = 1000;
const PING_MS = 15_000;

/** Kitchen display screen: board, live stream, taps and station settings (docs/v2-spec.md 5.2). */
export function kdsRoutes() {
  const r = new Hono<AppEnv>();
  const use = requirePos('kds.use');
  const manage = requirePos('menu.manage');
  const tenant = (c: Context<AppEnv>) => {
    const p = posOf(c);
    return { restaurantId: p.restaurantId, outletId: p.outletId };
  };

  r.get('/kds/board', use, requireFeature('kitchen_screen_and_stations'), async (c) => {
    const t = tenant(c);
    return c.json(await withTenant(t, (db) => readBoard(db, t.outletId, c.req.query('station'), c.get('clock').now())));
  });

  r.get('/kds/stream', use, requireFeature('kitchen_screen_and_stations'), async (c) => {
    const t = tenant(c);
    const clock = c.get('clock');
    // Check the station first, so a wrong one is a plain 404 rather than a broken stream.
    const first = await withTenant(t, (db) => readBoard(db, t.outletId, c.req.query('station'), clock.now()));
    const open = openStreams.get(t.outletId) ?? 0;
    if (open >= MAX_STREAMS_PER_OUTLET) throw new AppError(429, 'too_many_screens', TOO_MANY_SCREENS);
    openStreams.set(t.outletId, open + 1);
    const station = first.station.code;
    c.header('cache-control', 'no-store');
    c.header('x-accel-buffering', 'no');
    return streamSSE(
      c,
      async (stream) => {
        let closed = false;
        stream.onAbort(() => {
          closed = true;
        });
        try {
          let version = await withTenant(t, (db) => boardVersion(db, t.outletId, station, clock.now()));
          await stream.writeSSE({ event: 'board', data: JSON.stringify(first) });
          let lastPing = Date.now();
          let lastSent = Date.now();
          while (!closed && !stream.aborted) {
            await stream.sleep(STREAM_CHECK_MS);
            if (closed || stream.aborted) break;
            const v = await withTenant(t, (db) => boardVersion(db, t.outletId, station, clock.now()));
            // Late flags change with time alone, so the board is also sent once a minute.
            if (v !== version || Date.now() - lastSent >= 60_000) {
              version = v;
              lastSent = Date.now();
              const board = await withTenant(t, (db) => readBoard(db, t.outletId, station, clock.now()));
              await stream.writeSSE({ event: 'board', data: JSON.stringify(board) });
            } else if (Date.now() - lastPing >= PING_MS) {
              lastPing = Date.now();
              await stream.write(': ping\n\n');
            }
          }
        } finally {
          openStreams.set(t.outletId, Math.max(0, (openStreams.get(t.outletId) ?? 1) - 1));
        }
      },
      async () => {
        // A failed read ends this stream; the screen reconnects and shows "Reconnecting…" meanwhile.
      },
    );
  });

  const tap = (undo: boolean) => async (c: Context<AppEnv>) => {
    const p = posOf(c);
    if (kdsTaps.blocked(p.staff.id)) throw new AppError(429, 'too_many_requests', KDS_TAPS_LIMIT);
    kdsTaps.hit(p.staff.id);
    const b = await body(c);
    const t = tenant(c);
    return c.json(await withTenant(t, (db) => moveTicket(db, t.outletId, c.req.param('id')!, b, c.get('clock').now(), undo)));
  };
  r.post('/kds/tickets/:id/advance', use, operational, tap(false));
  r.post('/kds/tickets/:id/undo', use, operational, tap(true));

  r.get('/kds/stations', requirePos(), async (c) => {
    const t = tenant(c);
    return c.json(await withTenant(t, (db) => stationSettings(db, t.outletId, t.restaurantId)));
  });
  r.put('/kds/stations', manage, requireFeature('kitchen_screen_and_stations'), cloudOnly, async (c) => {
    const t = tenant(c);
    const b = await body(c);
    return c.json(await withTenant(t, (db) => saveStations(db, t, b, c.get('clock').now())));
  });
  r.put('/kds/categories/:id/station', manage, requireFeature('kitchen_screen_and_stations'), cloudOnly, async (c) => {
    const t = tenant(c);
    const b = await body(c);
    return c.json(await withTenant(t, (db) => setCategoryStation(db, t, c.req.param('id'), b)));
  });
  return r;
}
