-- rollback: DROP TABLE menu_item_overrides; move chain rows (outlet_id NULL) to one outlet, then SET NOT NULL on outlet_id of menu_categories, menu_items, item_variants and item_addons and drop menu_categories_chain_name_unique.
-- Phase 2 item 2: multi-outlet. A restaurant keeps one chain menu (outlet_id NULL) that every
-- outlet sells, plus each outlet's own categories and items (outlet_id set, as in v1).
-- Outlets change a chain item's price, GST rate, availability and stock through overrides.

ALTER TABLE menu_categories ALTER COLUMN outlet_id DROP NOT NULL;
ALTER TABLE menu_items ALTER COLUMN outlet_id DROP NOT NULL;
ALTER TABLE item_variants ALTER COLUMN outlet_id DROP NOT NULL;
ALTER TABLE item_addons ALTER COLUMN outlet_id DROP NOT NULL;

-- Chain category names are unique within the restaurant (outlet names stay unique per outlet).
CREATE UNIQUE INDEX IF NOT EXISTS menu_categories_chain_name_unique
  ON menu_categories(restaurant_id, lower(name)) WHERE outlet_id IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS menu_items_chain_idx ON menu_items(restaurant_id) WHERE outlet_id IS NULL;
CREATE INDEX IF NOT EXISTS menu_categories_chain_idx ON menu_categories(restaurant_id) WHERE outlet_id IS NULL;

CREATE TABLE IF NOT EXISTS menu_item_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  -- NULL keeps the chain value.
  price_paise bigint CHECK (price_paise >= 0),
  gst_rate integer CHECK (gst_rate IN (0, 5, 12, 18)),
  available boolean NOT NULL DEFAULT true,
  out_of_stock boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outlet_id, item_id)
);
CREATE INDEX IF NOT EXISTS menu_item_overrides_item_idx ON menu_item_overrides(item_id);

-- Cross-outlet reports read by restaurant and date.
CREATE INDEX IF NOT EXISTS bills_restaurant_date_idx ON bills(restaurant_id, business_date);
CREATE INDEX IF NOT EXISTS payments_restaurant_date_idx ON payments(restaurant_id, business_date);

DO $$
DECLARE
  owner_role text := current_user;
BEGIN
  ALTER TABLE menu_item_overrides ENABLE ROW LEVEL SECURITY;
  ALTER TABLE menu_item_overrides FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON menu_item_overrides TO tableos_app
    USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  EXECUTE format('CREATE POLICY owner_all ON menu_item_overrides TO %I USING (true) WITH CHECK (true)', owner_role);
  GRANT SELECT, INSERT, UPDATE, DELETE ON menu_item_overrides TO tableos_app;
END $$;
