import type { SignedEntitlements } from '../shared/entitlements.ts';
/**
 * What moves between the cloud and an outlet hub.
 * Order matters: parents come before the rows that point at them.
 */

/** Rows the cloud owns and the hub receives (catalog, people, places). */
export const CATALOG_TABLES = ['staff', 'menu_categories', 'menu_items', 'item_variants', 'item_addons', 'tables', 'kitchen_stations'] as const;

/** Rows the hub writes while it is the outlet's single writer; sent up by sync and down by restore. */
export const OPERATIONAL_TABLES = [
  'shifts', 'orders', 'kitchen_tickets', 'order_items', 'bills', 'bill_lines',
  'payments', 'refunds', 'approvals', 'qr_orders', 'audit_log',
] as const;

/** Rows that are only ever added, never changed: a resent row is ignored. */
export const INSERT_ONLY: readonly string[] = ['audit_log'];

export const COUNTER_TABLES = ['invoice_counters', 'ticket_counters'] as const;

/** Conflict key per table; everything else is keyed by id. */
export const CONFLICT_KEY: Record<string, string[]> = {
  invoice_counters: ['outlet_id', 'fy'],
  ticket_counters: ['outlet_id', 'business_date'],
};
/** Counters only move forward: keep the larger value on both sides. */
export const COUNTER_COLUMN: Record<string, string> = { invoice_counters: 'last_seq', ticket_counters: 'last_no' };

/** Tables the hub may push (plus menu_items stock flags and outlet printer settings, see PARTIAL_PUSH). */
export const PUSH_TABLES = [...OPERATIONAL_TABLES, ...COUNTER_TABLES] as const;
export const PARTIAL_PUSH: Record<string, string[]> = {
  menu_items: ['out_of_stock'],
  outlets: ['printer_mode', 'printer_ip', 'printer_port', 'printer_tested_at'],
};

export interface SyncChange {
  changeId: string;
  entity: string;
  entityId: string;
  op: 'insert' | 'update' | 'delete';
  row: Record<string, unknown>;
}

export interface Snapshot {
  restaurant: Record<string, unknown>;
  outlet: Record<string, unknown>;
  terminal: Record<string, unknown>;
  rows: Record<string, Record<string, unknown>[]>;
  /** The signed entitlement snapshot for this Windows app (src/shared/entitlements.ts). */
  entitlements?: SignedEntitlements;
}
