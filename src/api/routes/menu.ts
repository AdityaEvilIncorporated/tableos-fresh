import { Hono } from 'hono';
import { withTenant } from '../../db/tenant.ts';
import { badRequest } from '../../core/errors.ts';
import {
  applyImport, clearOverride, createCategory, createItem, deleteCategory, deleteItem, listCategories, setOverride, setStock, updateCategory, updateItem,
} from '../../services/catalog.ts';
import { readMenu } from '../../services/menu.ts';
import { MAX_BYTES, TOO_LARGE, planImport } from '../../services/menu-import.ts';
import { Limiter } from '../../core/limiter.ts';
import { XlsxError, readFirstSheet, writeSheet } from '../../core/xlsx.ts';
import { FIELDS, MAX_DRAFT_ROWS, SAMPLE_ROWS, checkRows, rowsToCsv, type DraftRow } from '../../shared/menu-rows.ts';
import { MAX_PHOTO_BYTES, PHOTO_NOT_SET_UP, PHOTO_TYPES, fakeExtractor, photoExtractor } from '../../services/menu-photo.ts';
import type { AppEnv } from '../app.ts';
import { cloudOnly, operational, posOf, requirePos } from '../middleware/pos.ts';
import { assertFeature, guardedInHandler, requireFeature } from '../middleware/features.ts';

const body = async (c: { req: { json: () => Promise<unknown> } }) => {
  const b = await c.req.json();
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw badRequest('Send a JSON object.', 'invalid_json');
  return b as Record<string, unknown>;
};

/** Menu photo reads per restaurant: 20 an hour (each one is a paid call). */
const photoLimit = new Limiter(20, 3600_000);
export const resetPhotoLimit = () => photoLimit.clear();

const toRows = (v: unknown): DraftRow[] => {
  if (!Array.isArray(v)) throw badRequest('Send rows as a list.', 'invalid_rows');
  if (v.length > MAX_DRAFT_ROWS) throw badRequest(TOO_LARGE, 'csv_too_large');
  return v.map((r) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    return Object.fromEntries(FIELDS.map((f) => [f, typeof o[f] === 'string' || typeof o[f] === 'number' ? String(o[f]).slice(0, 200) : ''])) as unknown as DraftRow;
  });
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
  guardedInHandler('out_of_stock_flag');
  r.patch('/menu/items/:id/stock', requirePos('stock.mark'), operational, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    // Marking back in stock always works, so nothing stays stuck out of stock after a switch-off.
    if (b.outOfStock === true) await assertFeature(c, 'out_of_stock_flag');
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

  // ---------- fast menu import (docs/onboarding-plan.md 7.3) ----------
  const fakeExtract = (c: { req: { header: (n: string) => string | undefined } }) =>
    process.env.NODE_ENV !== 'production' && c.req.header('x-tableos-fake-extract') === '1';

  r.get('/menu/import/options', manage, (c) => c.json({ photo: Boolean(photoExtractor()) || fakeExtract(c), photoNote: PHOTO_NOT_SET_UP }));

  r.get('/menu/import/sample.csv', manage, (c) => {
    c.header('content-type', 'text/csv; charset=utf-8');
    c.header('content-disposition', 'attachment; filename="tableos-menu-sample.csv"');
    return c.body(rowsToCsv(SAMPLE_ROWS));
  });
  r.get('/menu/import/sample.xlsx', manage, (c) => {
    c.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    c.header('content-disposition', 'attachment; filename="tableos-menu-sample.xlsx"');
    const rows = [[...FIELDS], ...SAMPLE_ROWS.map((x) => FIELDS.map((f) => x[f]))];
    return c.body(new Uint8Array(writeSheet('Menu', rows)));
  });

  /** An Excel file's first sheet as cells; the browser maps columns and checks rows. */
  r.post('/menu/import/xlsx', manage, cloudOnly, async (c) => {
    const buf = Buffer.from(await c.req.arrayBuffer());
    if (buf.length > MAX_BYTES) return c.json({ error: { code: 'csv_too_large', message: TOO_LARGE } }, 422);
    try {
      const cells = readFirstSheet(buf, MAX_DRAFT_ROWS + 2);
      if (cells.length > MAX_DRAFT_ROWS + 1) return c.json({ error: { code: 'csv_too_large', message: TOO_LARGE } }, 422);
      return c.json({ cells });
    } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message, 'invalid_xlsx');
      throw badRequest('This Excel file could not be read. Save it again as .xlsx or .csv.', 'invalid_xlsx');
    }
  });

  /** A photo or PDF of the menu read into draft rows. Always ends on the review screen. */
  r.post('/menu/import/photo', manage, requireFeature('photo_menu_import'), cloudOnly, async (c) => {
    const p = posOf(c);
    const extract = fakeExtract(c) ? fakeExtractor : photoExtractor();
    if (!extract) return c.json({ error: { code: 'photo_not_set_up', message: PHOTO_NOT_SET_UP } }, 503);
    const type = PHOTO_TYPES[(c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()];
    if (!type) throw badRequest('Send a photo (JPG, PNG or WebP) or a PDF of the menu.', 'invalid_photo');
    const buf = Buffer.from(await c.req.arrayBuffer());
    if (!buf.length) throw badRequest('The file is empty.', 'invalid_photo');
    if (buf.length > MAX_PHOTO_BYTES) return c.json({ error: { code: 'photo_too_large', message: 'The file is too large. Send a photo or PDF under 10 MB.' } }, 413);
    if (photoLimit.blocked(p.restaurantId)) {
      return c.json({ error: { code: 'too_many_photos', message: 'Too many menu photos this hour. Wait a while, or paste or upload a file instead.' } }, 429);
    }
    photoLimit.hit(p.restaurantId);
    let rows: DraftRow[];
    try {
      rows = await extract(buf, type);
    } catch {
      return c.json({ error: { code: 'photo_failed', message: 'The menu could not be read from this file. Try a clearer photo, or paste or upload a file instead.' } }, 502);
    }
    const checked = checkRows(rows.slice(0, MAX_DRAFT_ROWS));
    return c.json({ source: 'photo', ...checked });
  });

  /** Save reviewed rows: checked again here, then the usual all-or-nothing import. */
  r.post('/menu/import/rows', manage, cloudOnly, async (c) => {
    const p = posOf(c);
    const b = await body(c);
    const chain = b.scope === 'chain';
    const checked = checkRows(toRows(b.rows));
    if (!checked.rows.length) throw badRequest('There are no rows to save.', 'no_rows');
    if (b.source === 'photo' && b.checked !== true) {
      return c.json({ error: { code: 'not_checked', message: 'These items were read from a photo. Tick "I checked every row" before saving.' } }, 422);
    }
    if (checked.errors) {
      const n = checked.errors;
      return c.json({ error: { code: 'rows_need_fixing', message: `${n} ${n === 1 ? 'row needs' : 'rows need'} fixing. Nothing was saved.`, rows: checked.rows } }, 422);
    }
    const plan = planImport(rowsToCsv(checked.rows));
    if (!plan.ok) {
      return c.json({ error: { code: 'rows_need_fixing', message: 'Some rows need fixing. Nothing was saved.', errors: plan.errors } }, 422);
    }
    const message = await withTenant(p, (db) => applyImport(db, p, plan, chain));
    return c.json({ message, categories: plan.categories.length, items: plan.items.length });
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
