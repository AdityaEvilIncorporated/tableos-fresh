/** Permissions by staff role (spec: Common rules > Permissions). */
export type StaffRole = 'owner' | 'manager' | 'cashier' | 'waiter';

export const PERMISSIONS = [
  'orders.take', 'stock.mark', 'qr.decide', 'bill.issue', 'payment.record', 'shift.manage',
  'discount.apply', 'bill.void', 'bill.refund', 'approval.give', 'reports.view',
  'menu.manage', 'tables.manage', 'staff.manage', 'printer.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const WAITER: Permission[] = ['orders.take', 'stock.mark', 'qr.decide'];
const CASHIER: Permission[] = [...WAITER, 'bill.issue', 'payment.record', 'shift.manage'];
const MANAGER: Permission[] = [...CASHIER, 'discount.apply', 'bill.void', 'bill.refund', 'approval.give', 'reports.view'];
const OWNER: Permission[] = [...MANAGER, 'menu.manage', 'tables.manage', 'staff.manage', 'printer.manage'];

export const ROLE_PERMISSIONS: Record<StaffRole, Permission[]> = { waiter: WAITER, cashier: CASHIER, manager: MANAGER, owner: OWNER };

export const can = (role: StaffRole, p: Permission) => ROLE_PERMISSIONS[role].includes(p);

/** What the refused action is, for "<Role>s cannot <action>. Ask a manager or owner." */
const ACTION: Record<Permission, string> = {
  'orders.take': 'take orders',
  'stock.mark': 'mark items out of stock',
  'qr.decide': 'accept or reject QR orders',
  'bill.issue': 'issue bills',
  'payment.record': 'record payments',
  'shift.manage': 'open or close shifts',
  'discount.apply': 'apply discounts',
  'bill.void': 'void bills',
  'bill.refund': 'refund bills',
  'approval.give': 'approve discounts, voids or refunds',
  'reports.view': 'open reports',
  'menu.manage': 'change the menu',
  'tables.manage': 'change tables',
  'staff.manage': 'manage staff',
  'printer.manage': 'change printer settings',
};

const OWNER_ONLY: Permission[] = ['menu.manage', 'tables.manage', 'staff.manage', 'printer.manage'];

export function refusal(role: StaffRole, p: Permission): string {
  if (OWNER_ONLY.includes(p)) return `Only the owner can ${ACTION[p]}.`;
  const who = `${role[0].toUpperCase()}${role.slice(1)}s`;
  return `${who} cannot ${ACTION[p]}. Ask a manager or owner.`;
}

/** Plain names for the role table on the Staff screen. */
export const PERMISSION_LABEL: Record<Permission, string> = {
  'orders.take': 'Take orders, send to kitchen, move and merge tables, cancel sent items',
  'stock.mark': 'Mark items out of stock or back in stock',
  'qr.decide': 'Accept or reject QR orders',
  'bill.issue': 'Issue bills',
  'payment.record': 'Record payments and refunds',
  'shift.manage': 'Open and close cash shifts',
  'discount.apply': 'Give discounts without approval',
  'bill.void': 'Void bills without approval',
  'bill.refund': 'Refund bills without approval',
  'approval.give': 'Approve discounts, voids and refunds with their PIN',
  'reports.view': 'See reports, the day summary and the activity log',
  'menu.manage': 'Change the menu',
  'tables.manage': 'Add and change tables, download QR codes',
  'staff.manage': 'Add and change staff',
  'printer.manage': 'Change printer settings',
};
