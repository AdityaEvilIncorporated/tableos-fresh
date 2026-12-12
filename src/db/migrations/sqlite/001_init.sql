-- Outlet hub (SQLite). Same tables and columns as PostgreSQL for everything the outlet owns.
-- Ids are UUID text, money INTEGER paise, booleans 0/1, times ISO-8601 UTC text.

CREATE TABLE restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  gstin TEXT NOT NULL UNIQUE,
  fssai TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  status_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE outlets (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  printer_mode TEXT NOT NULL DEFAULT 'virtual' CHECK (printer_mode IN ('virtual', 'network')),
  printer_ip TEXT,
  printer_port INTEGER NOT NULL DEFAULT 9100,
  printer_tested_at TEXT,
  hub_terminal_id TEXT,
  last_seen_at TEXT,
  pin_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE staff (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'cashier', 'waiter')),
  pin_hash TEXT NOT NULL,
  pin_lookup TEXT NOT NULL,
  user_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX staff_pin_unique ON staff(outlet_id, pin_lookup) WHERE active = 1 AND deleted_at IS NULL;

CREATE TABLE terminals (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  kind TEXT NOT NULL CHECK (kind IN ('browser', 'hub', 'phone')),
  name TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  failed_pins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE staff_sessions (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  terminal_id TEXT NOT NULL REFERENCES terminals(id),
  staff_id TEXT NOT NULL REFERENCES staff(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE menu_categories (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE menu_items (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  category_id TEXT NOT NULL REFERENCES menu_categories(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  gst_rate INTEGER NOT NULL CHECK (gst_rate IN (0, 5, 12, 18)),
  out_of_stock INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX menu_items_category_idx ON menu_items(category_id);

CREATE TABLE item_variants (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  item_id TEXT NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE item_addons (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  item_id TEXT NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE tables (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  label TEXT NOT NULL,
  seats INTEGER NOT NULL DEFAULT 4,
  code TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  table_id TEXT NOT NULL REFERENCES tables(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed', 'closed', 'cancelled')),
  source TEXT NOT NULL DEFAULT 'pos' CHECK (source IN ('pos', 'qr')),
  merged_into TEXT REFERENCES orders(id),
  created_by TEXT REFERENCES staff(id),
  business_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT
);
CREATE UNIQUE INDEX orders_one_live_per_table ON orders(table_id) WHERE status IN ('open', 'billed');

CREATE TABLE kitchen_tickets (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  table_id TEXT NOT NULL REFERENCES tables(id),
  business_date TEXT NOT NULL,
  ticket_no INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'new' CHECK (kind IN ('new', 'cancel')),
  staff_id TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (outlet_id, business_date, ticket_no)
);

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  item_id TEXT NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL,
  variant_id TEXT REFERENCES item_variants(id),
  variant_name TEXT,
  unit_price_paise INTEGER NOT NULL,
  addons_json TEXT NOT NULL DEFAULT '[]',
  addons_paise INTEGER NOT NULL DEFAULT 0,
  gst_rate INTEGER NOT NULL CHECK (gst_rate IN (0, 5, 12, 18)),
  qty INTEGER NOT NULL CHECK (qty > 0),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'cancelled')),
  ticket_id TEXT REFERENCES kitchen_tickets(id),
  cancel_reason TEXT,
  created_by TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX order_items_order_idx ON order_items(order_id);

CREATE TABLE shifts (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  opened_by TEXT NOT NULL REFERENCES staff(id),
  opening_paise INTEGER NOT NULL,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  business_date TEXT NOT NULL,
  closed_by TEXT REFERENCES staff(id),
  counted_paise INTEGER,
  expected_paise INTEGER,
  difference_paise INTEGER,
  closed_at TEXT
);
CREATE UNIQUE INDEX shifts_one_open_per_outlet ON shifts(outlet_id) WHERE closed_at IS NULL;

CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  table_id TEXT NOT NULL REFERENCES tables(id),
  invoice_no TEXT NOT NULL CHECK (length(invoice_no) <= 16),
  fy TEXT NOT NULL,
  seq INTEGER NOT NULL,
  business_date TEXT NOT NULL,
  discount_kind TEXT CHECK (discount_kind IN ('percent', 'amount')),
  discount_value INTEGER,
  subtotal_paise INTEGER NOT NULL,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL,
  cgst_paise INTEGER NOT NULL,
  sgst_paise INTEGER NOT NULL,
  round_off_paise INTEGER NOT NULL DEFAULT 0,
  total_paise INTEGER NOT NULL,
  paid_paise INTEGER NOT NULL DEFAULT 0,
  refunded_paise INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'paid', 'refunded', 'void')),
  void_reason TEXT,
  created_by TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (outlet_id, fy, seq),
  UNIQUE (outlet_id, invoice_no)
);

CREATE TABLE bill_lines (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  bill_id TEXT NOT NULL REFERENCES bills(id),
  position INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  variant_name TEXT,
  qty INTEGER NOT NULL,
  rate_paise INTEGER NOT NULL,
  amount_paise INTEGER NOT NULL,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  taxable_paise INTEGER NOT NULL,
  gst_rate INTEGER NOT NULL,
  cgst_paise INTEGER NOT NULL,
  sgst_paise INTEGER NOT NULL
);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  bill_id TEXT NOT NULL REFERENCES bills(id),
  method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'upi')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  reference TEXT,
  shift_id TEXT REFERENCES shifts(id),
  business_date TEXT NOT NULL,
  staff_id TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  bill_id TEXT NOT NULL REFERENCES bills(id),
  method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'upi')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  reason TEXT NOT NULL,
  shift_id TEXT REFERENCES shifts(id),
  business_date TEXT NOT NULL,
  staff_id TEXT REFERENCES staff(id),
  approved_by TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  action TEXT NOT NULL CHECK (action IN ('discount', 'void', 'refund', 'cancel_item')),
  ref_id TEXT NOT NULL,
  amount_paise INTEGER,
  reason TEXT,
  requested_by TEXT REFERENCES staff(id),
  approved_by TEXT REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE invoice_counters (
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  fy TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (outlet_id, fy)
);

CREATE TABLE ticket_counters (
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  business_date TEXT NOT NULL,
  last_no INTEGER NOT NULL,
  PRIMARY KEY (outlet_id, business_date)
);

CREATE TABLE print_jobs (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  kind TEXT NOT NULL CHECK (kind IN ('kot', 'cancel', 'bill', 'test')),
  ref_id TEXT,
  is_reprint INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'printed', 'failed')),
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  escpos BLOB,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE qr_orders (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  table_id TEXT NOT NULL REFERENCES tables(id),
  items_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  reason TEXT,
  order_id TEXT REFERENCES orders(id),
  decided_by TEXT REFERENCES staff(id),
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT REFERENCES outlets(id),
  actor_staff_id TEXT REFERENCES staff(id),
  actor_user_id TEXT,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Hub only: outbound change queue (filled by the hub-sync task) and local settings.
CREATE TABLE sync_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  change_id TEXT NOT NULL UNIQUE,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  row_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  pushed_at TEXT
);

CREATE TABLE hub_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
