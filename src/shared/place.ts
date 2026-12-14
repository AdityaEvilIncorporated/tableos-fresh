/**
 * Where an order is: "Table T4", or "Order #12" for an order without a table. Counter orders carry the label "#<order no>"
 * (table labels never contain #, see LABEL_PATTERN in src/services/tables.ts). Safe in the browser.
 */
export const isOrderLabel = (label: string) => label.startsWith('#');
export const placeOf = (label: string) => (isOrderLabel(label) ? `Order ${label}` : `Table ${label}`);
/** SQL for the shown label of table `t` with order `o` (works in PostgreSQL and SQLite). */
export const PLACE_SQL = (t = 't', o = 'o') => `coalesce('#' || ${o}.order_no, ${t}.label)`;
