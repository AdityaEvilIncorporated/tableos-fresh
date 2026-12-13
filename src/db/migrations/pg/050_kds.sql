-- Phase 2 item 5: kitchen display screen (stations, a station per category, one KOT per station, KOT states, kitchen staff role).
-- rollback: DROP TABLE kitchen_stations; ALTER TABLE kitchen_tickets DROP COLUMN station, DROP COLUMN kds_status, DROP COLUMN preparing_at, DROP COLUMN ready_at, DROP COLUMN served_at; ALTER TABLE menu_categories DROP COLUMN station; move kitchen staff to another role, then restore staff_role_check without 'kitchen'.
-- safe-with-previous-app: yes (adds a table and columns with defaults; widens the staff role CHECK; old app never writes 'kitchen')

CREATE TABLE IF NOT EXISTS kitchen_stations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  outlet_id uuid NOT NULL REFERENCES outlets(id),
  code text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{1,11}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
  late_minutes integer NOT NULL DEFAULT 15 CHECK (late_minutes BETWEEN 1 AND 120),
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS kitchen_stations_code_unique ON kitchen_stations(outlet_id, code) WHERE deleted_at IS NULL;

ALTER TABLE menu_categories ADD COLUMN IF NOT EXISTS station text NOT NULL DEFAULT 'kitchen';

ALTER TABLE kitchen_tickets
  ADD COLUMN IF NOT EXISTS station text NOT NULL DEFAULT 'kitchen',
  ADD COLUMN IF NOT EXISTS kds_status text NOT NULL DEFAULT 'new' CHECK (kds_status IN ('new', 'preparing', 'ready', 'served')),
  ADD COLUMN IF NOT EXISTS preparing_at timestamptz,
  ADD COLUMN IF NOT EXISTS ready_at timestamptz,
  ADD COLUMN IF NOT EXISTS served_at timestamptz;
-- Tickets sent before the KDS existed are already done.
UPDATE kitchen_tickets SET kds_status = 'served', served_at = created_at WHERE served_at IS NULL;
CREATE INDEX IF NOT EXISTS kitchen_tickets_board_idx ON kitchen_tickets(outlet_id, created_at) WHERE kds_status <> 'served';

ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_role_check;
ALTER TABLE staff ADD CONSTRAINT staff_role_check CHECK (role IN ('owner', 'manager', 'cashier', 'waiter', 'kitchen'));

DO $$
DECLARE
  owner_role text := current_user;
BEGIN
  ALTER TABLE kitchen_stations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE kitchen_stations FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON kitchen_stations TO tableos_app
    USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  EXECUTE format('CREATE POLICY owner_all ON kitchen_stations TO %I USING (true) WITH CHECK (true)', owner_role);
  GRANT SELECT, INSERT, UPDATE, DELETE ON kitchen_stations TO tableos_app;
END $$;
