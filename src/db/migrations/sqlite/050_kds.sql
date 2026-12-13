-- sqlite: foreign_keys off
-- Kitchen display screen on the hub: stations (from the cloud), a station per category, KOT states,
-- and the kitchen staff role. SQLite cannot change a CHECK, so staff is rebuilt (foreign keys are
-- off for this file only and checked before it commits).

CREATE TABLE IF NOT EXISTS kitchen_stations (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  late_minutes INTEGER NOT NULL DEFAULT 15,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
);

ALTER TABLE menu_categories ADD COLUMN station TEXT NOT NULL DEFAULT 'kitchen';

ALTER TABLE kitchen_tickets ADD COLUMN station TEXT NOT NULL DEFAULT 'kitchen';
ALTER TABLE kitchen_tickets ADD COLUMN kds_status TEXT NOT NULL DEFAULT 'new' CHECK (kds_status IN ('new', 'preparing', 'ready', 'served'));
ALTER TABLE kitchen_tickets ADD COLUMN preparing_at TEXT;
ALTER TABLE kitchen_tickets ADD COLUMN ready_at TEXT;
ALTER TABLE kitchen_tickets ADD COLUMN served_at TEXT;
-- Tickets sent before the KDS existed are already done; written without queuing a sync change.
INSERT OR REPLACE INTO hub_meta(key, value) VALUES ('applying', '1');
UPDATE kitchen_tickets SET kds_status = 'served', served_at = created_at WHERE served_at IS NULL;
DELETE FROM hub_meta WHERE key = 'applying';
CREATE INDEX IF NOT EXISTS kitchen_tickets_board_idx ON kitchen_tickets(outlet_id, created_at) WHERE kds_status <> 'served';
-- The sync triggers list the table's columns; they are rebuilt with the new ones on start.
DROP TRIGGER IF EXISTS sync_kitchen_tickets_insert;
DROP TRIGGER IF EXISTS sync_kitchen_tickets_update;

CREATE TABLE staff_new (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  outlet_id TEXT NOT NULL REFERENCES outlets(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'cashier', 'waiter', 'kitchen')),
  pin_hash TEXT NOT NULL,
  pin_lookup TEXT NOT NULL,
  user_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0
);
INSERT INTO staff_new SELECT id, restaurant_id, outlet_id, name, role, pin_hash, pin_lookup, user_id, active, created_at, updated_at, deleted_at, change_seq FROM staff;
DROP TABLE staff;
ALTER TABLE staff_new RENAME TO staff;
CREATE UNIQUE INDEX staff_pin_unique ON staff(outlet_id, pin_lookup) WHERE active = 1 AND deleted_at IS NULL;
