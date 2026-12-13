-- Database management C4: archive, soft delete with a retention window, permanent delete, data exports.
-- rollback: DROP TABLE tenant_exports; ALTER TABLE restaurants DROP COLUMN archived_at, deleted_at, delete_after (after setting
-- rollback: archived/deleted rows back to suspended) and restore the old status CHECK; re-add the admin_audit_log FK without ON DELETE.
-- safe-with-previous-app: yes (widens a CHECK, adds nullable columns and a table)

-- 'draft' is reserved for fast onboarding (docs/onboarding-plan.md); archived and deleted are set from the control center.
ALTER TABLE restaurants DROP CONSTRAINT IF EXISTS restaurants_status_check;
ALTER TABLE restaurants ADD CONSTRAINT restaurants_status_check CHECK (status IN ('draft', 'active', 'suspended', 'archived', 'deleted'));
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delete_after timestamptz;

-- A permanently deleted restaurant keeps its admin audit rows; they lose the link but keep the name in target and details.
DO $$
BEGIN
  IF to_regclass('admin_audit_log') IS NOT NULL THEN
    ALTER TABLE admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_target_restaurant_id_fkey;
    ALTER TABLE admin_audit_log ADD CONSTRAINT admin_audit_log_target_restaurant_id_fkey
      FOREIGN KEY (target_restaurant_id) REFERENCES restaurants(id) ON DELETE SET NULL;
  END IF;
END $$;

-- Generated data exports (zip of CSV and JSON), downloadable for 7 days. Restaurant data: RLS; the POS role gets no access
-- (owners download through an owner-only endpoint that reads it as the control center role).
CREATE TABLE IF NOT EXISTS tenant_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  requested_by text NOT NULL,
  requested_kind text NOT NULL CHECK (requested_kind IN ('admin', 'owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  size_bytes integer NOT NULL,
  sha256 text NOT NULL,
  manifest jsonb NOT NULL,
  file bytea,
  downloads integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tenant_exports_restaurant_idx ON tenant_exports(restaurant_id, created_at DESC);
ALTER TABLE tenant_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_exports FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'tenant_exports'::regclass AND polname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON tenant_exports TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'tenant_exports'::regclass AND polname = 'owner_all') THEN
    EXECUTE format('CREATE POLICY owner_all ON tenant_exports TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
REVOKE ALL ON tenant_exports FROM tableos_app;
