-- Database management C5 and C6: hot-path indexes, hub status reports and sync conflict reports.
-- rollback: DROP TABLE sync_conflicts; DROP TABLE hub_status; DROP INDEX orders_outlet_date_idx, menu_items_restaurant_live_idx, tables_outlet_live_idx, staff_outlet_live_idx, sync_receipts_terminal_applied_idx, sync_receipts_applied_idx, print_jobs_created_idx, email_outbox_created_idx;
-- safe-with-previous-app: yes (new indexes and tables; older hubs send no status and still sync)

-- Indexes from docs/database-plan.md section 5. Tables are small at this stage, so a plain CREATE INDEX
-- inside the migration is fine; later indexes on big tables use the no-transaction marker and CONCURRENTLY.
CREATE INDEX IF NOT EXISTS orders_outlet_date_idx ON orders(outlet_id, business_date);
CREATE INDEX IF NOT EXISTS menu_items_restaurant_live_idx ON menu_items(restaurant_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tables_outlet_live_idx ON tables(outlet_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS staff_outlet_live_idx ON staff(outlet_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS sync_receipts_terminal_applied_idx ON sync_receipts(terminal_id, applied_at);
-- Retention deletes by age across all restaurants.
CREATE INDEX IF NOT EXISTS sync_receipts_applied_idx ON sync_receipts(applied_at);
CREATE INDEX IF NOT EXISTS print_jobs_created_idx ON print_jobs(created_at);
CREATE INDEX IF NOT EXISTS email_outbox_created_idx ON email_outbox(created_at);

-- What each Windows app last said about itself (one row per hub terminal).
CREATE TABLE IF NOT EXISTS hub_status (
  terminal_id uuid PRIMARY KEY REFERENCES terminals(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  app_version text NOT NULL DEFAULT '',
  queue_size integer NOT NULL DEFAULT 0 CHECK (queue_size >= 0),
  oldest_unsynced_at timestamptz,
  sqlite_bytes bigint,
  last_backup_at timestamptz,
  last_error text,
  reported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hub_status_outlet_idx ON hub_status(outlet_id);

-- Changes from a hub that did not apply cleanly, for support to review.
--   overwrote_newer: the hub's row replaced a cloud row that was changed later online (last write wins).
--   replaced_pc: changes a replaced PC still had unsent; kept here, never applied.
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  terminal_id uuid REFERENCES terminals(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('overwrote_newer', 'replaced_pc')),
  entity text NOT NULL,
  entity_id text NOT NULL,
  change_id uuid,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text
);
CREATE INDEX IF NOT EXISTS sync_conflicts_outlet_idx ON sync_conflicts(outlet_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS sync_conflicts_change_idx ON sync_conflicts(change_id, kind) WHERE change_id IS NOT NULL;

DO $$
DECLARE
  t text;
  owner_role text := current_user;
BEGIN
  FOREACH t IN ARRAY ARRAY['hub_status', 'sync_conflicts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id())', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'owner_all') THEN
      EXECUTE format('CREATE POLICY owner_all ON %I TO %I USING (true) WITH CHECK (true)', t, owner_role);
    END IF;
  END LOOP;
  -- Hubs write through their tenant: their own status and conflict rows only.
  GRANT SELECT, INSERT, UPDATE ON hub_status TO tableos_app;
  GRANT SELECT, INSERT ON sync_conflicts TO tableos_app;
END $$;
