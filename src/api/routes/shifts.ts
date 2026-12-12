import { Hono } from 'hono';
import { queueDaySummary } from '../../services/summary-mail.ts';
import { withTenant } from '../../db/tenant.ts';
import { dailyReport, parseRange } from '../../services/reports.ts';
import { closeShift, currentShift, openShift, recentShifts } from '../../services/shifts.ts';
import type { AppEnv } from '../app.ts';
import { operational, requirePos } from '../middleware/pos.ts';
import { body } from './bills.ts';
import { scope } from './orders.ts';

/** Cash shifts and the sales reports. */
export function shiftRoutes() {
  const r = new Hono<AppEnv>();
  const shift = requirePos('shift.manage');

  r.get('/shifts/current', shift, async (c) => {
    const s = scope(c);
    return c.json(await withTenant(s, async (db) => ({ shift: await currentShift(db, s.outletId), recent: await recentShifts(db, s.outletId) })));
  });
  r.post('/shifts/open', shift, operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    const out = await withTenant(s, (db) => openShift(db, s, b));
    return c.json({ shift: out, message: 'Shift opened' }, 201);
  });
  r.post('/shifts/close', shift, operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    const out = await withTenant(s, (db) => closeShift(db, s, b));
    await queueDaySummary(s.outletId, out.businessDate);
    return c.json({ shift: out, message: 'Shift closed' });
  });
  r.get('/reports/daily', requirePos('reports.view'), async (c) => {
    const s = scope(c);
    const { from, to } = parseRange({ from: c.req.query('from'), to: c.req.query('to') }, s.now);
    c.header('cache-control', 'no-store');
    return c.json(await withTenant(s, (db) => dailyReport(db, s.outletId, from, to)));
  });
  return r;
}
