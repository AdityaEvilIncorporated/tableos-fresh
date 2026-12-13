import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import { OFFERED_TAX_CLASSES, parseTaxClass } from '../core/tax.ts';
import { EFFECTIVE_CATEGORIES, effectiveItemsSql, itemView } from './menu.ts';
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
  /** True for a chain-wide category (every outlet shows it). */
  chain: boolean;
}

const VISIBLE = `(outlet_id = $2 OR outlet_id IS NULL)`;
const truthy = (v: unknown) => v === true || v === 1 || v === '1';

export async function listCategories(db: Db, outletId: string): Promise<CategoryView[]> {
  const r = await db.query(`${EFFECTIVE_CATEGORIES} ORDER BY position, lower(name)`, [outletId]);
  return r.rows.map((c) => ({ id: c.id, name: c.name, displayOrder: c.position, chain: truthy(c.is_chain) }));
}

function categoryInput(body: Record<string, unknown>, partial: boolean) {
  const fields: Record<string, string> = {};
  const out: { name?: string; displayOrder?: number; chain?: boolean } = {};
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
  if (!partial && body.scope !== undefined) {
    if (body.scope !== 'chain' && body.scope !== 'outlet') fields.scope = 'Choose this outlet only or all outlets.';
    else out.chain = body.scope === 'chain';
  }
  if (Object.keys(fields).length) throw invalid(fields);
  return out;
}

/**
 * A chain category's name may not match any category an outlet shows, and an outlet category's
 * name may not match the chain's, so no outlet ever sees two categories with the same name.
 */
async function assertCategoryNameFree(db: Db, s: Scope, name: string, chain: boolean, exceptId?: string) {
  const r = await db.query(
    `SELECT name FROM menu_categories WHERE deleted_at IS NULL AND lower(name) = lower($2)
        AND id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')
        AND (${chain ? 'restaurant_id = $1' : '(outlet_id = $4 OR (outlet_id IS NULL AND restaurant_id = $1))'})`,
    chain ? [s.restaurantId, name, exceptId ?? null] : [s.restaurantId, name, exceptId ?? null, s.outletId],
  );
  if (r.rowCount) throw conflict(`A category named ${r.rows[0].name} already exists${chain ? ' in this restaurant' : ''}.`, 'category_exists');
}

export async function createCategory(db: Db, s: Scope, body: Record<string, unknown>): Promise<CategoryView> {
  const input = categoryInput(body, false);
  const chain = input.chain ?? false;
  await assertCategoryNameFree(db, s, input.name!, chain);
  const pos =
    input.displayOrder ??
    (await db.query(`SELECT coalesce(max(position), 0) + 1 AS p FROM menu_categories WHERE ${VISIBLE.replace('$2', '$1')} AND deleted_at IS NULL`, [s.outletId])).rows[0].p;
  const r = await db.query(
    `INSERT INTO menu_categories(restaurant_id, outlet_id, name, position) VALUES ($1, $2, $3, $4) RETURNING id, name, position`,
    [s.restaurantId, chain ? null : s.outletId, input.name, pos],
  );
  return { id: r.rows[0].id, name: r.rows[0].name, displayOrder: r.rows[0].position, chain };
}

async function visibleCategory(db: Db, outletId: string, id: string) {
  const c = await db.query(`SELECT id, name, outlet_id FROM menu_categories WHERE id = $1 AND ${VISIBLE} AND deleted_at IS NULL`, [id, outletId]);
  if (!c.rowCount) throw notFound('This category no longer exists. Reload the menu and try again.');
  return { id: c.rows[0].id as string, name: c.rows[0].name as string, chain: c.rows[0].outlet_id == null };
}

export async function updateCategory(db: Db, s: Scope, id: string, body: Record<string, unknown>): Promise<CategoryView> {
  const input = categoryInput(body, true);
  const cur = await visibleCategory(db, s.outletId, id);
  if (input.name) await assertCategoryNameFree(db, s, input.name, cur.chain, id);
  const r = await db.query(
    `UPDATE menu_categories SET name = coalesce($3, name), position = coalesce($4, position), updated_at = now()
      WHERE id = $1 AND ${VISIBLE} AND deleted_at IS NULL RETURNING id, name, position`,
    [id, s.outletId, input.name ?? null, input.displayOrder ?? null],
  );
  return { id: r.rows[0].id, name: r.rows[0].name, displayOrder: r.rows[0].position, chain: cur.chain };
}

export async function deleteCategory(db: Db, outletId: string, id: string) {
  const c = await visibleCategory(db, outletId, id);
  const n = await db.query(`SELECT 1 FROM menu_items WHERE category_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
  if (n.rowCount) throw conflict(`${c.name} still has items${c.chain ? ' at one or more outlets' : ''}. Move or delete them first.`, 'category_not_empty');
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
  /** undefined: leave as it is; null: GST at gstRate; 'exempt' (VAT and tax-inclusive classes are not offered yet). */
  taxClass?: string | null;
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
  if (body.taxClass !== undefined && body.taxClass !== null) {
    // A tax class replaces the GST rate: gst_5 is GST 5 %, exempt carries no tax.
    const c = parseTaxClass(body.taxClass);
    if (c && !(OFFERED_TAX_CLASSES as readonly string[]).includes(c.code)) fields.taxClass = 'VAT and tax-inclusive prices are not available yet. Choose a GST rate or Exempt.';
    else if (!c) fields.taxClass = 'Choose a GST rate (0, 5, 12 or 18) or Exempt.';
    else if (body.gstRate !== undefined && body.gstRate !== (c.kind === 'gst' ? c.rateBp / 100 : 0)) fields.gstRate = 'The GST rate does not match the tax class.';
    else {
      out.taxClass = c.kind === 'gst' ? null : c.code;
      out.gstRate = c.kind === 'gst' ? c.rateBp / 100 : 0;
    }
  } else if (has('gstRate')) {
    if (typeof body.gstRate !== 'number' || !GST_RATES.includes(body.gstRate)) fields.gstRate = 'GST rate must be 0, 5, 12 or 18.';
    else {
      out.gstRate = body.gstRate;
      out.taxClass = null; // a GST rate makes the item a GST item again
    }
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
  const r = await db.query(`SELECT name, outlet_id FROM menu_categories WHERE id = $1 AND ${VISIBLE} AND deleted_at IS NULL`, [categoryId, outletId]);
  if (!r.rowCount) throw invalid({ categoryId: 'Choose a category.' });
  return { name: r.rows[0].name as string, outletId: (r.rows[0].outlet_id ?? null) as string | null };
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
async function syncPrices(db: Db, table: 'item_variants' | 'item_addons', restaurantId: string, itemOutletId: string | null, itemId: string, list: PlannedPrice[]) {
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
        [restaurantId, itemOutletId, itemId, p.name, p.pricePaise, i],
      );
    }
  }
  const gone = cur.rows.map((r) => r.id as string).filter((id) => !keep.has(id));
  if (gone.length) await db.query(`UPDATE ${table} SET deleted_at = now(), updated_at = now() WHERE id = ANY($1::uuid[])`, [gone]);
}

/** An item the outlet can see (its own or the chain's), with where it belongs. */
async function visibleItem(db: Db, outletId: string, id: string) {
  const cur = await db.query(`SELECT name, category_id, outlet_id FROM menu_items WHERE id = $1 AND ${VISIBLE} AND deleted_at IS NULL`, [id, outletId]);
  if (!cur.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  return { name: cur.rows[0].name as string, categoryId: cur.rows[0].category_id as string, outletId: (cur.rows[0].outlet_id ?? null) as string | null };
}

/** A new item belongs where its category does: a chain category makes a chain item. */
export async function createItem(db: Db, s: Scope, body: Record<string, unknown>) {
  const input = itemInput(body, false);
  const cat = await assertCategory(db, s.outletId, input.categoryId!);
  await assertItemNameFree(db, input.categoryId!, input.name!);
  const r = await db.query(
    `INSERT INTO menu_items(restaurant_id, outlet_id, category_id, name, description, price_paise, gst_rate, position, tax_class)
     VALUES ($1, $2, $3, $4, $5, $6, $7,
       (SELECT coalesce(max(position), 0) + 1 FROM menu_items WHERE category_id = $3 AND deleted_at IS NULL), $8)
     RETURNING id`,
    [s.restaurantId, cat.outletId, input.categoryId, input.name, input.description ?? '', input.pricePaise, input.gstRate, input.taxClass ?? null],
  );
  const id = r.rows[0].id as string;
  await syncPrices(db, 'item_variants', s.restaurantId, cat.outletId, id, input.variants ?? []);
  await syncPrices(db, 'item_addons', s.restaurantId, cat.outletId, id, input.addons ?? []);
  return getItem(db, s.outletId, id);
}

/** Changes a chain item for every outlet (an outlet's own price goes in an override instead). */
export async function updateItem(db: Db, s: Scope, id: string, body: Record<string, unknown>) {
  const cur = await visibleItem(db, s.outletId, id);
  const input = itemInput(body, true);
  const categoryId = input.categoryId ?? cur.categoryId;
  if (input.categoryId) {
    const cat = await assertCategory(db, s.outletId, input.categoryId);
    if (cat.outletId !== cur.outletId) {
      throw invalid({ categoryId: cur.outletId ? 'Choose one of this outlet\'s own categories.' : 'Choose a category shared by all outlets.' });
    }
  }
  if (input.name || input.categoryId) await assertItemNameFree(db, categoryId, input.name ?? cur.name, id);
  await db.query(
    `UPDATE menu_items SET name = coalesce($3, name), category_id = $4, description = coalesce($5, description),
            price_paise = coalesce($6, price_paise), gst_rate = coalesce($7, gst_rate),
            tax_class = CASE WHEN $8 = 1 THEN $9 ELSE tax_class END, updated_at = now()
      WHERE id = $1 AND ${VISIBLE}`,
    [id, s.outletId, input.name ?? null, categoryId, input.description ?? null, input.pricePaise ?? null, input.gstRate ?? null,
      input.taxClass === undefined ? 0 : 1, input.taxClass ?? null],
  );
  if (input.variants) await syncPrices(db, 'item_variants', s.restaurantId, cur.outletId, id, input.variants);
  if (input.addons) await syncPrices(db, 'item_addons', s.restaurantId, cur.outletId, id, input.addons);
  return getItem(db, s.outletId, id);
}

export async function deleteItem(db: Db, outletId: string, id: string) {
  const r = await db.query(
    `UPDATE menu_items SET deleted_at = now(), updated_at = now() WHERE id = $1 AND ${VISIBLE} AND deleted_at IS NULL RETURNING name`,
    [id, outletId],
  );
  if (!r.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  return r.rows[0].name as string;
}

/** Stock is per outlet: a chain item's flag lives in the outlet's override. */
export async function setStock(db: Db, s: Scope, id: string, body: Record<string, unknown>) {
  if (typeof body.outOfStock !== 'boolean') throw invalid({ outOfStock: 'Say whether the item is out of stock.' });
  const cur = await visibleItem(db, s.outletId, id);
  if (cur.outletId == null) {
    await db.query(
      `INSERT INTO menu_item_overrides(restaurant_id, outlet_id, item_id, out_of_stock) VALUES ($1, $2, $3, $4)
       ON CONFLICT (outlet_id, item_id) DO UPDATE SET out_of_stock = EXCLUDED.out_of_stock, updated_at = now()`,
      [s.restaurantId, s.outletId, id, body.outOfStock],
    );
  } else {
    await db.query(`UPDATE menu_items SET out_of_stock = $3, updated_at = now() WHERE id = $1 AND outlet_id = $2`, [id, s.outletId, body.outOfStock]);
  }
  return getItem(db, s.outletId, id);
}

/** The item as this outlet sells it (overrides applied), including chain items it has switched off. */
export async function getItem(db: Db, outletId: string, id: string) {
  const r = await db.query(effectiveItemsSql('AND i.id = $2', true), [outletId, id]);
  if (!r.rowCount) throw notFound('This item no longer exists. Reload the menu and try again.');
  const v = await db.query(`SELECT id, name, price_paise FROM item_variants WHERE item_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [id]);
  const a = await db.query(`SELECT id, name, price_paise FROM item_addons WHERE item_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [id]);
  return itemView(r.rows[0], v.rows, a.rows);
}

// ---------- outlet overrides of chain items ----------

/**
 * This outlet's price, GST rate and availability for a chain item. A null price or rate keeps the
 * chain's. Saving the chain's own values with the item available removes the override.
 */
export async function setOverride(db: Db, s: Scope, id: string, body: Record<string, unknown>) {
  const cur = await visibleItem(db, s.outletId, id);
  if (cur.outletId != null) throw conflict(`${cur.name} belongs to this outlet only. Change its price on the item itself.`, 'not_chain_item');
  const fields: Record<string, string> = {};
  const price = body.pricePaise ?? null;
  const gst = body.gstRate ?? null;
  if (price !== null && !isPaise(price)) fields.pricePaise = 'Enter a price like 250 or 250.50, or leave it empty to use the chain price.';
  if (gst !== null && (typeof gst !== 'number' || !GST_RATES.includes(gst))) fields.gstRate = 'GST rate must be 0, 5, 12 or 18.';
  if (body.available !== undefined && typeof body.available !== 'boolean') fields.available = 'Say whether this outlet sells the item.';
  if (price !== null && !fields.pricePaise) {
    const v = await db.query(`SELECT 1 FROM item_variants WHERE item_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
    if (v.rowCount) fields.pricePaise = `${cur.name} has variants, and variant prices are the same at every outlet. Leave the price empty.`;
  }
  if (Object.keys(fields).length) throw invalid(fields);
  const available = body.available ?? true;
  await db.query(
    `INSERT INTO menu_item_overrides(restaurant_id, outlet_id, item_id, price_paise, gst_rate, available) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (outlet_id, item_id) DO UPDATE SET price_paise = EXCLUDED.price_paise, gst_rate = EXCLUDED.gst_rate,
       available = EXCLUDED.available, updated_at = now()`,
    [s.restaurantId, s.outletId, id, price, gst, available],
  );
  return getItem(db, s.outletId, id);
}

/** Sell the chain item at chain values again (stock flag kept). */
export async function clearOverride(db: Db, s: Scope, id: string) {
  const cur = await visibleItem(db, s.outletId, id);
  if (cur.outletId != null) throw conflict(`${cur.name} belongs to this outlet only. It has no chain price to go back to.`, 'not_chain_item');
  await db.query(
    `UPDATE menu_item_overrides SET price_paise = NULL, gst_rate = NULL, available = true, updated_at = now() WHERE outlet_id = $1 AND item_id = $2`,
    [s.outletId, id],
  );
  return getItem(db, s.outletId, id);
}

// ---------- CSV import ----------

/**
 * Apply a checked import plan. Existing items (same category and name, any case) keep their stock flag.
 * Items join a category the outlet already shows (chain or its own); new categories are the outlet's,
 * or the chain's when `chain` is set.
 */
export async function applyImport(db: Db, s: Scope, plan: Extract<ImportPlan, { ok: true }>, chain = false) {
  const cats = new Map((await listCategories(db, s.outletId)).map((c) => [c.name.toLowerCase(), { id: c.id, outletId: c.chain ? null : s.outletId }]));
  for (const name of plan.categories) {
    if (!cats.has(name.toLowerCase())) {
      const c = await createCategory(db, s, { name, scope: chain ? 'chain' : 'outlet' });
      cats.set(name.toLowerCase(), { id: c.id, outletId: chain ? null : s.outletId });
    }
  }
  for (const it of plan.items) {
    const c = cats.get(it.category.toLowerCase())!;
    await upsertItem(db, s, c.id, c.outletId, it);
  }
  return `Menu imported: ${plan.categories.length} categories, ${plan.items.length} items.`;
}

async function upsertItem(db: Db, s: Scope, categoryId: string, catOutlet: string | null, it: PlannedItem) {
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
        [s.restaurantId, catOutlet, categoryId, it.name, it.pricePaise, it.gstRate],
      )
    ).rows[0].id;
  }
  await syncPrices(db, 'item_variants', s.restaurantId, catOutlet, id, it.variants);
  await syncPrices(db, 'item_addons', s.restaurantId, catOutlet, id, it.addons);
}
