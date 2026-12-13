import type { Context, MiddlewareHandler } from 'hono';
import { formatPaise } from '../../core/money.ts';
import { withTenant } from '../../db/tenant.ts';
import { recordAudit } from '../../services/audit.ts';
import type { AppEnv } from '../app.ts';
import { resolvePos, type PosContext } from './pos.ts';

type Json = Record<string, any>;

interface Rule {
  method: string;
  path: RegExp;
  action: string | ((req: Json, res: Json) => string);
  entity: string;
  /** Entity id: the path's id unless given. */
  id?: (res: Json, param: string | undefined) => string | undefined;
  summary?: (req: Json, res: Json) => string;
  /** Request fields kept in the entry. PINs and approver PINs are never kept. */
  keep?: string[];
}

const ID = '([0-9a-fA-F-]{36})';
const p = (s: string) => new RegExp(`^/api${s.replace(/:id/g, ID)}$`);

/**
 * What goes into the activity log: money, cancellations, stock, staff, menu, tables, printer
 * settings, shifts and QR decisions. Adding items and sending tickets are left out (they are
 * on the tickets themselves).
 */
export const AUDIT_RULES: Rule[] = [
  { method: 'POST', path: p('/tables/:id/bill'), action: 'bill.issued', entity: 'bill', id: (r) => r.bill?.id,
    summary: (_q, r) => `Bill ${r.bill?.invoice} issued for ${formatPaise(r.bill?.total ?? 0)}${r.bill?.discount ? ` with a discount of ${formatPaise(r.bill.discount)}` : ''}.` ,
    keep: ['discount'] },
  { method: 'POST', path: p('/bills/:id/payments'), action: 'payment.recorded', entity: 'bill',
    summary: (q, r) => `Payment for bill ${r.bill?.invoice} recorded (${String(q.method ?? '').toUpperCase() || 'cash'}${q.amount ? `, ${formatPaise(Number(q.amount))}` : ''}).`,
    keep: ['method', 'amount', 'reference'] },
  { method: 'POST', path: p('/bills/:id/void'), action: 'bill.voided', entity: 'bill',
    summary: (q, r) => `Bill ${r.bill?.invoice} voided${q.reason ? `. Reason: ${q.reason}` : ''}.`, keep: ['reason'] },
  { method: 'POST', path: p('/bills/:id/refund'), action: 'bill.refunded', entity: 'bill',
    summary: (q, r) => `${String(r.message ?? 'Refund recorded.').replace(/\.$/, '')} on bill ${r.bill?.invoice}${q.reason ? `. Reason: ${q.reason}` : ''}.`,
    keep: ['amount', 'method', 'reason'] },
  { method: 'POST', path: p('/order-items/:id/cancel'), action: 'item.cancelled', entity: 'order_item', keep: ['reason'] },
  { method: 'DELETE', path: p('/order-items/:id'), action: 'item.removed', entity: 'order_item' },
  { method: 'POST', path: p('/tables/:id/move'), action: 'order.moved', entity: 'table' },
  { method: 'POST', path: p('/tables/:id/merge'), action: 'order.merged', entity: 'table' },
  { method: 'POST', path: p('/qr-orders/:id/accept'), action: 'qr.accepted', entity: 'qr_order' },
  { method: 'POST', path: p('/qr-orders/:id/reject'), action: 'qr.rejected', entity: 'qr_order',
    summary: (q) => `QR order rejected${q.reason ? `. Reason: ${q.reason}` : '.'}`, keep: ['reason'] },
  { method: 'PATCH', path: p('/menu/items/:id/stock'), action: (q) => (q.outOfStock === false ? 'stock.in' : 'stock.out'), entity: 'menu_item', id: (r) => r.item?.id },
  { method: 'POST', path: p('/menu/items'), action: 'menu.item_added', entity: 'menu_item', id: (r) => r.item?.id },
  { method: 'PATCH', path: p('/menu/items/:id'), action: 'menu.item_changed', entity: 'menu_item',
    summary: (_q, r) => `${r.item?.name ?? 'Item'} changed.`, keep: ['name', 'pricePaise', 'gstRate'] },
  { method: 'DELETE', path: p('/menu/items/:id'), action: 'menu.item_deleted', entity: 'menu_item' },
  { method: 'PUT', path: p('/menu/items/:id/override'), action: 'menu.override_changed', entity: 'menu_item',
    summary: (_q, r) => `${r.message ?? 'Outlet price changed.'}`, keep: ['pricePaise', 'gstRate', 'available'] },
  { method: 'DELETE', path: p('/menu/items/:id/override'), action: 'menu.override_cleared', entity: 'menu_item' },
  { method: 'POST', path: p('/categories'), action: 'menu.category_added', entity: 'menu_category', id: (r) => r.category?.id },
  { method: 'PATCH', path: p('/categories/:id'), action: 'menu.category_changed', entity: 'menu_category',
    summary: (_q, r) => `Category ${r.category?.name ?? ''} changed.` },
  { method: 'DELETE', path: p('/categories/:id'), action: 'menu.category_deleted', entity: 'menu_category' },
  { method: 'POST', path: p('/menu/import'), action: 'menu.imported', entity: 'menu',
    summary: (_q, r) => `${r.message ?? 'Menu imported'} (${r.items} items).` },
  { method: 'POST', path: p('/menu/import/rows'), action: 'menu.imported', entity: 'menu',
    summary: (q, r) => `${r.message ?? 'Menu imported'} (${r.items} items, from ${q.source === 'photo' ? 'a checked photo' : q.source ?? 'a file'}).`,
    keep: ['source', 'scope'] },
  { method: 'PUT', path: p('/setup/details'), action: 'setup.details_saved', entity: 'restaurant', summary: () => 'Restaurant details saved in setup.' },
  { method: 'POST', path: p('/setup/printer/virtual'), action: 'setup.virtual_printer', entity: 'outlet', summary: () => 'Chose the virtual printer for now.' },
  { method: 'POST', path: p('/setup/test-bill'), action: 'setup.test_bill', entity: 'bill', id: (r) => r.bill?.id,
    summary: (_q, r) => `Test bill ${r.bill?.invoice} made (not a tax invoice).` },
  { method: 'POST', path: p('/setup/go-live'), action: 'setup.went_live', entity: 'restaurant',
    summary: (_q, r) => `Went live. ${r.removedTestBills ?? 0} test bill(s) removed.` },
  { method: 'POST', path: p('/tables'), action: 'table.added', entity: 'table', id: (r) => r.table?.id },
  { method: 'POST', path: p('/tables/bulk'), action: 'table.bulk_added', entity: 'table',
    summary: (_q, r) => `${r.message ?? 'Tables added.'} (${(r.tables ?? []).map((t: { label: string }) => t.label).join(', ').slice(0, 300)})` },
  { method: 'POST', path: p('/staff/bulk'), action: 'staff.bulk_added', entity: 'staff',
    summary: (_q, r) => `${(r.staff ?? []).map((x: { name: string; role: string }) => `${x.name} (${x.role})`).join(', ')} added with new PINs.` },
  { method: 'PATCH', path: p('/tables/:id'), action: 'table.changed', entity: 'table', summary: (_q, r) => `Table ${r.table?.label ?? ''} changed.` },
  { method: 'DELETE', path: p('/tables/:id'), action: 'table.deleted', entity: 'table' },
  { method: 'POST', path: p('/staff'), action: 'staff.added', entity: 'staff', id: (r) => r.staff?.id,
    summary: (_q, r) => `${r.staff?.name} added as ${r.staff?.role}.`, keep: ['role'] },
  { method: 'PATCH', path: p('/staff/:id'), action: 'staff.changed', entity: 'staff',
    summary: (q, r) => {
      const what = [q.name !== undefined && 'name', q.role !== undefined && `role (now ${r.staff?.role})`, q.pin !== undefined && 'PIN',
        q.active === false && 'deactivated', q.active === true && 'reactivated'].filter(Boolean);
      return `${r.staff?.name ?? 'Staff member'}: ${what.join(', ') || 'saved'}.`;
    },
    keep: ['role', 'active'] },
  { method: 'PUT', path: p('/kds/stations'), action: 'kds.stations_changed', entity: 'outlet',
    summary: (_q, r) => `${r.message ?? 'Kitchen stations saved.'}` },
  { method: 'PUT', path: p('/kds/categories/:id/station'), action: 'menu.category_station', entity: 'menu_category',
    summary: (_q, r) => `${r.message ?? 'Category station changed.'}`, keep: ['station'] },
  { method: 'PUT', path: p('/settings/printer'), action: 'printer.changed', entity: 'outlet',
    summary: (_q, r) => `Printer set to ${r.mode === 'network' ? `network ${r.ip}:${r.port}` : 'virtual'}.`, keep: ['mode', 'ip', 'port'] },
  { method: 'POST', path: p('/shifts/open'), action: 'shift.opened', entity: 'shift', id: (r) => r.shift?.id,
    summary: (_q, r) => `Shift opened with ${formatPaise(r.shift?.opening ?? 0)} cash.` },
  { method: 'POST', path: p('/shifts/close'), action: 'shift.closed', entity: 'shift', id: (r) => r.shift?.id,
    summary: (_q, r) => {
      const d = Number(r.shift?.difference ?? 0);
      return `Shift closed. Counted ${formatPaise(r.shift?.counted ?? 0)}, expected ${formatPaise(r.shift?.expected ?? 0)}${d ? `, ${d < 0 ? 'short' : 'over'} by ${formatPaise(Math.abs(d))}` : ', no difference'}.`;
    } },
  { method: 'POST', path: p('/bills/:id/reprint'), action: 'print.reprinted', entity: 'bill', summary: () => 'Bill reprinted.' },
];

/** Fields of a request body that may be stored (never PINs). */
function kept(rule: Rule, req: Json) {
  const out: Json = {};
  for (const k of rule.keep ?? []) if (req[k] !== undefined && typeof req[k] !== 'object') out[k] = typeof req[k] === 'string' ? String(req[k]).slice(0, 200) : req[k];
  if (rule.keep?.includes('discount') && req.discount && typeof req.discount === 'object') out.discount = { type: req.discount.type, value: req.discount.value };
  return out;
}

async function readJson(c: Context): Promise<Json> {
  try {
    const t = await c.req.text();
    const v = t.trim() ? JSON.parse(t) : {};
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

async function write(pos: PosContext, entry: Omit<Parameters<typeof recordAudit>[1], 'restaurantId' | 'outletId'>) {
  await withTenant({ restaurantId: pos.restaurantId, outletId: pos.outletId }, (db) =>
    recordAudit(db, { restaurantId: pos.restaurantId, outletId: pos.outletId, ...entry }),
  );
}

/**
 * Writes the activity log after a change succeeds, and records refused actions and PIN lockouts.
 * A failure to log never changes the answer the till gets.
 */
export const auditTrail: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const status = c.res.status;
  try {
    const at = c.get('clock').now();
    if (status === 403 || status === 429) {
      const res = (await c.res.clone().json().catch(() => ({}))) as Json;
      const code = res.error?.code;
      if (code !== 'permission_denied' && code !== 'pin_locked') return;
      const pos = c.get('pos') ?? (await resolvePos(c));
      if (!pos) return;
      await write(pos, {
        staffId: code === 'pin_locked' ? null : pos.staff?.id ?? null,
        action: code === 'pin_locked' ? 'pin.locked' : 'access.refused',
        entity: code === 'pin_locked' ? 'terminal' : 'request',
        entityId: code === 'pin_locked' ? pos.terminalId : null,
        summary: code === 'pin_locked' ? 'Too many wrong PINs. The till was locked for 5 minutes.' : `Refused: ${res.error?.message ?? 'not allowed'}`,
        details: code === 'pin_locked' ? {} : { request: `${c.req.method} ${c.req.path}` },
        at,
      });
      return;
    }
    if (status >= 300 || c.req.method === 'GET' || c.req.method === 'HEAD') return;
    const rule = AUDIT_RULES.find((r) => r.method === c.req.method && r.path.test(c.req.path));
    const pos = c.get('pos');
    if (!rule || !pos?.staff) return;
    const res = (await c.res.clone().json().catch(() => ({}))) as Json;
    const req = await readJson(c);
    const param = rule.path.exec(c.req.path)?.[1];
    const action = typeof rule.action === 'function' ? rule.action(req, res) : rule.action;
    await write(pos, {
      staffId: pos.staff.id,
      action,
      entity: rule.entity,
      entityId: rule.id ? rule.id(res, param) ?? param : param,
      summary: (rule.summary?.(req, res) ?? String(res.message ?? action)).slice(0, 300),
      details: kept(rule, req),
      at,
    });
  } catch (e) {
    console.error('activity log write failed', e);
  }
};
