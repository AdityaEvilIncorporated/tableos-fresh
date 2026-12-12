import type { Queryable } from '../db/pg.ts';

export interface MenuItemView {
  id: string;
  name: string;
  description: string;
  pricePaise: number;
  gstRate: number;
  outOfStock: boolean;
  variants: { id: string; name: string; pricePaise: number }[];
  addons: { id: string; name: string; pricePaise: number }[];
}

export interface MenuView {
  categories: { id: string; name: string; items: MenuItemView[] }[];
}

/** The live menu of an outlet, in display order. Run inside withTenant(). */
export async function readMenu(db: Queryable, outletId: string): Promise<MenuView> {
  const [cats, items, variants, addons] = await Promise.all([
    db.query(`SELECT id, name FROM menu_categories WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [outletId]),
    db.query(
      `SELECT id, category_id, name, description, price_paise, gst_rate, out_of_stock FROM menu_items
        WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`,
      [outletId],
    ),
    db.query(`SELECT id, item_id, name, price_paise FROM item_variants WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [outletId]),
    db.query(`SELECT id, item_id, name, price_paise FROM item_addons WHERE outlet_id = $1 AND deleted_at IS NULL ORDER BY position, name`, [outletId]),
  ]);
  const byItem = <T extends { item_id: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.item_id, [...(m.get(r.item_id) ?? []), r]);
    return m;
  };
  const v = byItem(variants.rows);
  const a = byItem(addons.rows);
  return {
    categories: cats.rows.map((c) => ({
      id: c.id,
      name: c.name,
      items: items.rows
        .filter((i) => i.category_id === c.id)
        .map((i) => ({
          id: i.id,
          name: i.name,
          description: i.description,
          pricePaise: Number(i.price_paise),
          gstRate: i.gst_rate,
          outOfStock: i.out_of_stock,
          variants: (v.get(i.id) ?? []).map((x) => ({ id: x.id, name: x.name, pricePaise: Number(x.price_paise) })),
          addons: (a.get(i.id) ?? []).map((x) => ({ id: x.id, name: x.name, pricePaise: Number(x.price_paise) })),
        })),
    })),
  };
}
