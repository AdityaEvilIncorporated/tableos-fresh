-- A table normally has one live order (the table row lock guarantees it), but after a hub is restored
-- from an older backup, sync can bring back a billed order next to one taken since. Both are kept.
DROP INDEX IF EXISTS orders_one_live_per_table;
CREATE INDEX IF NOT EXISTS orders_live_by_table ON orders(table_id, created_at) WHERE status IN ('open', 'billed');
