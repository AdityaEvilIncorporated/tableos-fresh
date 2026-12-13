import { Hono } from 'hono';
import { badRequest } from '../../core/errors.ts';
import { withTenant } from '../../db/tenant.ts';
import { bulkTables } from '../../services/bulk-setup.ts';
import { createTable, deleteTable, listTables, updateTable } from '../../services/tables.ts';
import type { AppEnv } from '../app.ts';
import { cloudOnly, posOf, requirePos } from '../middleware/pos.ts';

const body = async (c: { req: { json: () => Promise<unknown> } }) => {
  const b = await c.req.json();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** Tables: everyone sees them with status; only the owner adds, renames or deletes. */
export function tableRoutes() {
  const r = new Hono<AppEnv>();
  const manage = requirePos('tables.manage');
  r.get('/tables', requirePos('orders.take'), async (c) => {
    const p = posOf(c);
    return c.json({ tables: await withTenant(p, (db) => listTables(db, p.outletId)) });
  });
  r.post('/tables', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const table = await withTenant(p, (db) => createTable(db, p, b));
    return c.json({ table, message: `Table ${table.label} added.` }, 201);
  });
  /** Many tables at once from ranges like "T1-T20, F1, P1-P4" (all or none). */
  r.post('/tables/bulk', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const out = await withTenant(p, (db) => bulkTables(db, p, b));
    return c.json(out, 201);
  });
  r.patch('/tables/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const table = await withTenant(p, (db) => updateTable(db, p.outletId, c.req.param('id'), b));
    return c.json({ table, message: 'Saved.' });
  });
  r.delete('/tables/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const table = await withTenant(p, (db) => deleteTable(db, p.outletId, c.req.param('id')));
    return c.json({ message: `Table ${table.label} deleted.` });
  });
  return r;
}
