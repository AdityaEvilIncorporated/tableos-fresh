/** Tables owned by a restaurant (row-level security in PostgreSQL, also present in the SQLite hub). */
export const OUTLET_TABLES = [
  'restaurants', 'outlets', 'staff', 'terminals', 'staff_sessions',
  'menu_categories', 'menu_items', 'item_variants', 'item_addons', 'tables',
  'orders', 'kitchen_tickets', 'order_items', 'shifts', 'bills', 'bill_lines',
  'payments', 'refunds', 'approvals', 'invoice_counters', 'ticket_counters',
  'print_jobs', 'qr_orders', 'audit_log', 'kitchen_stations',
] as const;

/** Cloud-only tables with restaurant_id (also under row-level security). */
export const CLOUD_TENANT_TABLES = [
  'restaurant_members', 'invitations',
  'restaurant_addons', 'feature_overrides', 'feature_settings', 'feature_requests', 'feature_snapshots',
] as const;
