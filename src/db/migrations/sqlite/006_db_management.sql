-- Twin of pg 032 and 033: sync epoch on outlets; archive and delete dates on restaurants.
-- rollback: forward fix only (SQLite drops columns only by rebuilding the table); the columns are unused when empty.
ALTER TABLE outlets ADD COLUMN sync_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outlets ADD COLUMN sync_epoch_since TEXT;
ALTER TABLE restaurants ADD COLUMN archived_at TEXT;
ALTER TABLE restaurants ADD COLUMN deleted_at TEXT;
ALTER TABLE restaurants ADD COLUMN delete_after TEXT;
