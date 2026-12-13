import { Hono } from 'hono';
import { withTenant } from '../../db/tenant.ts';
import {
  jobBytes, listJobs, printBill, printerSettings, reprintJob, reprintTicket, retryJob, savePrinterSettings, testPrint,
} from '../../services/printing.ts';
import type { AppEnv } from '../app.ts';
import { requirePos } from '../middleware/pos.ts';
import { body } from './bills.ts';
import { scope } from './orders.ts';
import { assertFeature, guardedInHandler, requireFeature } from '../middleware/features.ts';

/** Print jobs (KOTs, bills, test prints), retry and reprint, and the outlet's printer settings. */
export function printRoutes() {
  const r = new Hono<AppEnv>();
  const staff = requirePos('orders.take');
  const manage = requirePos('printer.manage');
  guardedInHandler('network_printer');

  r.get('/print-jobs', staff, async (c) => {
    const s = scope(c);
    const status = c.req.query('status') || undefined;
    return c.json({ jobs: await withTenant(s, (db) => listJobs(db, s.outletId, { status })) });
  });
  r.get('/print-jobs/:id/escpos', staff, async (c) => {
    const s = scope(c);
    const bytes = await withTenant(s, (db) => jobBytes(db, c.req.param('id')));
    return c.body(bytes, 200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${c.req.param('id')}.bin"` });
  });
  r.post('/print-jobs/:id/retry', staff, async (c) => {
    const s = scope(c);
    const job = await withTenant(s, (db) => retryJob(db, s, c.req.param('id')));
    return c.json({ job, message: job.status === 'printed' ? 'Printed' : job.error });
  });
  r.post('/print-jobs/:id/reprint', staff, async (c) => {
    const s = scope(c);
    const job = await withTenant(s, (db) => reprintJob(db, s, c.req.param('id')));
    return c.json({ job, message: 'Reprint sent' }, 201);
  });
  r.post('/bills/:id/reprint', staff, requireFeature('printed_bill'), async (c) => {
    const s = scope(c);
    const job = await withTenant(s, (db) => printBill(db, s, c.req.param('id'), { reprint: true }));
    return c.json({ job, message: 'Reprint sent' }, 201);
  });
  r.post('/kitchen-tickets/:id/reprint', staff, requireFeature('printed_kitchen_ticket'), async (c) => {
    const s = scope(c);
    const job = await withTenant(s, (db) => reprintTicket(db, s, c.req.param('id')));
    return c.json({ job, message: 'Reprint sent' }, 201);
  });

  r.get('/settings/printer', staff, async (c) => {
    const s = scope(c);
    return c.json(await withTenant(s, (db) => printerSettings(db, s.outletId)));
  });
  r.put('/settings/printer', manage, async (c) => {
    const s = scope(c);
    const b = await body(c);
    if (b.mode === 'network') await assertFeature(c, 'network_printer');
    const settings = await withTenant(s, (db) => savePrinterSettings(db, s.outletId, b));
    return c.json({ ...settings, message: 'Printer settings saved' });
  });
  r.post('/settings/printer/test', manage, async (c) => {
    const s = scope(c);
    const job = await withTenant(s, (db) => testPrint(db, s));
    return c.json({ job, message: job.status === 'printed' ? 'Test print sent' : job.error }, 201);
  });
  return r;
}
