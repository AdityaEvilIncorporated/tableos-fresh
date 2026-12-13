-- Control center v2: admin roles, admin audit log, internal notes, dashboard indexes.
-- Rollback: DROP TABLE admin_notes, admin_audit_log, admin_accounts; DROP the four indexes below.

-- Admin roles. A user with role 'admin' and no row here is treated as a super admin (older accounts).
CREATE TABLE IF NOT EXISTS admin_accounts (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'super_admin' CHECK (role IN ('super_admin', 'support')),
  disabled_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO admin_accounts(user_id, role)
  SELECT id, 'super_admin' FROM "user" WHERE role = 'admin'
  ON CONFLICT (user_id) DO NOTHING;

-- What admins did. Never changed or removed by the app; the app role has no access at all.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id text,
  actor_email text NOT NULL,
  action text NOT NULL,
  target_restaurant_id uuid REFERENCES restaurants(id),
  target text NOT NULL DEFAULT '',
  summary text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_log_restaurant_idx ON admin_audit_log(target_restaurant_id, created_at DESC);
REVOKE ALL ON admin_audit_log FROM tableos_app;

-- Internal notes about a restaurant. Restaurant data, so row-level security applies, but owners never read them:
-- the app role gets no grants.
CREATE TABLE IF NOT EXISTS admin_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  author_user_id text,
  author_email text NOT NULL,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_notes_restaurant_idx ON admin_notes(restaurant_id, created_at DESC);
DO $$
DECLARE owner_role text := current_user;
BEGIN
  ALTER TABLE admin_notes ENABLE ROW LEVEL SECURITY;
  ALTER TABLE admin_notes FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'admin_notes'::regclass AND polname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON admin_notes TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'admin_notes'::regclass AND polname = 'owner_all') THEN
    EXECUTE format('CREATE POLICY owner_all ON admin_notes TO %I USING (true) WITH CHECK (true)', owner_role);
  END IF;
END $$;
REVOKE ALL ON admin_notes FROM tableos_app;

-- Dashboard figures per restaurant.
CREATE INDEX IF NOT EXISTS orders_restaurant_date_idx ON orders(restaurant_id, business_date);
CREATE INDEX IF NOT EXISTS bills_restaurant_date_idx ON bills(restaurant_id, business_date);
CREATE INDEX IF NOT EXISTS print_jobs_restaurant_created_idx ON print_jobs(restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS terminals_restaurant_seen_idx ON terminals(restaurant_id, last_seen_at DESC);
