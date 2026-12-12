-- Full data model. Money is bigint paise. Every tenant table carries restaurant_id
-- (and outlet_id) and is protected by row-level security for the tableos_app role.

-- Tenant of the current transaction, set by withTenant() with set_config(..., true).
CREATE FUNCTION app_restaurant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.restaurant_id', true), '')::uuid $$;

CREATE SEQUENCE catalog_change_seq;

CREATE FUNCTION bump_change_seq() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.change_seq := nextval('catalog_change_seq');
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------- global ----------
CREATE TABLE restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  address text NOT NULL,
  gstin text NOT NULL UNIQUE CHECK (gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  fssai text NOT NULL CHECK (fssai ~ '^[0-9]{14}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  status_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outlets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{1,4}$'),
  name text NOT NULL,
  printer_mode text NOT NULL DEFAULT 'virtual' CHECK (printer_mode IN ('virtual', 'network')),
  printer_ip text,
  printer_port integer NOT NULL DEFAULT 9100 CHECK (printer_port BETWEEN 1 AND 65535),
  printer_tested_at timestamptz,
  hub_terminal_id uuid,
  last_seen_at timestamptz,
  -- HMAC key for staff.pin_lookup (per outlet).
  pin_key text NOT NULL DEFAULT encode(gen_random_bytes(32), 'hex'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outlets_restaurant_idx ON outlets(restaurant_id);

-- ---------- identity ----------
CREATE TABLE restaurant_members (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, restaurant_id)
);

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  email text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invitations_restaurant_idx ON invitations(restaurant_id);

CREATE TABLE admin_setup_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  error text
);

-- ---------- staff and terminals ----------
CREATE TABLE staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'manager', 'cashier', 'waiter')),
  pin_hash text NOT NULL,
  pin_lookup text NOT NULL,
  user_id text REFERENCES "user"(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX staff_pin_unique ON staff(outlet_id, pin_lookup) WHERE active AND deleted_at IS NULL;

CREATE TABLE terminals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  kind text NOT NULL CHECK (kind IN ('browser', 'hub', 'phone')),
  name text NOT NULL DEFAULT '',
  token_hash text NOT NULL UNIQUE,
  failed_pins integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE outlets ADD CONSTRAINT outlets_hub_terminal_fk FOREIGN KEY (hub_terminal_id) REFERENCES terminals(id);

CREATE TABLE staff_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  terminal_id uuid NOT NULL REFERENCES terminals(id),
  staff_id uuid NOT NULL REFERENCES staff(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- catalog ----------
CREATE TABLE menu_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX menu_categories_name_unique ON menu_categories(outlet_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  category_id uuid NOT NULL REFERENCES menu_categories(id),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  gst_rate integer NOT NULL CHECK (gst_rate IN (0, 5, 12, 18)),
  out_of_stock boolean NOT NULL DEFAULT false,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX menu_items_name_unique ON menu_items(outlet_id, lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX menu_items_category_idx ON menu_items(category_id);

CREATE TABLE item_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL,
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX item_variants_item_idx ON item_variants(item_id);

CREATE TABLE item_addons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL,
  price_paise bigint NOT NULL CHECK (price_paise >= 0),
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX item_addons_item_idx ON item_addons(item_id);

-- Dining tables. code (e.g. DEMO-T1) is printed on the QR sticker and never changes.
CREATE TABLE tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 10),
  seats integer NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 99),
  code text NOT NULL UNIQUE,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  change_seq bigint NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX tables_label_unique ON tables(outlet_id, lower(label)) WHERE deleted_at IS NULL;

CREATE TRIGGER staff_change_seq BEFORE INSERT OR UPDATE ON staff FOR EACH ROW EXECUTE FUNCTION bump_change_seq();
CREATE TRIGGER menu_categories_change_seq BEFORE INSERT OR UPDATE ON menu_categories FOR EACH ROW EXECUTE FUNCTION bump_change_seq();
CREATE TRIGGER menu_items_change_seq BEFORE INSERT OR UPDATE ON menu_items FOR EACH ROW EXECUTE FUNCTION bump_change_seq();
CREATE TRIGGER item_variants_change_seq BEFORE INSERT OR UPDATE ON item_variants FOR EACH ROW EXECUTE FUNCTION bump_change_seq();
CREATE TRIGGER item_addons_change_seq BEFORE INSERT OR UPDATE ON item_addons FOR EACH ROW EXECUTE FUNCTION bump_change_seq();
CREATE TRIGGER tables_change_seq BEFORE INSERT OR UPDATE ON tables FOR EACH ROW EXECUTE FUNCTION bump_change_seq();

-- ---------- orders and kitchen tickets ----------
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  table_id uuid NOT NULL REFERENCES tables(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed', 'closed', 'cancelled')),
  source text NOT NULL DEFAULT 'pos' CHECK (source IN ('pos', 'qr')),
  merged_into uuid REFERENCES orders(id),
  created_by uuid REFERENCES staff(id),
  business_date text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
-- At most one live order per table.
CREATE UNIQUE INDEX orders_one_live_per_table ON orders(table_id) WHERE status IN ('open', 'billed');

CREATE TABLE kitchen_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  table_id uuid NOT NULL REFERENCES tables(id),
  business_date text NOT NULL,
  ticket_no integer NOT NULL,
  kind text NOT NULL DEFAULT 'new' CHECK (kind IN ('new', 'cancel')),
  staff_id uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outlet_id, business_date, ticket_no)
);

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  item_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL,
  variant_id uuid REFERENCES item_variants(id),
  variant_name text,
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  addons_json jsonb NOT NULL DEFAULT '[]',
  addons_paise bigint NOT NULL DEFAULT 0 CHECK (addons_paise >= 0),
  gst_rate integer NOT NULL CHECK (gst_rate IN (0, 5, 12, 18)),
  qty integer NOT NULL CHECK (qty > 0),
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'cancelled')),
  ticket_id uuid REFERENCES kitchen_tickets(id),
  cancel_reason text,
  created_by uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL OR ticket_id IS NULL)
);
CREATE INDEX order_items_order_idx ON order_items(order_id);

-- ---------- shifts, bills and money ----------
CREATE TABLE shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  opened_by uuid NOT NULL REFERENCES staff(id),
  opening_paise bigint NOT NULL CHECK (opening_paise >= 0),
  opened_at timestamptz NOT NULL DEFAULT now(),
  business_date text NOT NULL,
  closed_by uuid REFERENCES staff(id),
  counted_paise bigint CHECK (counted_paise >= 0),
  expected_paise bigint,
  difference_paise bigint,
  closed_at timestamptz
);
CREATE UNIQUE INDEX shifts_one_open_per_outlet ON shifts(outlet_id) WHERE closed_at IS NULL;

CREATE TABLE bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  table_id uuid NOT NULL REFERENCES tables(id),
  invoice_no text NOT NULL CHECK (length(invoice_no) <= 16),
  fy text NOT NULL CHECK (fy ~ '^[0-9]{4}$'),
  seq integer NOT NULL CHECK (seq > 0),
  business_date text NOT NULL,
  discount_kind text CHECK (discount_kind IN ('percent', 'amount')),
  discount_value bigint,
  subtotal_paise bigint NOT NULL,
  discount_paise bigint NOT NULL DEFAULT 0,
  taxable_paise bigint NOT NULL,
  cgst_paise bigint NOT NULL,
  sgst_paise bigint NOT NULL,
  round_off_paise bigint NOT NULL DEFAULT 0,
  total_paise bigint NOT NULL,
  paid_paise bigint NOT NULL DEFAULT 0,
  refunded_paise bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'paid', 'refunded', 'void')),
  void_reason text,
  created_by uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outlet_id, fy, seq),
  UNIQUE (outlet_id, invoice_no)
);
CREATE INDEX bills_order_idx ON bills(order_id);
CREATE INDEX bills_business_date_idx ON bills(outlet_id, business_date);

CREATE TABLE bill_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  bill_id uuid NOT NULL REFERENCES bills(id),
  position integer NOT NULL DEFAULT 0,
  name text NOT NULL,
  variant_name text,
  qty integer NOT NULL CHECK (qty > 0),
  rate_paise bigint NOT NULL,
  amount_paise bigint NOT NULL,
  discount_paise bigint NOT NULL DEFAULT 0,
  taxable_paise bigint NOT NULL,
  gst_rate integer NOT NULL CHECK (gst_rate IN (0, 5, 12, 18)),
  cgst_paise bigint NOT NULL,
  sgst_paise bigint NOT NULL
);
CREATE INDEX bill_lines_bill_idx ON bill_lines(bill_id);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  bill_id uuid NOT NULL REFERENCES bills(id),
  method text NOT NULL CHECK (method IN ('cash', 'card', 'upi')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  reference text,
  shift_id uuid REFERENCES shifts(id),
  business_date text NOT NULL,
  staff_id uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_bill_idx ON payments(bill_id);

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  bill_id uuid NOT NULL REFERENCES bills(id),
  method text NOT NULL CHECK (method IN ('cash', 'card', 'upi')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  reason text NOT NULL,
  shift_id uuid REFERENCES shifts(id),
  business_date text NOT NULL,
  staff_id uuid REFERENCES staff(id),
  approved_by uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refunds_bill_idx ON refunds(bill_id);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  action text NOT NULL CHECK (action IN ('discount', 'void', 'refund', 'cancel_item')),
  ref_id uuid NOT NULL,
  amount_paise bigint,
  reason text,
  requested_by uuid REFERENCES staff(id),
  approved_by uuid REFERENCES staff(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- counters ----------
CREATE TABLE invoice_counters (
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  fy text NOT NULL,
  last_seq integer NOT NULL,
  PRIMARY KEY (outlet_id, fy)
);

CREATE TABLE ticket_counters (
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  business_date text NOT NULL,
  last_no integer NOT NULL,
  PRIMARY KEY (outlet_id, business_date)
);

-- ---------- printing, QR, audit ----------
CREATE TABLE print_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  kind text NOT NULL CHECK (kind IN ('kot', 'cancel', 'bill', 'test')),
  ref_id uuid,
  is_reprint boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'printed', 'failed')),
  error text,
  attempts integer NOT NULL DEFAULT 0,
  escpos bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX print_jobs_outlet_idx ON print_jobs(outlet_id, created_at DESC);

CREATE TABLE qr_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  table_id uuid NOT NULL REFERENCES tables(id),
  items_json jsonb NOT NULL,
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  reason text,
  order_id uuid REFERENCES orders(id),
  decided_by uuid REFERENCES staff(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX qr_orders_outlet_status_idx ON qr_orders(outlet_id, status);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid REFERENCES outlets(id),
  actor_staff_id uuid REFERENCES staff(id),
  actor_user_id text,
  action text NOT NULL,
  entity text NOT NULL,
  entity_id uuid,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_restaurant_idx ON audit_log(restaurant_id, created_at DESC);

-- ---------- sync (cloud side) ----------
CREATE TABLE sync_receipts (
  change_id uuid PRIMARY KEY,
  terminal_id uuid NOT NULL REFERENCES terminals(id),
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- row-level security ----------
-- The app role sees only the tenant set by withTenant(). The migrating (owner) role keeps
-- full access through its own policy, so seeds and admin work need no tenant.
GRANT EXECUTE ON FUNCTION app_restaurant_id() TO tableos_app;
GRANT USAGE ON SEQUENCE catalog_change_seq TO tableos_app;

DO $$
DECLARE
  t text;
  owner_role text := current_user;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'restaurant_members', 'invitations', 'staff', 'terminals', 'staff_sessions',
    'menu_categories', 'menu_items', 'item_variants', 'item_addons', 'tables',
    'orders', 'kitchen_tickets', 'order_items', 'shifts', 'bills', 'bill_lines',
    'payments', 'refunds', 'approvals', 'invoice_counters', 'ticket_counters',
    'print_jobs', 'qr_orders', 'audit_log', 'outlets'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO %I USING (true) WITH CHECK (true)', t, owner_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO tableos_app', t);
  END LOOP;

  ALTER TABLE restaurants ENABLE ROW LEVEL SECURITY;
  ALTER TABLE restaurants FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON restaurants TO tableos_app USING (id = app_restaurant_id());
  EXECUTE format('CREATE POLICY owner_all ON restaurants TO %I USING (true) WITH CHECK (true)', owner_role);
  GRANT SELECT ON restaurants TO tableos_app;
END $$;

-- The app may change only printer settings and liveness on its outlet, not its code or owner.
REVOKE INSERT, DELETE, UPDATE ON outlets FROM tableos_app;
GRANT UPDATE (printer_mode, printer_ip, printer_port, printer_tested_at, last_seen_at, updated_at) ON outlets TO tableos_app;
