-- rollback: DROP INDEX IF EXISTS orders_order_no_unique; ALTER TABLE orders DROP COLUMN order_no; DELETE FROM tables WHERE kind = 'counter' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.table_id = tables.id); ALTER TABLE tables DROP COLUMN kind;
-- Orders without a table (docs/features/feature-switches-spec.md section 8, Wave 0 task 0.4).
-- A counter order sits on a hidden "counter slot" (tables.kind = 'counter') so kitchen tickets, bills, sync and the
-- hub keep their table_id; it is shown by its order number (orders.order_no, per outlet and business date).
-- Slots are made when first needed, with ids derived from the outlet id (src/shared/counter.ts), so the cloud and a
-- Windows app working offline make the same rows.
-- safe-with-previous-app: yes (new columns with defaults; no slot exists until the new app makes one)
ALTER TABLE tables ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'table' CHECK (kind IN ('table', 'counter'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_no integer CHECK (order_no IS NULL OR order_no > 0);
CREATE UNIQUE INDEX IF NOT EXISTS orders_order_no_unique ON orders(outlet_id, business_date, order_no) WHERE order_no IS NOT NULL;
