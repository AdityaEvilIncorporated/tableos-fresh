/**
 * Fast menu import (docs/onboarding-plan.md 7.3): every source (file, pasted cells, a typed list, a photo) becomes
 * the same draft rows, checked here and shown on one review screen. Saving turns the rows into the import CSV, so the
 * existing all-or-nothing import does the writing. Pure code: used by the server and the browser.
 */
import { parseCsv } from '../core/csv.ts';

export const FIELDS = ['category', 'item', 'variant', 'price', 'gst_rate', 'addons'] as const;
export type MenuField = (typeof FIELDS)[number];
export const FIELD_LABEL: Record<MenuField, string> = {
  category: 'Category', item: 'Item', variant: 'Variant', price: 'Price', gst_rate: 'GST %', addons: 'Add-ons',
};
export const GST_CHOICES = [0, 5, 12, 18];
export const MAX_DRAFT_ROWS = 1000;
export const MAX_PRICE_RUPEES = 100_000;

export interface DraftRow {
  category: string;
  item: string;
  variant: string;
  price: string;
  gst_rate: string;
  addons: string;
}
export interface RowIssue {
  level: 'error' | 'warn';
  field: MenuField;
  text: string;
}
export interface CheckedRow extends DraftRow {
  issues: RowIssue[];
}
export type Mapping = Record<MenuField, number | null>;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%]/g, '');
const GUESS: Record<MenuField, string[]> = {
  category: ['category', 'categoryname', 'section', 'menusection', 'group', 'menugroup', 'cat', 'course'],
  item: ['item', 'itemname', 'name', 'dish', 'dishname', 'product', 'productname', 'menuitem', 'particulars'],
  variant: ['variant', 'variantname', 'size', 'portion', 'halffull', 'quantity', 'qty'],
  price: ['price', 'rate', 'mrp', 'pricers', 'price₹', 'pricerupees', 'amount', 'sellingprice', 'cost', 'rs'],
  gst_rate: ['gstrate', 'gst', 'gst%', 'tax', 'tax%', 'taxrate', 'gstpercent', 'taxpercent'],
  addons: ['addons', 'addon', 'extras', 'extra', 'toppings'],
};

/** Guess which column holds which field from the header names (`Item Name`, `Rate`, `Price (Rs)`, `Tax %` …). */
export function guessMapping(header: string[]): Mapping {
  const keys = header.map((h) => norm(h).replace(/^(rs|inr)/, '').replace(/(rs|inr|₹)$/, ''));
  const used = new Set<number>();
  const out = {} as Mapping;
  for (const f of FIELDS) {
    let at = keys.findIndex((k, i) => !used.has(i) && GUESS[f].includes(k));
    if (at < 0) at = keys.findIndex((k, i) => !used.has(i) && k.length > 1 && GUESS[f].some((g) => g.length > 2 && k.includes(g)));
    out[f] = at < 0 ? null : at;
    if (at >= 0) used.add(at);
  }
  return out;
}

/** A stable key for a header row, to remember the mapping chosen for files shaped like it. */
export const headerKey = (header: string[]) => header.map(norm).join('|');

/** Cells (first row = header) to draft rows with a column mapping. */
export function rowsFromTable(cells: string[][], mapping: Mapping): DraftRow[] {
  const out: DraftRow[] = [];
  for (const r of cells.slice(1)) {
    if (r.every((c) => !String(c ?? '').trim())) continue;
    const get = (f: MenuField) => (mapping[f] == null ? '' : String(r[mapping[f]!] ?? '').trim());
    out.push({ category: get('category'), item: get('item'), variant: get('variant'), price: get('price'), gst_rate: get('gst_rate'), addons: get('addons') });
  }
  return out;
}

/** Cells pasted from Excel or Google Sheets (tab separated), or a CSV file. */
export function readCells(text: string): string[][] {
  const sep = text.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',';
  const rows = parseCsv(text, sep);
  while (rows.length && rows[rows.length - 1].every((f) => !f.trim())) rows.pop();
  return rows;
}

const PRICE = String.raw`(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d{1,2}))?\s*(?:/-|rs\.?)?`;
const TRAILING_PRICE = new RegExp(String.raw`^(.*?)[\s:\-–—.|]*${PRICE}\s*$`, 'i');
const PAIR = new RegExp(String.raw`^\s*([^\d₹]+?)\s*[:\-–]?\s*${PRICE}\s*$`, 'i');
const priceText = (whole: string, paise?: string) => whole.replace(/,/g, '') + (paise ? `.${paise}` : '');

/**
 * A typed list in the style of food apps: category headings on their own line, then lines like
 * `Paneer Butter Masala ₹280`, `Dal Makhani (Half ₹150 / Full ₹260)` or `Lassi (Sweet/Salted) 60/55`.
 * Rules only; anything it cannot read becomes a row with an empty price for the reviewer to fix.
 */
export function parseList(text: string): DraftRow[] {
  const out: DraftRow[] = [];
  let category = '';
  const row = (item: string, variant: string, price: string): DraftRow => ({ category: category || 'Menu', item, variant, price, gst_rate: '', addons: '' });
  const lines = text.split(/\r?\n/).map((raw) => raw.replace(/^[\s•*·\-–—]+/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  /** The line as priced rows, or null when it has no price. */
  const priced = (line: string): [string, string, string][] | null => {
    // Name (A ₹1 / B ₹2)
    const br = /^(.*?)\s*\(([^)]*\d[^)]*)\)\s*$/.exec(line);
    if (br) {
      const pairs = br[2].split(/[/,|]/).map((p) => PAIR.exec(p));
      if (pairs.length > 1 && pairs.every(Boolean)) return pairs.map((m) => [br[1].trim(), m![1].trim(), priceText(m![2], m![3])]);
    }
    // Name (A/B) 1/2
    const split = /^(.*?)\s*\(([^)\d]+)\)\s*[:\-–]?\s*(.+)$/.exec(line);
    if (split) {
      const names = split[2].split('/').map((x) => x.trim());
      const prices = split[3].split('/').map((p) => new RegExp(`^\\s*${PRICE}\\s*$`, 'i').exec(p));
      if (names.length > 1 && names.length === prices.length && prices.every(Boolean)) {
        return names.map((n, i) => [split[1].trim(), n, priceText(prices[i]![1], prices[i]![2])]);
      }
    }
    const m = TRAILING_PRICE.exec(line);
    return m && m[1].trim() ? [[m[1].trim(), '', priceText(m[2], m[3])]] : null;
  };
  lines.forEach((line, i) => {
    const rows = priced(line);
    if (rows) {
      for (const [item, variant, price] of rows) out.push(row(item, variant, price));
      return;
    }
    // No price: a heading when it ends with a colon, or is short and followed by a priced line; otherwise an item still to be priced.
    const next = lines[i + 1];
    if (/:$/.test(line) || (line.length <= 40 && next !== undefined && priced(next))) category = line.replace(/[:\-–—]+$/, '').trim();
    else out.push(row(line, '', ''));
  });
  return out;
}

/** "₹1,250", "Rs. 250/-", "250.5" to "1250", "250", "250.5"; anything else is returned trimmed. */
export function cleanPrice(s: string): string {
  const t = s.trim().replace(/^(₹|rs\.?|inr)\s*/i, '').replace(/\s*(\/-|rs\.?)$/i, '').trim();
  return /^\d{1,3}(,\d{2,3})+(\.\d{1,2})?$/.test(t) ? t.replace(/,/g, '') : t;
}
const cleanGst = (s: string) => s.trim().replace(/\s*%$/, '').replace(/^(\d+)\.0+$/, '$1');
const rupees = (s: string) => (/^\d{1,7}(\.\d{1,2})?$/.test(s) ? Number(s) : null);
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

function addonsOk(s: string) {
  if (!s.trim()) return true;
  const names = new Set<string>();
  for (const part of s.split(';')) {
    if (!part.trim()) continue;
    const i = part.lastIndexOf(':');
    if (i <= 0 || rupees(part.slice(i + 1).trim()) === null) return false;
    const n = part.slice(0, i).trim().toLowerCase();
    if (!n || n.length > 60 || names.has(n)) return false;
    names.add(n);
  }
  return true;
}

/**
 * The review screen checks. Errors block saving; warnings (amber) ask the reviewer to look.
 * A missing GST rate is filled from the category's usual rate (or `defaultGst`) and marked amber.
 */
export function checkRows(rows: DraftRow[], defaultGst = 5): { rows: CheckedRow[]; errors: number; warnings: number } {
  const clean = rows.map((r) => ({
    category: r.category.trim(), item: r.item.trim(), variant: r.variant.trim(), price: cleanPrice(r.price), gst_rate: cleanGst(r.gst_rate), addons: r.addons.trim(),
  }));
  // The category's usual GST rate, and its median price.
  const byCat = new Map<string, { gst: Map<string, number>; prices: number[] }>();
  for (const r of clean) {
    const k = r.category.toLowerCase();
    const e = byCat.get(k) ?? { gst: new Map<string, number>(), prices: [] as number[] };
    if (GST_CHOICES.includes(Number(r.gst_rate)) && r.gst_rate !== '') e.gst.set(r.gst_rate, (e.gst.get(r.gst_rate) ?? 0) + 1);
    const p = rupees(r.price);
    if (p) e.prices.push(p);
    byCat.set(k, e);
  }
  const median = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
  };
  const seen = new Map<string, number>();
  const out = clean.map((r, i) => {
    const issues: RowIssue[] = [];
    const err = (field: MenuField, text: string) => issues.push({ level: 'error', field, text });
    const warn = (field: MenuField, text: string) => issues.push({ level: 'warn', field, text });
    const cat = byCat.get(r.category.toLowerCase())!;
    if (!r.category) err('category', 'Add a category.');
    else if (r.category.length > 40) err('category', 'Category: at most 40 characters.');
    if (!r.item) err('item', 'Add the item name.');
    else if (r.item.length > 60) err('item', 'Item name: at most 60 characters.');
    if (r.variant.length > 40) err('variant', 'Variant: at most 40 characters.');
    const p = rupees(r.price);
    if (!r.price) err('price', r.variant ? `Add a price for ${r.variant}.` : 'Add a price.');
    else if (p === null) err('price', 'Price must be a number like 250 or 250.50.');
    else if (p === 0) err('price', 'Price is 0. Type the real price.');
    else if (p > MAX_PRICE_RUPEES) err('price', `Price is above ${inr(MAX_PRICE_RUPEES)}. Check it.`);
    else if (cat.prices.length >= 3 && p >= 10 * median(cat.prices)) {
      warn('price', `Much higher than other items in ${r.category} (usual ${inr(median(cat.prices))}). Check for a typo.`);
    }
    let gst = r.gst_rate;
    if (!gst) {
      const usual = [...cat.gst.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? String(defaultGst);
      gst = usual;
      warn('gst_rate', `GST filled in as ${usual}%. Check it.`);
    } else if (!GST_CHOICES.includes(Number(gst)) || !/^\d+$/.test(gst)) err('gst_rate', 'GST must be 0, 5, 12 or 18.');
    if (!addonsOk(r.addons)) err('addons', 'Add-ons must look like Extra butter:15; Raita:40.');
    const key = `${r.category.toLowerCase()}\u0000${r.item.toLowerCase()}\u0000${r.variant.toLowerCase()}`;
    if (r.item && seen.has(key)) err('item', `Same as row ${seen.get(key)! + 1}. Remove one or change the name.`);
    else seen.set(key, i);
    return { ...r, gst_rate: gst, issues };
  });
  // Rows of one item with and without a variant cannot both be imported.
  const plain = new Map<string, number>();
  const withVariant = new Set<string>();
  out.forEach((r) => {
    const k = `${r.category.toLowerCase()}\u0000${r.item.toLowerCase()}`;
    if (r.variant) withVariant.add(k);
    else plain.set(k, (plain.get(k) ?? 0) + 1);
  });
  out.forEach((r) => {
    const k = `${r.category.toLowerCase()}\u0000${r.item.toLowerCase()}`;
    if (!r.variant && withVariant.has(k)) r.issues.push({ level: 'error', field: 'variant', text: `${r.item} also has rows with a variant. Name this one, like Regular.` });
  });
  const count = (l: RowIssue['level']) => out.filter((r) => r.issues.some((x) => x.level === l)).length;
  return { rows: out, errors: count('error'), warnings: count('warn') };
}

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
/** Checked rows to the import CSV (category,item,variant,price,gst_rate,addons). */
export function rowsToCsv(rows: DraftRow[]): string {
  return [FIELDS.join(','), ...rows.map((r) => FIELDS.map((f) => csvCell(r[f])).join(','))].join('\n') + '\n';
}

export const SAMPLE_ROWS: DraftRow[] = [
  { category: 'Starters', item: 'Paneer Tikka', variant: 'Half', price: '180', gst_rate: '5', addons: '' },
  { category: 'Starters', item: 'Paneer Tikka', variant: 'Full', price: '320', gst_rate: '5', addons: '' },
  { category: 'Main Course', item: 'Dal Makhani', variant: '', price: '260', gst_rate: '5', addons: 'Extra butter:15' },
  { category: 'Main Course', item: 'Butter Naan', variant: '', price: '60', gst_rate: '5', addons: '' },
  { category: 'Beverages', item: 'Masala Chai', variant: '', price: '30', gst_rate: '5', addons: '' },
];
