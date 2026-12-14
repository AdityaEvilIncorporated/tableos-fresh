-- rollback: DROP TABLE billing_adjustments, invoice_lines, restaurant_prices, price_list; ALTER TABLE feature_requests DROP COLUMN prorated_paise, DROP COLUMN decline_note. Invoices keep amount_paise, so issued invoices read the same without lines.
-- Live pricing (owner decision, 13 Dec 2026): nothing is hard-coded. A price list for every plan, level, pack and usage add-on
-- (monthly price, usage rate, monthly cap) with the date each price takes effect and why it changed; per-restaurant prices
-- (locked at the price of the day the restaurant started the item, or a custom price with a reason); invoice lines at the
-- price that applied at the time; pro rata charges for additions mid-cycle. Prices default to 0 until set.
-- safe-with-previous-app: yes (new tables and nullable columns; the previous app keeps writing invoices without lines)

-- List prices. The price on a date is the latest row with effective_from on or before it.
CREATE TABLE IF NOT EXISTS price_list (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_key text NOT NULL CHECK (item_key ~ '^[a-z0-9_]{2,60}$'),
  monthly_paise bigint NOT NULL DEFAULT 0 CHECK (monthly_paise >= 0),
  usage_rate_paise bigint NOT NULL DEFAULT 0 CHECK (usage_rate_paise >= 0),
  usage_cap integer CHECK (usage_cap IS NULL OR usage_cap > 0),
  effective_from timestamptz NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS price_list_item_idx ON price_list(item_key, effective_from DESC, created_at DESC);
REVOKE ALL ON price_list FROM tableos_app;

-- A restaurant's own price for an item: kind locked (the list price when it started) or custom (an admin's price, with a reason).
CREATE TABLE IF NOT EXISTS restaurant_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  item_key text NOT NULL CHECK (item_key ~ '^[a-z0-9_]{2,60}$'),
  kind text NOT NULL CHECK (kind IN ('locked', 'custom', 'list')),
  monthly_paise bigint NOT NULL CHECK (monthly_paise >= 0),
  usage_rate_paise bigint NOT NULL DEFAULT 0 CHECK (usage_rate_paise >= 0),
  usage_cap integer CHECK (usage_cap IS NULL OR usage_cap > 0),
  effective_from timestamptz NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS restaurant_prices_item_idx ON restaurant_prices(restaurant_id, item_key, effective_from DESC, created_at DESC);

-- What an invoice charged, line by line. Never changed once the invoice is issued.
CREATE TABLE IF NOT EXISTS invoice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  position integer NOT NULL,
  item_key text NOT NULL,
  description text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  UNIQUE (invoice_id, position)
);

-- Charges waiting for the next invoice: pro rata additions mid-cycle.
CREATE TABLE IF NOT EXISTS billing_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  item_key text NOT NULL,
  description text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  invoice_id uuid REFERENCES invoices(id),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_adjustments_open_idx ON billing_adjustments(restaurant_id) WHERE invoice_id IS NULL;

DO $$
DECLARE
  owner_role text := current_user;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['restaurant_prices', 'invoice_lines', 'billing_adjustments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t)::regclass AND polname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id())', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t)::regclass AND polname = 'owner_all') THEN
      EXECUTE format('CREATE POLICY owner_all ON %I TO %I USING (true) WITH CHECK (true)', t, owner_role);
    END IF;
    EXECUTE format('REVOKE ALL ON %I FROM tableos_app', t);
  END LOOP;
END $$;

-- The list starts from today's plan prices (Starter, Growth, Chain as they are; levels 0) and 0 for every pack and add-on.
INSERT INTO price_list(item_key, monthly_paise, effective_from, reason, created_by)
SELECT p.id, p.price_paise_month, '2026-01-01T00:00:00Z', 'Starting price list', 'migration 069' FROM plans p
 WHERE NOT EXISTS (SELECT 1 FROM price_list l WHERE l.item_key = p.id);
INSERT INTO price_list(item_key, monthly_paise, effective_from, reason, created_by)
SELECT k, 0, '2026-01-01T00:00:00Z', 'Starting price list', 'migration 069'
  FROM unnest(ARRAY['cafe', 'outlet', 'bar', 'photo_menu_import', 'whatsapp_messages']) AS k
 WHERE NOT EXISTS (SELECT 1 FROM price_list l WHERE l.item_key = k);

-- Existing restaurants keep their current price until an admin changes it.
INSERT INTO restaurant_prices(restaurant_id, item_key, kind, monthly_paise, effective_from, reason, created_by)
SELECT s.restaurant_id, s.plan_id, 'locked', p.price_paise_month, '2026-01-01T00:00:00Z', 'Price when live pricing started', 'migration 069'
  FROM subscriptions s JOIN plans p ON p.id = s.plan_id
 WHERE NOT EXISTS (SELECT 1 FROM restaurant_prices x WHERE x.restaurant_id = s.restaurant_id AND x.item_key = s.plan_id);

-- Request inbox: the pro rata charge recorded when a feature is switched on mid-period, and why a request was declined.
ALTER TABLE feature_requests ADD COLUMN IF NOT EXISTS prorated_paise bigint CHECK (prorated_paise IS NULL OR prorated_paise >= 0);
ALTER TABLE feature_requests ADD COLUMN IF NOT EXISTS decline_note text CHECK (decline_note IS NULL OR length(decline_note) <= 500);
