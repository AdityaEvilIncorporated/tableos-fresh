import { lineTaxClass } from '../core/tax.ts';
import type { Queryable } from '../db/pg.ts';

export interface MenuItemView {
  id: string;
  categoryId: string;
  name: string;
  description: string;
  pricePaise: number;
  gstRate: number;
  /** Tax class (src/core/tax.ts): gst_<rate> for every GST item, exempt, and later VAT or tax-inclusive classes. */
  taxClass: string;
  outOfStock: boolean;
  /** True for a chain-wide item (shared by every outlet of the restaurant). */
  chain: boolean;
  /** This outlet's changes to a chain item; null when it sells the chain item as it is. */
  override: { pricePaise: number | null; gstRate: number | null; available: boolean } | null;
  /** The chain's own price and GST rate, shown next to an override. */
  chainPricePaise: number;
  chainGstRate: number;
  variants: { id: string; name: string; pricePaise: number }[];
  addons: { id: string; name: string; pricePaise: number }[];
}

export interface MenuView {
  categories: { id: string; name: string; displayOrder: number; chain: boolean; items: MenuItemView[] }[];
}

/**
 * The items an outlet sells: its own items plus the chain's, with the outlet's overrides applied.
 * Chain items the outlet switched off (available = false) are left out unless `withHidden`.
 * Runs on PostgreSQL (row-level security limits chain rows to the restaurant) and on the hub's
 * SQLite, where every row is already the outlet's and the overrides table is empty.
 */
export function effectiveItemsSql(where = '', withHidden = false) {
  return `SELECT i.id, i.category_id, i.name, i.description,
            coalesce(o.price_paise, i.price_paise) AS price_paise,
            coalesce(o.gst_rate, i.gst_rate) AS gst_rate,
            CASE WHEN o.gst_rate IS NULL THEN i.tax_class END AS tax_class,
            CASE WHEN i.outlet_id IS NULL THEN coalesce(o.out_of_stock, false) ELSE i.out_of_stock END AS out_of_stock,
            CASE WHEN i.outlet_id IS NULL THEN 1 ELSE 0 END AS is_chain,
            i.price_paise AS chain_price_paise, i.gst_rate AS chain_gst_rate,
            o.id AS override_id, o.price_paise AS override_price, o.gst_rate AS override_gst, o.available AS override_available,
            i.position
       FROM menu_items i LEFT JOIN menu_item_overrides o ON o.item_id = i.id AND o.outlet_id = $1
      WHERE (i.outlet_id = $1 OR i.outlet_id IS NULL) AND i.deleted_at IS NULL
        ${withHidden ? '' : 'AND (o.available IS NULL OR o.available = true)'} ${where}`;
}

/** Categories an outlet shows: its own and the chain's. */
export const EFFECTIVE_CATEGORIES = `SELECT id, name, position, CASE WHEN outlet_id IS NULL THEN 1 ELSE 0 END AS is_chain
  FROM menu_categories WHERE (outlet_id = $1 OR outlet_id IS NULL) AND deleted_at IS NULL`;

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 't';

export function itemView(i: Record<string, any>, variants: any[] = [], addons: any[] = []): MenuItemView {
  const chain = truthy(i.is_chain);
  return {
    id: i.id,
    categoryId: i.category_id,
    name: i.name,
    description: i.description,
    pricePaise: Number(i.price_paise),
    gstRate: Number(i.gst_rate),
    taxClass: lineTaxClass(i.tax_class ?? null, Number(i.gst_rate)).code,
    outOfStock: truthy(i.out_of_stock),
    chain,
    override:
      chain && i.override_id
        ? {
            pricePaise: i.override_price == null ? null : Number(i.override_price),
            gstRate: i.override_gst == null ? null : Number(i.override_gst),
            available: truthy(i.override_available),
          }
        : null,
    chainPricePaise: Number(i.chain_price_paise),
    chainGstRate: Number(i.chain_gst_rate),
    variants: variants.map((x) => ({ id: x.id, name: x.name, pricePaise: Number(x.price_paise) })),
    addons: addons.map((x) => ({ id: x.id, name: x.name, pricePaise: Number(x.price_paise) })),
  };
}

/** The live menu of an outlet, in display order. Run inside withTenant(). */
export async function readMenu(db: Queryable, outletId: string, opts: { withHidden?: boolean } = {}): Promise<MenuView> {
  // One client runs one query at a time, so these run in sequence.
  const cats = await db.query(`${EFFECTIVE_CATEGORIES} ORDER BY position, name`, [outletId]);
  const items = await db.query(`${effectiveItemsSql('', opts.withHidden)} ORDER BY i.position, i.name`, [outletId]);
  const ids = items.rows.map((i) => i.id as string);
  const variants = ids.length
    ? await db.query(`SELECT id, item_id, name, price_paise FROM item_variants WHERE item_id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY position, name`, [ids])
    : { rows: [] };
  const addons = ids.length
    ? await db.query(`SELECT id, item_id, name, price_paise FROM item_addons WHERE item_id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY position, name`, [ids])
    : { rows: [] };
  const byItem = <T extends { item_id: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.item_id, [...(m.get(r.item_id) ?? []), r]);
    return m;
  };
  const v = byItem(variants.rows as { item_id: string }[]);
  const a = byItem(addons.rows as { item_id: string }[]);
  return {
    categories: cats.rows.map((c) => ({
      id: c.id,
      name: c.name,
      displayOrder: c.position,
      chain: truthy(c.is_chain),
      items: items.rows.filter((i) => i.category_id === c.id).map((i) => itemView(i, v.get(i.id), a.get(i.id))),
    })),
  };
}
