-- Same columns as PostgreSQL 064_counter_orders.sql (orders without a table). Counter slots are made when first
-- needed, with the same ids as the cloud's (src/shared/counter.ts).
ALTER TABLE tables ADD COLUMN kind TEXT NOT NULL DEFAULT 'table' CHECK (kind IN ('table', 'counter'));
ALTER TABLE orders ADD COLUMN order_no INTEGER CHECK (order_no IS NULL OR order_no > 0);
CREATE UNIQUE INDEX IF NOT EXISTS orders_order_no_unique ON orders(outlet_id, business_date, order_no) WHERE order_no IS NOT NULL;
