import { Hono } from 'hono';
import { withTenant } from '../../db/tenant.ts';
import { badRequest } from '../../core/errors.ts';
import {
  applyImport, clearOverride, createCategory, createItem, deleteCategory, deleteItem, listCategories, setOverride, setStock, updateCategory, updateItem,
} from '../../services/catalog.ts';
import { readMenu } from '../../services/menu.ts';
import { MAX_BYTES, TOO_LARGE, planImport } from '../../services/menu-import.ts';
import type { AppEnv } from '../app.ts';
import { cloudOnly, operational, posOf, requirePos } from '../middleware/pos.ts';

const body = async (c: { req: { json: () => Promise<unknown> } }) => {
  const b = await c.req.json();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** Menu: everyone with a PIN reads it and marks stock; only the owner changes it. */
export function menuRoutes() {
  const r = new Hono<AppEnv>();
  const read = requirePos('orders.take');
  const manage = requirePos('menu.manage');

  r.get('/menu', read, async (c) => {
    const p = posOf(c);
    // ?all=1 also lists chain items this outlet has switched off (for the owner's menu screen).
    const withHidden = c.req.query('all') === '1';
    return c.json(await withTenant(p, (db) => readMenu(db, p.outletId, { withHidden })));
  });

  r.get('/categories', read, async (c) => {
    const p = posOf(c);
    return c.json({ categories: await withTenant(p, (db) => listCategories(db, p.outletId)) });
  });
  r.post('/categories', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const category = await withTenant(p, (db) => createCategory(db, p, b));
    return c.json({ category, message: `${category.name} added.` }, 201);
  });
  r.patch('/categories/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const category = await withTenant(p, (db) => updateCategory(db, p, c.req.param('id'), b));
    return c.json({ category, message: 'Saved.' });
  });
  r.delete('/categories/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    await withTenant(p, (db) => deleteCategory(db, p.outletId, c.req.param('id')));
    return c.json({ message: 'Category deleted.' });
  });

  r.post('/menu/items', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const item = await withTenant(p, (db) => createItem(db, p, b));
    return c.json({ item, message: `${item.name} added.` }, 201);
  });
  r.patch('/menu/items/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const item = await withTenant(p, (db) => updateItem(db, p, c.req.param('id'), b));
    return c.json({ item, message: 'Saved.' });
  });
  r.delete('/menu/items/:id', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const name = await withTenant(p, (db) => deleteItem(db, p.outletId, c.req.param('id')));
    return c.json({ message: `${name} deleted.` });
  });
  r.patch('/menu/items/:id/stock', requirePos('stock.mark'), operational, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const item = await withTenant(p, (db) => setStock(db, p, c.req.param('id'), b));
    return c.json({ item, message: item.outOfStock ? `${item.name} marked out of stock.` : `${item.name} marked in stock.` });
  });

  // This outlet's own price, GST rate or availability for a chain item.
  r.put('/menu/items/:id/override', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const item = await withTenant(p, (db) => setOverride(db, p, c.req.param('id'), b));
    return c.json({ item, message: item.override?.available === false ? `${item.name} is hidden at this outlet.` : `${item.name} saved for this outlet.` });
  });
  r.delete('/menu/items/:id/override', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const item = await withTenant(p, (db) => clearOverride(db, p, c.req.param('id')));
    return c.json({ item, message: `${item.name} uses the chain price again.` });
  });

  r.post('/menu/import', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const chain = c.req.query('scope') === 'chain';
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > MAX_BYTES) return c.json({ error: { code: 'csv_too_large', message: TOO_LARGE, errors: [TOO_LARGE] } }, 422);
    const text = await c.req.text();
    const plan = planImport(text);
    if (!plan.ok) {
      const n = plan.errors.length;
      const message = plan.tooLarge
        ? TOO_LARGE
        : `${n} ${n === 1 ? 'problem needs' : 'problems need'} fixing. Fix them in your file and import again. Nothing was imported.`;
      return c.json({ error: { code: plan.tooLarge ? 'csv_too_large' : 'invalid_csv', message, errors: plan.errors } }, 422);
    }
    const message = await withTenant(p, (db) => applyImport(db, p, plan, chain));
    return c.json({ message, categories: plan.categories.length, items: plan.items.length });
  });
  return r;
}
