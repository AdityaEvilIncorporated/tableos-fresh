import { parseCsv } from '../core/csv.ts';

export const CSV_HEADER = ['category', 'item', 'variant', 'price', 'gst_rate', 'addons'];
export const MAX_ROWS = 1000;
export const MAX_BYTES = 1024 * 1024;
export const TOO_LARGE = 'The file is too large. Import at most 1,000 rows (1 MB).';
export const GST_RATES = [0, 5, 12, 18];

export interface PlannedPrice {
  name: string;
  pricePaise: number;
}
export interface PlannedItem {
  category: string;
  name: string;
  gstRate: number;
  pricePaise: number;
  variants: PlannedPrice[];
  addons: PlannedPrice[];
}
export type ImportPlan = { ok: true; categories: string[]; items: PlannedItem[] } | { ok: false; errors: string[]; tooLarge?: boolean };

/** "250" or "250.50" rupees to paise, or null. */
export function rupeesToPaise(s: string): number | null {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** "Extra butter:15; Raita:40" to add-ons, or null when malformed. */
export function parseAddons(s: string): PlannedPrice[] | null {
  if (!s.trim()) return [];
  const out: PlannedPrice[] = [];
  for (const part of s.split(';')) {
    if (!part.trim()) continue;
    const i = part.lastIndexOf(':');
    if (i <= 0) return null;
    const name = part.slice(0, i).trim();
    const pricePaise = rupeesToPaise(part.slice(i + 1));
    if (!name || name.length > 60 || pricePaise === null) return null;
    if (out.some((a) => a.name.toLowerCase() === name.toLowerCase())) return null;
    out.push({ name, pricePaise });
  }
  return out;
}

const addonKey = (a: PlannedPrice[]) =>
  JSON.stringify(a.map((x) => [x.name.toLowerCase(), x.pricePaise]).sort());

interface Group {
  firstRow: number;
  category: string;
  name: string;
  gstRate: number | null;
  plain: number; // rows without a variant
  variants: PlannedPrice[];
  price: number | null;
  addons: PlannedPrice[] | null;
  addonsRow: number;
  mixReported: boolean;
}

/** Check a menu CSV and turn it into items. Any error means nothing is imported. */
export function planImport(text: string): ImportPlan {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return { ok: false, errors: [TOO_LARGE], tooLarge: true };
  const rows = parseCsv(text);
  while (rows.length && rows[rows.length - 1].every((f) => !f.trim())) rows.pop();
  if (rows.length - 1 > MAX_ROWS) return { ok: false, errors: [TOO_LARGE], tooLarge: true };
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  if (header.join(',') !== CSV_HEADER.join(',')) {
    return { ok: false, errors: [`Row 1: the header must be ${CSV_HEADER.join(',')}.`] };
  }
  if (rows.length < 2) return { ok: false, errors: ['The file has no menu rows.'] };

  const errors: string[] = [];
  const groups = new Map<string, Group>();
  const categories = new Map<string, string>();
  for (let r = 1; r < rows.length; r++) {
    const rowNo = r + 1;
    const cells = rows[r];
    if (cells.every((f) => !f.trim())) continue;
    const [category = '', item = '', variant = '', price = '', gst = '', addons = ''] = cells.map((c) => c.trim());
    const rowErrors: string[] = [];
    if (!category) rowErrors.push(`Row ${rowNo}: category is required.`);
    else if (category.length > 40) rowErrors.push(`Row ${rowNo}: category must be at most 40 characters.`);
    if (!item) rowErrors.push(`Row ${rowNo}: item is required.`);
    else if (item.length > 60) rowErrors.push(`Row ${rowNo}: item must be at most 60 characters.`);
    if (variant.length > 40) rowErrors.push(`Row ${rowNo}: variant must be at most 40 characters.`);
    const pricePaise = rupeesToPaise(price);
    if (pricePaise === null) rowErrors.push(`Row ${rowNo}: price must be a number like 250 or 250.50.`);
    const gstRate = /^\d+$/.test(gst) && GST_RATES.includes(Number(gst)) ? Number(gst) : null;
    if (gstRate === null) rowErrors.push(`Row ${rowNo}: gst_rate must be 0, 5, 12 or 18.`);
    const addonList = parseAddons(addons);
    if (addonList === null) rowErrors.push(`Row ${rowNo}: add-ons must look like Extra butter:15; Raita:40.`);
    errors.push(...rowErrors);
    if (!category || !item) continue;

    const key = `${category.toLowerCase()}\u0000${item.toLowerCase()}`;
    if (!categories.has(category.toLowerCase())) categories.set(category.toLowerCase(), category);
    let g = groups.get(key);
    if (!g) {
      g = { firstRow: rowNo, category: categories.get(category.toLowerCase())!, name: item, gstRate, plain: 0, variants: [], price: null, addons: null, addonsRow: 0, mixReported: false };
      groups.set(key, g);
    } else if (gstRate !== null && g.gstRate !== null && gstRate !== g.gstRate) {
      errors.push(`Row ${rowNo}: gst_rate for ${g.name} differs from row ${g.firstRow}. Use one GST rate per item.`);
    }
    if (g.gstRate === null) g.gstRate = gstRate;

    if (variant) {
      if (g.variants.some((v) => v.name.toLowerCase() === variant.toLowerCase())) {
        errors.push(`Row ${rowNo}: ${g.name} already has a variant named ${variant}.`);
      } else if (pricePaise !== null) g.variants.push({ name: variant, pricePaise });
      else g.variants.push({ name: variant, pricePaise: 0 });
    } else {
      g.plain++;
      if (pricePaise !== null) g.price = pricePaise;
    }
    if ((g.plain > 0 && g.variants.length > 0) || g.plain > 1) {
      if (!g.mixReported) {
        errors.push(
          g.plain > 1 && g.variants.length === 0
            ? `Row ${rowNo}: ${g.name} has more than one row without a variant. Give every row a variant, or use a single row.`
            : `Row ${rowNo}: ${g.name} has rows with and without a variant. Give every row a variant, or use a single row.`,
        );
        g.mixReported = true;
      }
    }
    if (addonList && addonList.length) {
      if (g.addons === null) {
        g.addons = addonList;
        g.addonsRow = rowNo;
      } else if (addonKey(g.addons) !== addonKey(addonList)) {
        errors.push(`Row ${rowNo}: add-ons for ${g.name} differ from row ${g.addonsRow}. List the add-ons on one row.`);
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  const items = [...groups.values()].map((g) => ({
    category: g.category,
    name: g.name,
    gstRate: g.gstRate!,
    pricePaise: g.variants.length ? Math.min(...g.variants.map((v) => v.pricePaise)) : g.price!,
    variants: g.variants,
    addons: g.addons ?? [],
  }));
  return { ok: true, categories: [...categories.values()], items };
}
