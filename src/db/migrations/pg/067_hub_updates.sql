-- rollback: DROP TABLE IF EXISTS hub_update_rings, hub_update_rollouts; (policies go with the table)
-- Staged rollout of Windows app updates (Wave 0 task 0.6). A released version reaches a restaurant's Windows app only
-- once its rollout covers the restaurant; the decision travels in the signed entitlement snapshot. Control center only.
-- safe-with-previous-app: yes (new tables)

-- One row per released version: the share of restaurants that may install it, or paused for everyone.
CREATE TABLE IF NOT EXISTS hub_update_rollouts (
  version text PRIMARY KEY CHECK (version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}(-[0-9A-Za-z.]{1,20})?$'),
  percent integer NOT NULL CHECK (percent BETWEEN 0 AND 100),
  paused boolean NOT NULL DEFAULT false,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON hub_update_rollouts FROM tableos_app;

-- Restaurants taken out of the normal order: early (every rollout that is not paused, from 0 per cent) or hold (none).
CREATE TABLE IF NOT EXISTS hub_update_rings (
  restaurant_id uuid PRIMARY KEY REFERENCES restaurants(id) ON DELETE CASCADE,
  ring text NOT NULL CHECK (ring IN ('early', 'hold')),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON hub_update_rings FROM tableos_app;

-- Holds a restaurant id, so row-level security like every such table (the app role has no grant anyway).
DO $$
DECLARE
  owner_role text := current_user;
BEGIN
  ALTER TABLE hub_update_rings ENABLE ROW LEVEL SECURITY;
  ALTER TABLE hub_update_rings FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.hub_update_rings'::regclass AND polname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON hub_update_rings TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.hub_update_rings'::regclass AND polname = 'owner_all') THEN
    EXECUTE format('CREATE POLICY owner_all ON hub_update_rings TO %I USING (true) WITH CHECK (true)', owner_role);
  END IF;
  REVOKE ALL ON hub_update_rings FROM tableos_app;
END $$;
