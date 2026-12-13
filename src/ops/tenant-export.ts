import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { conflict, invalid } from '../core/errors.ts';
import { readMigrations } from '../db/migrate.ts';
import { readTenant, restoreTenant, tenantTables, type TenantData } from './tenant-data.ts';
import { unzip, zip } from './zip.ts';

type Db = Pick<pg.PoolClient, 'query'>;
type Row = Record<string, unknown>;

/** Devices, sessions, invites and internal notes are not restaurant data the owner takes away. */
export const NOT_EXPORTED = ['hub_status', 'sync_conflicts', 'terminals', 'staff_sessions', 'restaurant_members', 'invitations', 'provisioning_requests', 'tenant_exports', 'admin_notes'];
/** Secrets never leave the server: PIN hashes, the outlet PIN key, device links. */
export const REDACTED: Record<string, string[]> = { staff: ['pin_hash', 'pin_lookup', 'user_id'], outlets: ['pin_key', 'hub_terminal_id'], restaurants: [] };
/** A clone copies the set-up, not the trade: menu and tables only. */
export const CLONE_TABLES = ['menu_categories', 'menu_items', 'item_variants', 'item_addons', 'tables'];
export const EXPORT_DAYS = 7;

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(rows: Row[], columns?: string[]): string {
  const cols = columns ?? [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

const redact = (table: string, row: Row) => {
  const out = { ...row };
  for (const c of REDACTED[table] ?? []) delete out[c];
  return out;
};

const README = `TableOS data export

One restaurant's data, as it was when the export was made. Each table is here twice: <table>.csv (opens in a spreadsheet)
and <table>.json (exact values). manifest.json lists every file with its SHA-256 checksum, the row count per table and
the database schema version.

- Money is in paise (100 paise = 1 rupee): columns ending in _paise.
- Times are UTC (ISO 8601). business_date is the restaurant's trading day in India time.
- gst-summary.csv has one line per bill (invoice number, date, taxable value, CGST, SGST, total, status) for your accountant.
- Not included: staff PINs, device links and sign-in sessions. Staff set new PINs after an import.

GST law requires accounts and invoices to be kept for 72 months from the annual return due date. Keep this file safe.
`;

export interface ExportManifest {
  format: 'tableos-export';
  version: 1;
  exportedAt: string;
  schemaVersion: string;
  restaurant: { id: string; name: string; gstin: string };
  outlets: { id: string; code: string; name: string }[];
  rows: Record<string, number>;
  files: Record<string, string>;
}

/** Build the zip for one restaurant: CSV + JSON per table, gst-summary.csv, README.txt and manifest.json. */
export async function buildExport(db: Db, restaurantId: string, now: Date) {
  const data = await readTenant(db, restaurantId);
  const files: { name: string; data: Buffer }[] = [];
  const rows: Record<string, number> = {};
  const add = (name: string, body: string) => files.push({ name, data: Buffer.from(body, 'utf8') });
  const restaurant = redact('restaurants', data.restaurant);
  add('restaurant.json', JSON.stringify(restaurant, null, 2));
  add('restaurant.csv', toCsv([restaurant]));
  for (const [t, list] of Object.entries(data.tables)) {
    if (NOT_EXPORTED.includes(t)) continue;
    const clean = list.map((r) => redact(t, r));
    rows[t] = clean.length;
    add(`${t}.json`, JSON.stringify(clean));
    add(`${t}.csv`, toCsv(clean));
  }
  const bills = (data.tables.bills ?? []) as Row[];
  add('gst-summary.csv', toCsv(
    bills.map((b) => ({
      invoice_no: b.invoice_no, business_date: b.business_date, status: b.status, taxable_paise: b.taxable_paise,
      cgst_paise: b.cgst_paise, sgst_paise: b.sgst_paise, round_off_paise: b.round_off_paise, total_paise: b.total_paise,
    })),
    ['invoice_no', 'business_date', 'status', 'taxable_paise', 'cgst_paise', 'sgst_paise', 'round_off_paise', 'total_paise'],
  ));
  add('README.txt', README);
  const manifest: ExportManifest = {
    format: 'tableos-export',
    version: 1,
    exportedAt: now.toISOString(),
    schemaVersion: readMigrations().at(-1)?.name ?? '',
    restaurant: { id: restaurantId, name: String(data.restaurant.name), gstin: String(data.restaurant.gstin) },
    outlets: ((data.tables.outlets ?? []) as Row[]).map((o) => ({ id: String(o.id), code: String(o.code), name: String(o.name) })),
    rows,
    files: Object.fromEntries(files.map((f) => [f.name, sha(f.data)])),
  };
  files.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });
  const file = zip(files, now);
  return { file, manifest, sha256: sha(file), sizeBytes: file.length };
}

/** Store an export for download (7 days). Caller audits. */
export async function createExport(db: Db, restaurantId: string, by: { kind: 'admin' | 'owner'; who: string }, now: Date) {
  const out = await buildExport(db, restaurantId, now);
  const r = await db.query(
    `INSERT INTO tenant_exports(restaurant_id, requested_by, requested_kind, created_at, expires_at, size_bytes, sha256, manifest, file)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at, expires_at`,
    [restaurantId, by.who, by.kind, now, new Date(now.getTime() + EXPORT_DAYS * 86400_000), out.sizeBytes, out.sha256, JSON.stringify(out.manifest), out.file],
  );
  return { id: r.rows[0].id as string, createdAt: new Date(r.rows[0].created_at).toISOString(), expiresAt: new Date(r.rows[0].expires_at).toISOString(), sizeBytes: out.sizeBytes, sha256: out.sha256, rows: out.manifest.rows };
}

export async function listExports(db: Db, restaurantId: string) {
  const r = await db.query(
    `SELECT id, requested_by, requested_kind, created_at, expires_at, size_bytes, sha256, downloads, file IS NOT NULL AS available
       FROM tenant_exports WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [restaurantId],
  );
  return r.rows.map((x) => ({
    id: x.id as string, requestedBy: x.requested_by as string, kind: x.requested_kind as string,
    createdAt: new Date(x.created_at).toISOString(), expiresAt: new Date(x.expires_at).toISOString(),
    sizeBytes: x.size_bytes as number, sha256: x.sha256 as string, downloads: x.downloads as number, available: Boolean(x.available),
  }));
}

/** The file, if not expired; counts the download. */
export async function takeExport(db: Db, restaurantId: string, exportId: string, now: Date) {
  if (!/^[0-9a-f-]{36}$/i.test(exportId)) return null;
  const r = await db.query(
    `UPDATE tenant_exports SET downloads = downloads + 1 WHERE id = $1 AND restaurant_id = $2 AND expires_at > $3 AND file IS NOT NULL
     RETURNING file, sha256, created_at`,
    [exportId, restaurantId, now],
  );
  return r.rows[0] ? { file: r.rows[0].file as Buffer, sha256: r.rows[0].sha256 as string, createdAt: new Date(r.rows[0].created_at) } : null;
}

/** Read and check an uploaded export: every file's checksum must match the manifest. */
export function readExport(buf: Buffer) {
  let files: Map<string, Buffer>;
  try {
    files = unzip(buf);
  } catch (e) {
    throw invalid({ file: `Upload a TableOS export zip. ${(e as Error).message}` });
  }
  const m = files.get('manifest.json');
  if (!m) throw invalid({ file: 'This zip has no manifest.json. Upload a TableOS export.' });
  const manifest = JSON.parse(m.toString('utf8')) as ExportManifest;
  if (manifest.format !== 'tableos-export') throw invalid({ file: 'This is not a TableOS export.' });
  for (const [name, sum] of Object.entries(manifest.files)) {
    const f = files.get(name);
    if (!f || sha(f) !== sum) throw invalid({ file: `The export is damaged or was changed: ${name} does not match its checksum.` });
  }
  const latest = readMigrations().at(-1)?.name ?? '';
  if (manifest.schemaVersion > latest) throw invalid({ file: 'This export comes from a newer TableOS. Update this server first.' });
  const json = (name: string) => JSON.parse(files.get(name)?.toString('utf8') ?? '[]') as Row[];
  const tables: Record<string, Row[]> = {};
  for (const t of Object.keys(manifest.rows)) tables[t] = json(`${t}.json`);
  return { manifest, restaurant: JSON.parse(files.get('restaurant.json')!.toString('utf8')) as Row, tables };
}

const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;
const CODE = /^[A-Z0-9]{1,4}$/;
const placeholderPin = () => `reset-required:${randomBytes(16).toString('hex')}`;

/**
 * Import an export as a new restaurant, in the caller's transaction (owner role: it writes every table).
 * - move: same ids and outlet codes (moving between our own environments); refused if any of them already exist here.
 * - clone: new ids, new outlet code(s), menu and tables only (a second restaurant set up like the first).
 * Staff come across without PINs (inactive until the owner sets one); the caller sends the owner a new invite.
 */
export async function importExport(
  db: Db,
  buf: Buffer,
  mode: 'move' | 'clone',
  opts: { name?: string; gstin?: string; outletCodes?: string[] } = {},
) {
  const x = readExport(buf);
  const known = new Set((await tenantTables(db)).map((t) => t.name));
  const unknown = Object.keys(x.tables).filter((t) => !known.has(t));
  if (unknown.length) throw invalid({ file: `This server has no table for: ${unknown.join(', ')}. Update this server first.` });

  if (mode === 'move') {
    const rid = String(x.restaurant.id);
    if ((await db.query(`SELECT 1 FROM restaurants WHERE id = $1 OR gstin = $2`, [rid, x.restaurant.gstin])).rowCount) {
      throw conflict('This restaurant (or its GSTIN) is already on this server. Use Clone to make a copy with a new code.', 'restaurant_exists');
    }
    const codes = x.manifest.outlets.map((o) => o.code);
    const taken = await db.query(`SELECT code FROM outlets WHERE code = ANY($1)`, [codes]);
    if (taken.rowCount) throw conflict(`Outlet code ${taken.rows[0].code} is already in use here.`, 'outlet_code_taken');
    const tables = { ...x.tables };
    tables.staff = (tables.staff ?? []).map((s) => ({ ...s, pin_hash: placeholderPin(), pin_lookup: placeholderPin(), user_id: null, active: false }));
    tables.outlets = (tables.outlets ?? []).map((o) => ({ ...o, pin_key: randomBytes(32).toString('hex'), hub_terminal_id: null }));
    const restaurant = { ...x.restaurant, status: 'active', archived_at: null, deleted_at: null, delete_after: null };
    const counts = await restoreTenant(db, { restaurant, tables } as TenantData, 'replace');
    return { restaurantId: rid, name: String(x.restaurant.name), counts, outletIds: x.manifest.outlets.map((o) => o.id) };
  }

  // clone
  const gstin = (opts.gstin ?? '').toUpperCase();
  const name = (opts.name ?? '').trim();
  const fields: Record<string, string> = {};
  if (!name || name.length > 80) fields.name = 'Enter the new restaurant name (up to 80 characters).';
  if (!GSTIN.test(gstin)) fields.gstin = 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5.';
  const codes = (opts.outletCodes ?? []).map((c) => c.toUpperCase());
  if (codes.length !== x.manifest.outlets.length || !codes.every((c) => CODE.test(c)) || new Set(codes).size !== codes.length) {
    fields.outletCodes = `Give ${x.manifest.outlets.length} new outlet code(s), 1 to 4 capital letters or digits each.`;
  }
  if (Object.keys(fields).length) throw invalid(fields);
  if ((await db.query(`SELECT 1 FROM restaurants WHERE gstin = $1`, [gstin])).rowCount) throw conflict('A restaurant with this GSTIN already exists.', 'gstin_taken');
  const taken = await db.query(`SELECT code FROM outlets WHERE code = ANY($1)`, [codes]);
  if (taken.rowCount) throw conflict(`Outlet code ${taken.rows[0].code} is already in use. Choose another.`, 'outlet_code_taken');

  const ids = new Map<string, string>();
  const newId = (old: unknown) => {
    const k = String(old);
    if (!ids.has(k)) ids.set(k, randomUUID());
    return ids.get(k)!;
  };
  const rid = newId(x.restaurant.id);
  const codeOf = new Map(x.manifest.outlets.map((o, i) => [o.id, codes[i]]));
  const remap = (row: Row): Row => {
    const out: Row = {};
    for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'string' && ids.has(v) ? ids.get(v) : v;
    return out;
  };
  const live = (r: Row) => !r.deleted_at;
  const tables: Record<string, Row[]> = {};
  tables.outlets = (x.tables.outlets ?? []).map((o) => {
    newId(o.id);
    return { id: ids.get(String(o.id)), restaurant_id: rid, code: codeOf.get(String(o.id)), name: o.name, printer_mode: 'virtual', printer_port: o.printer_port ?? 9100 };
  });
  for (const t of CLONE_TABLES) {
    const list = (x.tables[t] ?? []).filter(live);
    for (const r of list) newId(r.id);
    tables[t] = list.map((r) => {
      const m = remap(r);
      delete m.change_seq;
      if (t === 'tables') m.code = `${codeOf.get(String(r.outlet_id))}-${String(r.label).toUpperCase()}`;
      return m;
    });
  }
  const restaurant = { ...x.restaurant, id: rid, name, gstin, status: 'active', status_seq: 0, archived_at: null, deleted_at: null, delete_after: null, created_at: new Date().toISOString() };
  const counts = await restoreTenant(db, { restaurant, tables } as TenantData, 'replace');
  return { restaurantId: rid, name, counts, outletIds: tables.outlets.map((o) => String(o.id)) };
}
