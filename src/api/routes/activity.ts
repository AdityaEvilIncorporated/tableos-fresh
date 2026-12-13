import { Hono } from 'hono';
import { businessDate } from '../../core/clock.ts';
import { invalid } from '../../core/errors.ts';
import { withTenant } from '../../db/tenant.ts';
import { listAudit } from '../../services/audit.ts';
import { parseRange } from '../../services/reports.ts';
import { addDays, daySummary, istStart, outOfStock } from '../../services/summary.ts';
import type { AppEnv } from '../app.ts';
import { requirePos } from '../middleware/pos.ts';
import { scope } from './orders.ts';
import { requireFeature } from '../middleware/features.ts';

/** Activity log, out-of-stock alerts and the owner's day summary. */
export function activityRoutes() {
  const r = new Hono<AppEnv>();

  /** Who did what, newest first, over business dates from..to (default today). Owner and manager. */
  r.get('/activity', requirePos('reports.view'), async (c) => {
    const s = scope(c);
    const { from, to } = parseRange({ from: c.req.query('from'), to: c.req.query('to') }, s.now);
    const action = c.req.query('action') || undefined;
    const limitQ = c.req.query('limit');
    const limit = limitQ === undefined ? undefined : Number(limitQ);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw invalid({ limit: 'Enter a whole number of entries, 1 or more.' });
    c.header('cache-control', 'no-store');
    const entries = await withTenant(s, (db) => listAudit(db, s.outletId, { from: istStart(from), to: istStart(addDays(to, 1)), action, limit }));
    return c.json({ from, to, entries });
  });

  /** Items nobody can order right now. Every signed-in staff member sees them (they mark stock too). */
  r.get('/stock/alerts', requirePos('orders.take'), requireFeature('out_of_stock_flag'), async (c) => {
    const s = scope(c);
    c.header('cache-control', 'no-store');
    const items = await withTenant(s, (db) => outOfStock(db, s.outletId));
    const n = items.length;
    return c.json({
      items,
      count: n,
      message: n ? `${n} item${n === 1 ? ' is' : 's are'} out of stock: ${items.map((i) => i.name).join(', ')}.` : 'Everything on the menu is in stock.',
    });
  });

  /** One business day for the owner: sales against last week, leaks and loose ends. */
  r.get('/reports/summary', requirePos('reports.view'), requireFeature('daily_sales_summary'), async (c) => {
    const s = scope(c);
    const date = c.req.query('date') || businessDate(s.now);
    parseRange({ from: date, to: date }, s.now);
    c.header('cache-control', 'no-store');
    return c.json(await withTenant(s, (db) => daySummary(db, s.outletId, date)));
  });

  return r;
}
