import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { GST_RATES, type ImportPlan, type PlannedItem, type PlannedPrice } from './menu-import.ts';

type Db = Pick<pg.PoolClient, 'query'>;
export interface Scope {
  restaurantId: string;
  outletId: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const isPaise = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e9;

// ---------- categories ----------

export interface CategoryView {
  id: string;
  name: string;
  displayOrder: number;
}

export async function listCategories(db: Db, outletId: string): Promise<CategoryView[]> {
  const r = await db.query(
    `SELECT id, name, position FROM menu_categories WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, lower(name)`,
    [outletId],
  );
  return r.rows.map((c) => ({ id: c.id, name: c.name, displayOrder: c.position }));
}

function categoryInput(body: Record<string, unknown>, partial: boolean) {
  const fields: Record<string, string> = {};
  const out: { name?: string; displayOrder?: number } = {};
  if (!partial || body.name !== undefined) {
    const name = str(body.name);
    if (!name || name.length > 40) fields.name = 'Enter a category name of up to 40 characters.';
    else out.name = name;
  }
  if (body.displayOrder !== undefined) {
    const n = body.displayOrder;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 9999) fields.displayOrder = 'Display order must be a whole number from 0 to 9999.';
    else out.displayOrder = n;
  }
  if (Object.keys(fields).length) throw invalid(fields);
  return out;
}

async function assertCategoryNameFree(db: Db, outletId: string, name: string, exceptId?: string) {
  const r = await db.query(
    `SELECT name FROM menu_categories WHERE outlet_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2) AND id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')`,
    [outletId, name, exceptId ?? null],
  );
  if (r.rowCount) throw conflict(`A category named ${r.rows[0].name} already exists.`, 'category_exists');
}

export async function createCategory(db: Db, s: Scope, body: Record<string, unknown>): Promise<CategoryView> {
  const input = categoryInput(body, false);
  await assertCategoryNameFree(db, s.outletId, input.name!);
  const pos =
    input.displayOrder ??
    (await db.query(`SELECT coalesce(max(position), 0) + 1 AS p FROM menu_categories WHERE outlet_id = $1 AND deleted_at IS NULL`, [s.outletId])).rows[0].p;
  const r = await db.query(
    `INSERT INTO menu_categories(restaurant_id, outlet_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id, name, position`,
    [s.restaurantId, s.outletId, input.name, pos],
  );
  return { id: r.rows[0].id, name: r.rows[0].name, displayOrder: r.rows[0].position };
}

export async function updateCategory(db: Db, outletId: string, id: string, body: Record<string, unknown>): Promise<CategoryView> {
  const input = categoryInput(body, true);
  if (input.name) await assertCategoryNameFree(db, outletId, input.name, id);
  const r = await db.query(
    `UPDATE menu_categories SET name = coalesce($3, name), position = coalesce($4, position), updated_at = now()
      WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL RETURNING id, name, position`,
    [id, outletId, input.name ?? null, input.displayOrder ?? null],
  );
  if (!r.rowCount) throw notFound('This category no longer exists. Reload the menu and try again.');
  return { id: r.rows[0].id, name: r.rows[0].name, displayOrder: r.rows[0].position };
}

export async function deleteCategory(db: Db, outletId: string, id: string) {
  const c = await db.query(`SELECT name FROM menu_categories WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL`, [id, outletId]);
  if (!c.rowCount) throw notFound('This category no longer exists. Reload the menu and try again.');
  const n = await db.query(`SELECT 1 FROM menu_items WHERE category_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
  if (n.rowCount) throw conflict(`${c.rows[0].name} still has items. Move or delete them first.`, 'category_not_empty');
  await db.query(`UPDATE menu_categories SET deleted_at = now(), updated_at = now() WHERE id = $1`, [id]);
}

// ---------- items ----------

function priceList(v: unknown, what: 'variant' | 'add-on', fields: Record<string, string>, key: string): PlannedPrice[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    fields[key] = `Give ${what}s as a list.`;
    return [];
  }
  const out: PlannedPrice[] = [];
  for (const x of v) {
    const name = str((x as Record<string, unknown>)?.name);
    const price = (x as Record<string, unknown>)?.pricePaise;
    if (!name || name.length > 60 || !isPaise(price)) {
      fields[key] = `Each ${what} needs a name and a price.`;
      return [];
    }
    if (out.some((o) => o.name.toLowerCase() === name.toLowerCase())) {
      fields[key] = `There are two ${what}s named ${name}.`;
      return [];
    }
    out.push({ name, pricePaise: price });
  }
  return out;
}

interface ItemInput {
  name?: string;
  categoryId?: string;
  pricePaise?: number;
  gstRate?: number;
  description?: string;
  variants?: PlannedPrice[];
  addons?: PlannedPrice[];
}

function itemInput(body: Record<string, unknown>, partial: boolean): ItemInput {
  const fields: Record<string, string> = {};
  const out: ItemInput = {};
  const has = (k: string) => !partial || body[k] !== undefined;
  if (has('name')) {
    const name = str(body.name);
    if (!name || name.length > 60) fields.name = 'Enter an item name of up to 60 characters.';
    else out.name = name;
  }
  if (has('categoryId')) {
    if (typeof body.categoryId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.categoryId)) fields.categoryId = 'Choose a category.';
    else out.categoryId = body.categoryId;
  }
  if (body.variants !== undefined) out.variants = priceList(body.variants, 'variant', fields, 'variants');
  if (body.addons !== undefined) out.addons = priceList(body.addons, 'add-on', fields, 'addons');
  if (body.pricePaise !== undefined || (!partial && !out.variants?.length)) {
    if (!isPaise(body.pricePaise)) fields.pricePaise = 'Enter a price like 250 or 250.50.';
    else out.pricePaise = body.pricePaise;
  }
  if (has('gstRate')) {
    if (typeof body.gstRate !== 'number' || !GST_RATES.includes(body.gstRate)) fields.gstRate = 'GST rate must be 0, 5, 12 or 18.';
    else out.gstRate = body.gstRate;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 200) fields.description = 'Use at most 200 characters.';
    else out.description = body.description.trim();
  }
  if (Object.keys(fields).length) throw invalid(fields);
  if (out.variants?.length && out.pricePaise === undefined) out.pricePaise = Math.min(...out.variants.map((v) => v.pricePaise));
  return out;
}

async function assertCategory(db: Db, outletId: string, categoryId: string) {
  const r = await db.query(`SELECT name FROM menu_categories WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL`, [categoryId, outletId]);
  if (!r.rowCount) throw invalid({ categoryId: 'Choose a category.' });
  return r.rows[0].name as string;
}

async function assertItemNameFree(db: Db, categoryId: string, name: string, exceptId?: string) {
  const r = await db.query(
    `SELECT i.name, c.name AS category FROM menu_items i JOIN menu_categories c ON c.id = i.category_id
      WHERE i.category_id = $1 AND i.deleted_at IS NULL AND lower(i.name) = lower($2)
        AND i.id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')`,
    [categoryId, name, exceptId ?? null],
  );
  if (r.rowCount) throw conflict(`${r.rows[0].name} already exists in ${r.rows[0].category}.`, 'item_exists');
}

/** Make an item's variants or add-ons match the list: keep ids by name, soft-delete the rest. */
async function syncPrices(db: Db, table: 'item_variants' | 'item_addons', s: Scope, itemId: string, list: PlannedPrice[]) {
  const cur = await db.query(`SELECT id, name FROM ${table} WHERE item_id = $1 AND deleted_at IS NULL`, [itemId]);
  const byName = new Map(cur.rows.map((r) => [String(r.name).toLowerCase(), r.id as string]));
  const keep = new Set<string>();
  for (const [i, p] of list.entries()) {
    const id = byName.get(p.name.toLowerCase());
    if (id) {
      keep.add(id);
      await db.query(`UPDATE ${table} SET name = $2, price_paise = $3, position = $4, updated_at = now() WHERE id = $1`, [id, p.name, p.pricePaise, i]);
    } else {
      await db.query(
        `INSERT INTO ${table}(restaurant_id, outlet_id, item_id, name, price_paise, position) VALUES ($1, $2, $3, $4, $5, $6)`,
        [s.restaurantId, s.outletId, itemId, p.name, p.pricePaise, i],
      );
    }
  }
  const gone = cur.rows.map((r) => r.id as string).filter((id) => !keep.has(id));
  if (gone.length) await db.query(`UPDATE ${table} SET deleted_at = now(), updated_at = now() WHERE id = ANY($1::uuid[])`, [gone]);
}

export async function createItem(db: Db, s: Scope, body: Record<string, unknown>) {
  const input = itemInput(body, false);
  await assertCategory(db, s.outletId, input.categoryId!);
  await assertItemNameFree(db, input.categoryId!, input.name!);
  const r = await db.query(
    `INSERT INTO menu_items(restaurant_id, outlet_id, category_id, name, description, price_paise, gst_rate, position)
     VALUES ($1, $2, $3, $4, $5, $6, $7,
       (SELECT coalesce(max(position), 0) + 1 FROM menu_items WHERE category_id = $3 AND deleted_at IS NULL))
     RETURNING id`,
    [s.restaurantId, s.outletId, input.categoryId, input.name, input.description ?? '', input.pricePaise, input.gstRate],
  );
  const id = r.rows[0].id as string;
  await syncPrices(db, 'item_variants', s, id, input.variants ?? []);
  await syncPrices(db, 'item_addons', s, id, input.addons ?? []);
  return getItem(db, s.outletId, id);
}

export async function updateItem(db: Db, s: Scope, id: string, body: Record<string, unknown>) {
  const cur = await db.query(`SELECT name, category_id FROM menu_items WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL`, [id, s.outletId]);
  if (!cur.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  const input = itemInput(body, true);
  const categoryId = input.categoryId ?? cur.rows[0].category_id;
  if (input.categoryId) await assertCategory(db, s.outletId, input.categoryId);
  if (input.name || input.categoryId) await assertItemNameFree(db, categoryId, input.name ?? cur.rows[0].name, id);
  await db.query(
    `UPDATE menu_items SET name = coalesce($3, name), category_id = $4, description = coalesce($5, description),
            price_paise = coalesce($6, price_paise), gst_rate = coalesce($7, gst_rate), updated_at = now()
      WHERE id = $1 AND outlet_id = $2`,
    [id, s.outletId, input.name ?? null, categoryId, input.description ?? null, input.pricePaise ?? null, input.gstRate ?? null],
  );
  if (input.variants) await syncPrices(db, 'item_variants', s, id, input.variants);
  if (input.addons) await syncPrices(db, 'item_addons', s, id, input.addons);
  return getItem(db, s.outletId, id);
}

export async function deleteItem(db: Db, outletId: string, id: string) {
  const r = await db.query(
    `UPDATE menu_items SET deleted_at = now(), updated_at = now() WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL RETURNING name`,
    [id, outletId],
  );
  if (!r.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  return r.rows[0].name as string;
}

export async function setStock(db: Db, outletId: string, id: string, body: Record<string, unknown>) {
  if (typeof body.outOfStock !== 'boolean') throw invalid({ outOfStock: 'Say whether the item is out of stock.' });
  const r = await db.query(
    `UPDATE menu_items SET out_of_stock = $3, updated_at = now() WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL RETURNING name`,
    [id, outletId, body.outOfStock],
  );
  if (!r.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  return getItem(db, outletId, id);
}

export async function getItem(db: Db, outletId: string, id: string) {
  const r = await db.query(
    `SELECT id, category_id, name, description, price_paise, gst_rate, out_of_stock FROM menu_items WHERE id = $1 AND outlet_id = $2`,
    [id, outletId],
  );
  if (!r.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  const i = r.rows[0];
  const v = await db.query(`SELECT id, name, price_paise FROM item_variants WHERE item_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [id]);
  const a = await db.query(`SELECT id, name, price_paise FROM item_addons WHERE item_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [id]);
  return {
    id: i.id as string,
    categoryId: i.category_id as string,
    name: i.name as string,
    description: i.description as string,
    pricePaise: Number(i.price_paise),
    gstRate: i.gst_rate as number,
    outOfStock: i.out_of_stock as boolean,
    variants: v.rows.map((x) => ({ id: x.id as string, name: x.name as string, pricePaise: Number(x.price_paise) })),
    addons: a.rows.map((x) => ({ id: x.id as string, name: x.name as string, pricePaise: Number(x.price_paise) })),
  };
}

// ---------- CSV import ----------

/** Apply a checked import plan. Existing items (same category and name, any case) keep their stock flag. */
export async function applyImport(db: Db, s: Scope, plan: Extract<ImportPlan, { ok: true }>) {
  const cats = new Map((await listCategories(db, s.outletId)).map((c) => [c.name.toLowerCase(), c.id]));
  for (const name of plan.categories) {
    if (!cats.has(name.toLowerCase())) cats.set(name.toLowerCase(), (await createCategory(db, s, { name })).id);
  }
  for (const it of plan.items) await upsertItem(db, s, cats.get(it.category.toLowerCase())!, it);
  return `Menu imported: ${plan.categories.length} categories, ${plan.items.length} items.`;
}

async function upsertItem(db: Db, s: Scope, categoryId: string, it: PlannedItem) {
  const cur = await db.query(
    `SELECT id FROM menu_items WHERE category_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2)`,
    [categoryId, it.name],
  );
  let id: string;
  if (cur.rowCount) {
    id = cur.rows[0].id;
    await db.query(`UPDATE menu_items SET price_paise = $2, gst_rate = $3, updated_at = now() WHERE id = $1`, [id, it.pricePaise, it.gstRate]);
  } else {
    id = (
      await db.query(
        `INSERT INTO menu_items(restaurant_id, outlet_id, category_id, name, price_paise, gst_rate, position)
         VALUES ($1, $2, $3, $4, $5, $6, (SELECT coalesce(max(position), 0) + 1 FROM menu_items WHERE category_id = $3 AND deleted_at IS NULL))
         RETURNING id`,
        [s.restaurantId, s.outletId, categoryId, it.name, it.pricePaise, it.gstRate],
      )
    ).rows[0].id;
  }
  await syncPrices(db, 'item_variants', s, id, it.variants);
  await syncPrices(db, 'item_addons', s, id, it.addons);
}

