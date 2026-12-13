-- rollback: DROP TABLE feature_snapshots, feature_kill_switches, feature_requests, feature_settings, feature_overrides, restaurant_addons, plan_features; ALTER TABLE restaurants DROP COLUMN business_type, DROP COLUMN level_id, DROP COLUMN feature_version.
-- Feature switches (docs/features/feature-switches-spec.md section 3): what a plan includes, packs and add-ons,
-- admin overrides, restaurant and outlet switches, owner requests, platform kill switches and hub snapshots.
-- safe-with-previous-app: yes (new tables, nullable columns and a column with a default)

-- What a plan includes (level plans) and numeric limits (limit_outlets, limit_staff, limit_tills). Control center only.
CREATE TABLE IF NOT EXISTS plan_features (
  plan_id text NOT NULL REFERENCES plans(id),
  feature_key text NOT NULL CHECK (feature_key ~ '^[a-z0-9_]{2,60}$'),
  enabled boolean NOT NULL DEFAULT true,
  limit_value integer CHECK (limit_value IS NULL OR limit_value > 0),
  PRIMARY KEY (plan_id, feature_key)
);
REVOKE ALL ON plan_features FROM tableos_app;

ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS business_type text CHECK (business_type IN ('cafe', 'dhaba', 'fine_dining', 'qsr', 'bar'));
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS level_id text REFERENCES plans(id);
-- Bumped on every feature change; the hub snapshot carries it.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS feature_version integer NOT NULL DEFAULT 0;

-- Paid packs (cafe, outlet, bar), usage add-ons (by feature key) and the Grandfathered entitlement.
CREATE TABLE IF NOT EXISTS restaurant_addons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  addon_key text NOT NULL CHECK (addon_key ~ '^[a-z0-9_]{2,60}$'),
  started_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  monthly_paise bigint CHECK (monthly_paise IS NULL OR monthly_paise >= 0),
  usage_rate_paise bigint CHECK (usage_rate_paise IS NULL OR usage_rate_paise >= 0),
  usage_cap integer CHECK (usage_cap IS NULL OR usage_cap > 0),
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS restaurant_addons_restaurant_idx ON restaurant_addons(restaurant_id);

-- Admin decisions that beat the plan, with a reason and an optional end. NULL outlet = whole restaurant.
CREATE TABLE IF NOT EXISTS feature_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid REFERENCES outlets(id),
  feature_key text NOT NULL CHECK (feature_key ~ '^[a-z0-9_]{2,60}$'),
  enabled boolean NOT NULL,
  limit_value integer CHECK (limit_value IS NULL OR limit_value > 0),
  expires_at timestamptz,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS feature_overrides_unique
  ON feature_overrides(restaurant_id, coalesce(outlet_id, '00000000-0000-0000-0000-000000000000'::uuid), feature_key);

-- The restaurant and outlet switch, set by TableOS staff (the owner can only request). Missing row = on.
CREATE TABLE IF NOT EXISTS feature_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid REFERENCES outlets(id),
  feature_key text NOT NULL CHECK (feature_key ~ '^[a-z0-9_]{2,60}$'),
  enabled boolean NOT NULL,
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'preset', 'request', 'migration'))
);
CREATE UNIQUE INDEX IF NOT EXISTS feature_settings_unique
  ON feature_settings(restaurant_id, coalesce(outlet_id, '00000000-0000-0000-0000-000000000000'::uuid), feature_key);

-- Owner requests for a feature, quoted and decided by TableOS staff.
CREATE TABLE IF NOT EXISTS feature_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid REFERENCES outlets(id),
  feature_key text NOT NULL CHECK (feature_key ~ '^[a-z0-9_]{2,60}$'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'quoted', 'accepted', 'declined', 'done')),
  requested_by text NOT NULL,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  quote_monthly_paise bigint CHECK (quote_monthly_paise IS NULL OR quote_monthly_paise >= 0),
  quote_usage_paise bigint CHECK (quote_usage_paise IS NULL OR quote_usage_paise >= 0),
  owner_approved_at timestamptz,
  owner_approved_by text,
  owner_approval_how text,
  decided_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feature_requests_open_idx ON feature_requests(status, created_at);

-- Platform kill switch: not tenant data, super admins only.
CREATE TABLE IF NOT EXISTS feature_kill_switches (
  feature_key text PRIMARY KEY CHECK (feature_key ~ '^[a-z0-9_]{2,60}$'),
  killed boolean NOT NULL DEFAULT true,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON feature_kill_switches FROM tableos_app;

-- What the outlet hub receives (signed in Wave 0 task 0.3).
CREATE TABLE IF NOT EXISTS feature_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  version integer NOT NULL,
  payload jsonb NOT NULL,
  signature text NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS feature_snapshots_outlet_idx ON feature_snapshots(outlet_id, issued_at DESC);

-- Row-level security as on the other tenant tables. The app role reads its own restaurant's rows
-- and adds requests; only the control center (owner and admin roles) writes switches, overrides and add-ons.
DO $$
DECLARE
  owner_role text := current_user;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['restaurant_addons', 'feature_overrides', 'feature_settings', 'feature_requests', 'feature_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t)::regclass AND polname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id())', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t)::regclass AND polname = 'owner_all') THEN
      EXECUTE format('CREATE POLICY owner_all ON %I TO %I USING (true) WITH CHECK (true)', t, owner_role);
    END IF;
    EXECUTE format('REVOKE ALL ON %I FROM tableos_app', t);
    EXECUTE format('GRANT SELECT ON %I TO tableos_app', t);
  END LOOP;
  GRANT INSERT ON feature_requests TO tableos_app;
END $$;
