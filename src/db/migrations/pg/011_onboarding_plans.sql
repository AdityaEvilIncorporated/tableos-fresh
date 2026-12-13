-- Fast onboarding (docs/onboarding-plan.md) and plans and subscriptions (docs/v2-spec.md section 4).
-- Rollback: (only before any draft or GSTIN-less restaurant exists)
-- rollback: DROP TABLE payment_records, invoices, usage_snapshots, subscriptions, plans, onboarding, onboarding_templates;
-- rollback: ALTER TABLE orders DROP COLUMN is_test; ALTER TABLE bills DROP COLUMN is_test; ALTER TABLE invitations DROP COLUMN token_enc;
-- rollback: ALTER TABLE restaurants DROP COLUMN city, owner_name, owner_phone, owner_email, gst_registered, service_charge_pct, packaging_charge_paise;
-- rollback: restore NOT NULL on restaurants.gstin/fssai, the old restaurants status check and the old admin_accounts role check.
-- Every change here is additive or relaxes a constraint, so the previous release keeps working on this schema.

-- ---------- restaurants: drafts, optional GSTIN/FSSAI until go-live, owner contact, charges ----------
ALTER TABLE restaurants ALTER COLUMN gstin DROP NOT NULL;
ALTER TABLE restaurants ALTER COLUMN fssai DROP NOT NULL;
ALTER TABLE restaurants DROP CONSTRAINT IF EXISTS restaurants_status_check;
ALTER TABLE restaurants ADD CONSTRAINT restaurants_status_check CHECK (status IN ('draft', 'active', 'suspended'));
ALTER TABLE restaurants
  ADD COLUMN IF NOT EXISTS city text,
  ADD COLUMN IF NOT EXISTS owner_name text,
  ADD COLUMN IF NOT EXISTS owner_phone text,
  ADD COLUMN IF NOT EXISTS owner_email text,
  ADD COLUMN IF NOT EXISTS gst_registered boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS service_charge_pct numeric(4, 2) NOT NULL DEFAULT 0 CHECK (service_charge_pct BETWEEN 0 AND 20),
  ADD COLUMN IF NOT EXISTS packaging_charge_paise integer NOT NULL DEFAULT 0 CHECK (packaging_charge_paise BETWEEN 0 AND 100000);

-- Invite links can be sent again unchanged: the token is kept encrypted with the server's auth secret.
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS token_enc text;

-- Onboarding agents: a narrower admin role.
ALTER TABLE admin_accounts DROP CONSTRAINT IF EXISTS admin_accounts_role_check;
ALTER TABLE admin_accounts ADD CONSTRAINT admin_accounts_role_check CHECK (role IN ('super_admin', 'support', 'agent'));

-- Training mode: the wizard's test order and bill. Left out of reports and removed at Go live.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE bills ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- ---------- templates (global, control center only) ----------
CREATE TABLE IF NOT EXISTS onboarding_templates (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{2,30}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  data jsonb NOT NULL,
  builtin boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 100,
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON onboarding_templates FROM tableos_app;

-- ---------- plans (global) ----------
-- NULL limit = unlimited.
CREATE TABLE IF NOT EXISTS plans (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9_]{2,30}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  max_outlets integer CHECK (max_outlets IS NULL OR max_outlets > 0),
  max_staff integer CHECK (max_staff IS NULL OR max_staff > 0),
  max_tills integer CHECK (max_tills IS NULL OR max_tills > 0),
  price_paise_month bigint NOT NULL DEFAULT 0 CHECK (price_paise_month >= 0),
  trial_days integer NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 0 AND 90),
  active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO plans(id, name, max_outlets, max_staff, max_tills, price_paise_month, trial_days, position) VALUES
  ('starter', 'Starter', 1, 10, 2, 99900, 14, 1),
  ('growth', 'Growth', 3, 40, 8, 249900, 14, 2),
  ('chain', 'Chain', NULL, NULL, NULL, 599900, 14, 3)
ON CONFLICT (id) DO NOTHING;
REVOKE ALL ON plans FROM tableos_app;

-- ---------- per-restaurant tables ----------
-- One row per restaurant created through the v2 flow. Stages: draft, created, owner_joined, setup, test_bill_done, live, confirmed.
CREATE TABLE IF NOT EXISTS onboarding (
  restaurant_id uuid PRIMARY KEY REFERENCES restaurants(id),
  stage text NOT NULL DEFAULT 'created'
    CHECK (stage IN ('draft', 'created', 'owner_joined', 'setup', 'test_bill_done', 'live', 'confirmed')),
  stage_started_at timestamptz NOT NULL DEFAULT now(),
  template_key text,
  template_version integer,
  template_data jsonb NOT NULL DEFAULT '{}',
  assigned_agent_id text,
  created_by_email text,
  unprepared boolean NOT NULL DEFAULT false,
  steps jsonb NOT NULL DEFAULT '{}',
  printer_virtual_ok boolean NOT NULL DEFAULT false,
  blocked_reason text,
  blocked_at timestamptz,
  stage_times jsonb NOT NULL DEFAULT '{}',
  care jsonb NOT NULL DEFAULT '{}',
  stuck_alerted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS onboarding_stage_idx ON onboarding(stage, stage_started_at);

-- Plan of a restaurant. A restaurant without a row (v1 and seeded restaurants) is unlimited and active.
CREATE TABLE IF NOT EXISTS subscriptions (
  restaurant_id uuid PRIMARY KEY REFERENCES restaurants(id),
  plan_id text NOT NULL REFERENCES plans(id),
  status text NOT NULL DEFAULT 'trial' CHECK (status IN ('trial', 'active', 'grace', 'read_only', 'cancelled')),
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  grace_days integer NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 60),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_snapshots (
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  day date NOT NULL,
  outlets integer NOT NULL,
  staff integer NOT NULL,
  tills integer NOT NULL,
  bills integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (restaurant_id, day)
);

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  number text NOT NULL UNIQUE,
  plan_id text NOT NULL REFERENCES plans(id),
  period_start date NOT NULL,
  period_end date NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'paid', 'void')),
  due_at timestamptz NOT NULL,
  paid_at timestamptz,
  created_by_email text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invoices_restaurant_idx ON invoices(restaurant_id, created_at DESC);

-- Payments against invoices. Kept apart from invoices so a payment gateway can write here later.
CREATE TABLE IF NOT EXISTS payment_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  method text NOT NULL CHECK (method IN ('upi', 'bank_transfer', 'cash', 'cheque', 'card', 'gateway')),
  reference text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'gateway')),
  recorded_by_email text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_records_invoice_idx ON payment_records(invoice_id);

DO $$
DECLARE
  t text;
  owner_role text := current_user;
BEGIN
  FOREACH t IN ARRAY ARRAY['onboarding', 'subscriptions', 'usage_snapshots', 'invoices', 'payment_records'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = t::regclass AND polname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id())', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = t::regclass AND polname = 'owner_all') THEN
      EXECUTE format('CREATE POLICY owner_all ON %I TO %I USING (true) WITH CHECK (true)', t, owner_role);
    END IF;
    EXECUTE format('REVOKE ALL ON %I FROM tableos_app', t);
  END LOOP;
END $$;
-- The owner's wizard reads and saves its own progress; the POS reads its plan for banners and limits.
GRANT SELECT, UPDATE (steps, stage, stage_started_at, stage_times, printer_virtual_ok, updated_at) ON onboarding TO tableos_app;
GRANT SELECT ON subscriptions TO tableos_app;
