-- Database management C3: after a cloud restore, hubs send their rows again from the restore point.
-- rollback: ALTER TABLE outlets DROP COLUMN sync_epoch, DROP COLUMN sync_epoch_since;
-- safe-with-previous-app: yes (new columns with defaults; older hubs ignore them)
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS sync_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS sync_epoch_since timestamptz;
