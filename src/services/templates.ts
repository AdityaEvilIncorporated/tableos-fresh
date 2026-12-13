import type pg from 'pg';
import { saveStations } from './kds.ts';
import { invalid, notFound } from '../core/errors.ts';
import { parseRanges } from '../core/ranges.ts';
import { applyImport } from './catalog.ts';
import { planImport } from './menu-import.ts';
import { createTable } from './tables.ts';
import { BUILTIN_TEMPLATES, type TemplateData } from './templates-data.ts';

type Db = Pick<pg.PoolClient, 'query'>;

export interface TemplateView {
  key: string;
  name: string;
  description: string;
  version: number;
  builtin: boolean;
  active: boolean;
  data: TemplateData;
  summary: { items: number; categories: number; tables: number; stations: string; printerWidth: number };
  updatedAt: string;
}

/** Put any missing built-in template in the table (idempotent; edits made by admins are kept). */
export async function ensureBuiltinTemplates(db: Db) {
  for (const t of BUILTIN_TEMPLATES) {
    await db.query(
      `INSERT INTO onboarding_templates(key, name, description, data, builtin, position) VALUES ($1, $2, $3, $4, true, $5)
       ON CONFLICT (key) DO NOTHING`,
      [t.key, t.name, t.description, JSON.stringify(t.data), t.position],
    );
  }
}

function summarise(data: TemplateData) {
  const plan = planImport(data.menuCsv);
  const tables = parseRanges(data.tables);
  return {
    items: plan.ok ? plan.items.length : 0,
    categories: plan.ok ? plan.categories.length : 0,
    tables: tables.ok ? tables.labels.length : 0,
    stations: data.stations.join(', '),
    printerWidth: data.printerWidth,
  };
}

function view(r: Record<string, any>): TemplateView {
  return {
    key: r.key, name: r.name, description: r.description, version: r.version, builtin: r.builtin, active: r.active,
    data: r.data, summary: summarise(r.data), updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function listTemplates(db: Db, opts: { includeInactive?: boolean } = {}): Promise<TemplateView[]> {
  await ensureBuiltinTemplates(db);
  const r = await db.query(
    `SELECT * FROM onboarding_templates ${opts.includeInactive ? '' : 'WHERE active'} ORDER BY position, name`,
  );
  return r.rows.map(view);
}

export async function getTemplate(db: Db, key: string): Promise<TemplateView> {
  await ensureBuiltinTemplates(db);
  const r = await db.query(`SELECT * FROM onboarding_templates WHERE key = $1`, [key]);
  if (!r.rowCount) throw notFound('This template does not exist. Choose another template.', 'template_not_found');
  return view(r.rows[0]);
}

const STAFF_ROLE_KEYS = ['manager', 'cashier', 'waiter'] as const;

/** Check a template sent by an admin. Every problem is reported at once. */
export function checkTemplate(body: Record<string, unknown>, creating: boolean) {
  const fields: Record<string, string> = {};
  const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : '');
  const key = s('key').toLowerCase();
  if (creating && !/^[a-z0-9_]{2,30}$/.test(key)) fields.key = 'Use 2 to 30 lowercase letters, digits or _, like cloud_kitchen.';
  const name = s('name');
  if (!name || name.length > 60) fields.name = 'Enter a name of up to 60 characters.';
  const description = s('description');
  if (description.length > 300) fields.description = 'Use at most 300 characters.';
  const d = (body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown>;
  const menuCsv = typeof d.menuCsv === 'string' ? d.menuCsv : '';
  const plan = planImport(menuCsv);
  if (!plan.ok) fields.menuCsv = `The sample menu has problems: ${plan.errors.slice(0, 3).join(' ')}`;
  const tables = typeof d.tables === 'string' ? d.tables : '';
  const ranges = parseRanges(tables);
  if (!ranges.ok) fields.tables = ranges.error;
  const seats = d.seats ?? 4;
  if (typeof seats !== 'number' || !Number.isInteger(seats) || seats < 1 || seats > 99) fields.seats = 'Seats must be a whole number from 1 to 99.';
  const stations = Array.isArray(d.stations) ? d.stations.map((x) => String(x).trim()).filter(Boolean) : [];
  if (!stations.length || stations.length > 6 || stations.some((x) => x.length > 20)) fields.stations = 'List 1 to 6 kitchen stations of up to 20 characters.';
  const printerWidth = d.printerWidth === 58 ? 58 : d.printerWidth === 80 ? 80 : null;
  if (!printerWidth) fields.printerWidth = 'Choose a 58 mm or 80 mm printer.';
  const roles = (d.staffRoles && typeof d.staffRoles === 'object' ? d.staffRoles : {}) as Record<string, unknown>;
  const staffRoles = { manager: 0, cashier: 0, waiter: 0 };
  for (const k of STAFF_ROLE_KEYS) {
    const v = roles[k] ?? 0;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 20) fields.staffRoles = 'Staff counts must be whole numbers from 0 to 20.';
    else staffRoles[k] = v;
  }
  const outsideGst = Array.isArray(d.outsideGst) ? d.outsideGst.map((x) => String(x).trim()).filter(Boolean).slice(0, 200) : [];
  if (Object.keys(fields).length) throw invalid(fields);
  const data: TemplateData = { menuCsv, tables, seats: seats as number, stations, printerWidth: printerWidth!, staffRoles, outsideGst };
  return { key, name, description, data, active: body.active === undefined ? true : Boolean(body.active) };
}

export async function createTemplate(db: Db, body: Record<string, unknown>, by: string) {
  const t = checkTemplate(body, true);
  await ensureBuiltinTemplates(db);
  const r = await db.query(
    `INSERT INTO onboarding_templates(key, name, description, data, active, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (key) DO NOTHING RETURNING *`,
    [t.key, t.name, t.description, JSON.stringify(t.data), t.active, by],
  );
  if (!r.rowCount) throw invalid({ key: 'A template with this key already exists. Choose another key.' });
  return view(r.rows[0]);
}

/** Saving a template makes a new version; restaurants keep the version they were created from. */
export async function updateTemplate(db: Db, key: string, body: Record<string, unknown>, by: string) {
  await getTemplate(db, key);
  const t = checkTemplate(body, false);
  const r = await db.query(
    `UPDATE onboarding_templates SET name = $2, description = $3, data = $4, active = $5, version = version + 1, updated_by = $6, updated_at = now()
      WHERE key = $1 RETURNING *`,
    [key, t.name, t.description, JSON.stringify(t.data), t.active, by],
  );
  return view(r.rows[0]);
}

/** Fill a new outlet from a template: the sample menu, the tables and the kitchen display stations. Printer width and roles are kept on the onboarding row. */
export async function applyTemplate(db: Db, scope: { restaurantId: string; outletId: string; outletCode: string }, t: TemplateView) {
  const plan = planImport(t.data.menuCsv);
  if (plan.ok) await applyImport(db, scope, plan);
  const ranges = parseRanges(t.data.tables);
  let tables = 0;
  if (ranges.ok) {
    for (const label of ranges.labels) {
      await createTable(db, scope, { label, seats: t.data.seats });
      tables++;
    }
  }
  await saveStations(db, scope, { stations: templateStations(t.data.stations) }, new Date());
  return { items: plan.ok ? plan.items.length : 0, tables };
}

/** A template's station names as kitchen display stations (Kitchen always first). */
export function templateStations(names: string[]) {
  const out: { code: string; name: string; lateMinutes: number }[] = [{ code: 'kitchen', name: 'Kitchen', lateMinutes: 15 }];
  for (const name of names) {
    const code = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 12);
    if (code.length < 2 || out.some((x) => x.code === code)) continue;
    out.push({ code, name: name.trim().slice(0, 30), lateMinutes: 15 });
  }
  return out.slice(0, 8);
}
