-- rollback: DELETE FROM restaurant_addons WHERE addon_key = 'grandfathered' AND approved_by = 'migration 062'.
-- Grandfathered: every restaurant that exists when feature switches ship keeps every feature that is built
-- (the list is in the registry; src/shared/features.ts GRANDFATHERED). Restaurants made later get a level instead.
-- safe-with-previous-app: yes (adds rows the previous app does not read)

INSERT INTO restaurant_addons(restaurant_id, addon_key, approved_by, approved_at)
SELECT r.id, 'grandfathered', 'migration 062', now()
  FROM restaurants r
 WHERE NOT EXISTS (SELECT 1 FROM restaurant_addons a WHERE a.restaurant_id = r.id AND a.addon_key = 'grandfathered');
