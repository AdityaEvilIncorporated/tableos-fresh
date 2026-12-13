-- The hub receives each outlet's menu with chain prices and overrides already applied, so this
-- table stays empty here. It exists so the services' menu queries run unchanged on SQLite.
CREATE TABLE IF NOT EXISTS menu_item_overrides (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  price_paise INTEGER,
  gst_rate INTEGER,
  available INTEGER NOT NULL DEFAULT 1,
  out_of_stock INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (outlet_id, item_id)
);
