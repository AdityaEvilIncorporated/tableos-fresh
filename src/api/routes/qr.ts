import { Hono, type Context } from 'hono';
import QRCode from 'qrcode';
import { forbidden } from '../../core/errors.ts';
import { getOwnerPool } from '../../db/pg.ts';
import { withTenant } from '../../db/tenant.ts';
import { acceptQrOrder, listQrOrders, rejectQrOrder } from '../../services/qr.ts';
import { qrSheet } from '../../services/bulk-setup.ts';
import { getTable, listTables } from '../../services/tables.ts';
import type { AppEnv } from '../app.ts';
import { operational, posOf, requirePos } from '../middleware/pos.ts';
import { planWritable } from '../middleware/pos.ts';
import { publicBaseUrl } from './admin.ts';
import { printScope, scope } from './orders.ts';
import { requireFeature } from '../middleware/features.ts';

const body = async (c: Context) => {
  const text = await c.req.text();
  try {
    const b = text.trim() ? JSON.parse(text) : {};
    return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** Staff side of QR ordering, POS heartbeat and QR code downloads. */
export function qrRoutes() {
  const r = new Hono<AppEnv>();

  /** The browser POS says it is open; QR ordering stays available while this keeps coming. */
  r.post('/pos/heartbeat', requirePos(undefined, { terminalOnly: true }), async (c) => {
    const p = c.get('pos')!;
    const now = c.get('clock').now();
    await getOwnerPool().query(`UPDATE outlets SET last_seen_at = $2 WHERE id = $1 AND hub_terminal_id IS NULL`, [p.outletId, now]);
    const waiting = await getOwnerPool().query(`SELECT count(*)::int AS n FROM qr_orders WHERE outlet_id = $1 AND status = 'pending'`, [p.outletId]);
    return c.json({ ok: true, qrWaiting: waiting.rows[0].n });
  });

  r.get('/qr-orders', requirePos('orders.take'), async (c) => {
    const s = scope(c);
    const status = ['pending', 'accepted', 'rejected'].includes(c.req.query('status') ?? '') ? c.req.query('status')! : 'pending';
    const orders = await withTenant(s, (db) => listQrOrders(db, s.outletId, status));
    return c.json({ orders, waiting: status === 'pending' ? orders.length : undefined });
  });
  r.post('/qr-orders/:id/accept', requirePos('qr.decide'), operational, planWritable, async (c) => {
    const s = await printScope(c);
    const out = await withTenant(s, (db) => acceptQrOrder(db, s, c.req.param('id')));
    return c.json({ ...out.order, ticket: out.ticket, message: out.message });
  });
  r.post('/qr-orders/:id/reject', requirePos('qr.decide'), operational, async (c) => {
    const s = scope(c);
    const b = await body(c);
    return c.json(await withTenant(s, (db) => rejectQrOrder(db, s, c.req.param('id'), b)));
  });

  /** Every table's QR code on A4 sheets, 12 a page, ready to print and cut. */
  r.get('/tables/qr-sheet.pdf', requirePos(), requireFeature('qr_menu_and_ordering'), async (c) => {
    const p = posOf(c);
    if (p.staff.role !== 'owner') throw forbidden('Only the owner can download QR codes.', 'permission_denied');
    const tables = await withTenant(p, (db) => listTables(db, p.outletId));
    const name = (await getOwnerPool().query(`SELECT name FROM restaurants WHERE id = $1`, [p.restaurantId])).rows[0].name as string;
    c.header('content-type', 'application/pdf');
    c.header('content-disposition', `attachment; filename="table-qr-codes.pdf"`);
    c.header('cache-control', 'no-store');
    return c.body(new Uint8Array(await qrSheet(tables, name, publicBaseUrl(c))));
  });

  for (const ext of ['svg', 'png'] as const) {
    r.get(`/tables/:id/qr.${ext}`, requirePos(), requireFeature('qr_menu_and_ordering'), async (c) => {
      const p = posOf(c);
      if (p.staff.role !== 'owner') throw forbidden('Only the owner can download QR codes.', 'permission_denied');
      const t = await withTenant(p, (db) => getTable(db, p.outletId, c.req.param('id')));
      const url = `${publicBaseUrl(c).replace(/\/+$/, '')}/order/${t.code}`;
      c.header('content-disposition', `attachment; filename="table-${t.code}.${ext}"`);
      c.header('cache-control', 'no-store');
      if (ext === 'svg') {
        c.header('content-type', 'image/svg+xml');
        return c.body(await QRCode.toString(url, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }));
      }
      c.header('content-type', 'image/png');
      return c.body(new Uint8Array(await QRCode.toBuffer(url, { type: 'png', width: 600, margin: 2, errorCorrectionLevel: 'M' })));
    });
  }
  return r;
}
