/**
 * Bulk setup (docs/onboarding-plan.md 7.4): many tables from ranges, one QR sheet PDF, staff from pasted lines with
 * generated PINs, and copying a setup from another outlet or restaurant.
 */
import { randomInt } from 'node:crypto';
import type pg from 'pg';
import QRCode from 'qrcode';
import { conflict, invalid } from '../core/errors.ts';
import { A4, PdfDoc, fit } from '../core/pdf.ts';
import { pinLookup } from '../core/pin.ts';
import { parseRanges } from '../core/ranges.ts';
import { applyImport } from './catalog.ts';
import { listStations, saveStations } from './kds.ts';
import { readMenu } from './menu.ts';
import { planImport } from './menu-import.ts';
import { createStaff } from './staff.ts';
import { createTable, listTables, type TableView } from './tables.ts';

type Db = Pick<pg.PoolClient, 'query'>;
type OutletScope = { restaurantId: string; outletId: string; outletCode: string };

// ---------- tables ----------

/** Tables from ranges like "T1-T20, F1, P1-P4", all or none. Plan limits do not apply to tables. */
export async function bulkTables(db: Db, s: OutletScope, body: Record<string, unknown>) {
  const parsed = parseRanges(typeof body.ranges === 'string' ? body.ranges : '');
  if (!parsed.ok) throw invalid({ ranges: parsed.error });
  const seats = body.seats === undefined || body.seats === '' ? 4 : Number(body.seats);
  if (!Number.isInteger(seats) || seats < 1 || seats > 30) throw invalid({ seats: 'Seats must be a whole number from 1 to 30.' });
  const existing = new Set((await listTables(db, s.outletId)).map((t) => t.label.toLowerCase()));
  const clash = parsed.labels.filter((l) => existing.has(l.toLowerCase()));
  if (clash.length) {
    throw conflict(`${clash.slice(0, 5).join(', ')}${clash.length > 5 ? ` and ${clash.length - 5} more` : ''} already ${clash.length === 1 ? 'exists' : 'exist'}. Nothing was added.`, 'table_exists');
  }
  const tables: TableView[] = [];
  for (const label of parsed.labels) tables.push(await createTable(db, s, { label, seats }));
  return { tables, message: `${tables.length} ${tables.length === 1 ? 'table' : 'tables'} added.` };
}

/** One A4 PDF with 12 QR codes a page: table name, restaurant name and "Scan to order". Table codes do not change. */
export async function qrSheet(tables: { label: string; code: string }[], restaurant: string, baseUrl: string): Promise<Buffer> {
  const doc = new PdfDoc(`${restaurant} table QR codes`);
  addQrPages(doc, tables, restaurant, baseUrl);
  return doc.toBuffer();
}

/** Table cards, 12 an A4 page, added to `doc` (the QR sheet and the welcome kit share them). */
export function addQrPages(doc: PdfDoc, tables: { label: string; code: string }[], restaurant: string, baseUrl: string) {
  const cols = 3;
  const rows = 4;
  const margin = 28;
  const cw = (A4.w - 2 * margin) / cols;
  const ch = (A4.h - 2 * margin) / rows;
  const base = baseUrl.replace(/\/+$/, '');
  for (let i = 0; i < tables.length; i++) {
    if (i % (cols * rows) === 0) doc.page();
    const page = doc.pages[doc.pages.length - 1];
    const slot = i % (cols * rows);
    const x = margin + (slot % cols) * cw;
    const top = A4.h - margin - Math.floor(slot / cols) * ch;
    const t = tables[i];
    page.dashed(x, top - ch, cw, ch);
    const q = QRCode.create(`${base}/order/${t.code}`, { errorCorrectionLevel: 'M' });
    const size = q.modules.size;
    const side = 118;
    page.qr(x + (cw - side) / 2, top - 14 - side, side, { size, get: (r, c) => Boolean(q.modules.data[r * size + c]) });
    page.text(x + cw / 2, top - side - 36, fit(`Table ${t.label}`, 16, cw - 16, true), 16, { bold: true, align: 'center' });
    page.text(x + cw / 2, top - side - 52, fit(restaurant, 10, cw - 16), 10, { align: 'center', gray: 0.25 });
    page.text(x + cw / 2, top - side - 68, 'Scan to order', 11, { bold: true, align: 'center' });
  }
}

// ---------- staff ----------

export const BULK_ROLES = ['manager', 'cashier', 'waiter', 'kitchen'] as const;
const ROLE_WORDS: Record<string, (typeof BULK_ROLES)[number]> = {
  manager: 'manager', cashier: 'cashier', billing: 'cashier', waiter: 'waiter', captain: 'waiter', steward: 'waiter', server: 'waiter',
  kitchen: 'kitchen', cook: 'kitchen', chef: 'kitchen',
};

/** "Ravi - cashier" lines (also "Ravi, waiter", "Ravi: cook" or tab separated). */
export function parseStaffLines(text: string): { ok: true; rows: { name: string; role: (typeof BULK_ROLES)[number] }[] } | { ok: false; errors: string[] } {
  const rows: { name: string; role: (typeof BULK_ROLES)[number] }[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const m = /^(.+?)\s*(?:\s-\s|[-–,:\t|])\s*([A-Za-z]+)\s*$/.exec(line);
    const role = m ? ROLE_WORDS[m[2].toLowerCase()] : undefined;
    if (!m || !role) {
      errors.push(`Line ${i + 1}: write it like "Ravi - cashier". Roles: manager, cashier, waiter or kitchen.`);
      return;
    }
    const name = m[1].trim();
    if (name.length > 40) errors.push(`Line ${i + 1}: the name can have at most 40 characters.`);
    else rows.push({ name, role });
  });
  if (!rows.length && !errors.length) errors.push('Add at least one line like "Ravi - cashier".');
  if (rows.length > 50) errors.push('Add at most 50 staff at once.');
  return errors.length ? { ok: false, errors } : { ok: true, rows };
}

/** PINs nobody guesses first: not one digit repeated, not a run up or down, not 1212 or 1122 style, not a year. */
export function weakPin(pin: string): boolean {
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]);
  if (steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1)) return true;
  if (pin[0] === pin[2] && pin[1] === pin[3]) return true;
  if (pin[0] === pin[1] && pin[2] === pin[3]) return true;
  if (/^(19|20)\d\d$/.test(pin)) return true;
  return false;
}

/** Add staff with generated PINs, unique in the outlet. The PINs are returned once, for the printed slip. */
export async function bulkStaff(db: Db, s: { restaurantId: string; outletId: string }, rows: { name: string; role: string }[]) {
  const key = (await db.query<{ pin_key: string }>('SELECT pin_key FROM outlets WHERE id = $1', [s.outletId])).rows[0].pin_key;
  const used = new Set((await db.query<{ pin_lookup: string }>(`SELECT pin_lookup FROM staff WHERE outlet_id = $1 AND active AND deleted_at IS NULL`, [s.outletId])).rows.map((r) => r.pin_lookup));
  const out: { id: string; name: string; role: string; pin: string }[] = [];
  for (const r of rows) {
    let pin = '';
    for (let tries = 0; tries < 200; tries++) {
      const p = String(randomInt(0, 10_000)).padStart(4, '0');
      if (weakPin(p) || used.has(pinLookup(p, key))) continue;
      pin = p;
      break;
    }
    if (!pin) throw conflict('Could not find enough free PINs in this outlet. Remove staff who left, then try again.', 'no_free_pins');
    used.add(pinLookup(pin, key));
    const st = await createStaff(db, s, { name: r.name, role: r.role, pin });
    out.push({ id: st.id, name: st.name, role: st.role, pin });
  }
  return out;
}

/** A printable slip of new PINs: one strip per person to cut and hand over. */
export function pinSlip(restaurant: string, outlet: string, staff: { name: string; role: string; pin: string }[]): Buffer {
  const doc = new PdfDoc(`${restaurant} staff PINs`);
  const perPage = 10;
  const h = (A4.h - 56) / perPage;
  staff.forEach((s, i) => {
    if (i % perPage === 0) doc.page();
    const p = doc.pages[doc.pages.length - 1];
    const top = A4.h - 28 - (i % perPage) * h;
    p.dashed(28, top - h, A4.w - 56, h);
    p.text(44, top - 26, fit(`${restaurant} · ${outlet}`, 10, 300), 10, { gray: 0.3 });
    p.text(44, top - 48, fit(s.name, 16, 300, true), 16, { bold: true });
    p.text(44, top - 64, `Role: ${s.role}`, 10, { gray: 0.3 });
    p.text(A4.w - 44, top - 50, s.pin, 28, { bold: true, align: 'right' });
    p.text(A4.w - 44, top - 66, 'Your TableOS PIN. Keep it to yourself.', 9, { align: 'right', gray: 0.3 });
  });
  return doc.toBuffer();
}

// ---------- copy setup ----------

export const COPY_PARTS = ['menu', 'tables', 'stations', 'printer'] as const;
export type CopyPart = (typeof COPY_PARTS)[number];

/**
 * Copy one outlet's setup into another: menu (items, variants, add-ons, GST), table layout (labels and seats; the new
 * outlet gets its own codes), kitchen display stations, printer settings. Never staff or PINs.
 */
export async function copySetup(db: Db, from: { restaurantId: string; outletId: string }, to: OutletScope, parts: CopyPart[], now: Date) {
  const done: string[] = [];
  if (parts.includes('menu')) {
    const menu = await readMenu(db, from.outletId);
    // The control center role sees every restaurant, so keep only the source restaurant's own categories (row-level
    // security does this for the POS).
    const own = new Set((await db.query<{ id: string }>(`SELECT id FROM menu_categories WHERE restaurant_id = $1`, [from.restaurantId])).rows.map((r) => r.id));
    menu.categories = menu.categories.filter((c) => own.has(c.id));
    const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const rows: string[][] = [];
    for (const c of menu.categories) {
      for (const it of c.items) {
        const addons = it.addons.map((a) => `${a.name}:${(a.pricePaise / 100).toFixed(2)}`).join('; ');
        const row = (variant: string, paise: number) => [c.name, it.name, variant, (paise / 100).toFixed(2), String(it.gstRate), addons];
        if (it.variants.length) for (const v of it.variants) rows.push(row(v.name, v.pricePaise));
        else rows.push(row('', it.pricePaise));
      }
    }
    if (rows.length) {
      const csv = ['category,item,variant,price,gst_rate,addons', ...rows.map((r) => r.map(cell).join(','))].join('\n');
      const plan = planImport(csv);
      if (!plan.ok) throw conflict(`The menu could not be copied: ${plan.errors[0]}`, 'copy_failed');
      await applyImport(db, to, plan);
      done.push(`menu (${plan.items.length} items)`);
    }
  }
  if (parts.includes('tables')) {
    const have = new Set((await listTables(db, to.outletId)).map((t) => t.label.toLowerCase()));
    let n = 0;
    for (const t of await listTables(db, from.outletId)) {
      if (have.has(t.label.toLowerCase())) continue;
      await createTable(db, to, { label: t.label, seats: t.seats });
      n++;
    }
    done.push(`${n} ${n === 1 ? 'table' : 'tables'}`);
  }
  if (parts.includes('stations')) {
    const stations = await listStations(db, from.outletId);
    if (stations.length) {
      await saveStations(db, to, { stations: stations.map((x) => ({ code: x.code, name: x.name, lateMinutes: x.lateMinutes })) }, now);
      done.push(`${stations.length} kitchen ${stations.length === 1 ? 'station' : 'stations'}`);
    }
  }
  if (parts.includes('printer')) {
    await db.query(
      `UPDATE outlets t SET printer_mode = f.printer_mode, printer_ip = f.printer_ip, printer_port = f.printer_port, updated_at = now()
         FROM outlets f WHERE f.id = $1 AND t.id = $2`,
      [from.outletId, to.outletId],
    );
    done.push('printer settings');
  }
  return done;
}
