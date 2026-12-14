import { isOrderLabel, placeOf } from '../shared/place.ts';
import { formatPrintRupees } from '../core/money.ts';
import { billTitle, COMPOSITION_NOTE, type TaxRegime } from '../core/tax.ts';
import { COLS, encodeLines, toPrintable, type PrintLine } from './encode.ts';

export interface BillDoc {
  type: 'bill';
  restaurant: { name: string; address: string; gstin: string | null; fssai: string | null };
  invoiceNumber: string;
  /** Training-mode bill from the setup wizard: not a tax invoice. */
  test?: boolean;
  date: string; // DD-MM-YYYY
  time: string; // HH:mm
  table: string;
  lines: { name: string; variant?: string | null; qty: number; rate: number; amount: number }[];
  subtotal: number;
  discount: number;
  discountLabel?: string;
  taxes: { rate: number; cgst: number; sgst: number }[];
  /** GST regime (src/core/tax.ts); missing means regular. Composition and unregistered print a bill of supply. */
  regime?: TaxRegime;
  /** State VAT by rate (percent), printed after GST. */
  vatTaxes?: { rate: number; vat: number }[];
  roundOff: number;
  total: number;
  payments?: { method: string; amount: number }[];
  change?: number;
  /** A voided bill keeps its number and prints VOID. */
  void?: boolean;
}

export interface TicketLine {
  qty: number;
  name: string;
  variant?: string | null;
  addons?: string[];
  note?: string | null;
}

export interface KotDoc {
  type: 'kot';
  number: number;
  table: string;
  date: string;
  time: string;
  staff: string;
  /** Printed when the outlet has more than one station (kitchen, bar, ...). */
  station?: string | null;
  lines: TicketLine[];
}

export interface CancelDoc extends Omit<KotDoc, 'type'> {
  type: 'cancel';
  reason: string;
}

export interface TestDoc {
  type: 'test';
  outlet: string;
  date: string;
  time: string;
}

export type PrintDoc = BillDoc | KotDoc | CancelDoc | TestDoc;

// ---------- layout helpers ----------
export const center = (s: string, width = COLS) => {
  const t = toPrintable(s).slice(0, width);
  return ' '.repeat(Math.floor((width - t.length) / 2)) + t;
};
/** Left text and right text on one line; the left side is cut if both do not fit. */
export const lr = (left: string, right: string, width = COLS) => {
  const r = toPrintable(right);
  const l = toPrintable(left).slice(0, Math.max(0, width - r.length - 1));
  return l + ' '.repeat(width - l.length - r.length) + r;
};
export const rule = (ch = '-') => ch.repeat(COLS);

/** Wrap at word boundaries to width; words longer than width are split. */
export function wrap(s: string, width: number): string[] {
  const words = toPrintable(s).split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = '';
  for (let w of words) {
    while (w.length > width) {
      if (line) {
        out.push(line);
        line = '';
      }
      out.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += ` ${w}`;
    else {
      out.push(line);
      line = w;
    }
  }
  if (line || !out.length) out.push(line);
  return out;
}

/** Amount without the "Rs. " prefix: 25000 -> "250.00", 12345600 -> "1,23,456.00". */
const amt = (paise: number) => formatPrintRupees(paise).replace('Rs. ', '');
const pct = (rate: number) => `${rate / 2}`.replace(/\.0$/, '');

const T = (text: string, o: Omit<PrintLine, 'text'> = {}): PrintLine => ({ text, ...o });

// ---------- documents ----------
function billLines(d: BillDoc): PrintLine[] {
  const NAME = 22; // Item(22) Qty(4) Rate(10) Amount(12) = 48
  const row = (name: string, qty: string, rate: string, amount: string) =>
    name.padEnd(NAME) + qty.padStart(4) + rate.padStart(10) + amount.padStart(12);
  const out: PrintLine[] = [
    T(center(d.restaurant.name), { bold: true }),
    ...wrap(d.restaurant.address, COLS).map((l) => T(center(l))),
    ...(d.restaurant.gstin && d.regime !== 'unregistered' ? [T(center(`GSTIN: ${d.restaurant.gstin}`))] : []),
    ...(d.restaurant.fssai ? [T(center(`FSSAI: ${d.restaurant.fssai}`))] : []),
    T(center(d.test ? 'TEST - NOT A TAX INVOICE' : billTitle(d.regime ?? 'regular', d.restaurant.gstin)), { bold: true }),
    ...(d.regime === 'composition' ? wrap(COMPOSITION_NOTE, COLS).map((l) => T(center(l))) : []),
    ...(d.void ? [T(center('*** VOID ***'), { bold: true })] : []),
    T(rule()),
    T(lr(`Invoice: ${d.invoiceNumber}`, placeOf(d.table))),
    T(lr(d.date, d.time)),
    T(rule('=')),
    T(row('Item', 'Qty', 'Rate', 'Amount')),
    T(rule()),
  ];
  for (const l of d.lines) {
    const name = l.variant ? `${l.name} (${l.variant})` : l.name;
    const parts = wrap(name, NAME - 1);
    parts.slice(0, -1).forEach((p) => out.push(T(p)));
    out.push(T(row(parts[parts.length - 1], String(l.qty), amt(l.rate), amt(l.amount))));
  }
  out.push(T(rule()), T(lr('Subtotal', amt(d.subtotal))));
  if (d.discount) out.push(T(lr(d.discountLabel ?? 'Discount', `-${amt(d.discount)}`)));
  for (const t of d.taxes) {
    out.push(T(lr(`CGST ${pct(t.rate)}%`, amt(t.cgst))), T(lr(`SGST ${pct(t.rate)}%`, amt(t.sgst))));
  }
  for (const v of d.vatTaxes ?? []) out.push(T(lr(`VAT ${v.rate}%`, amt(v.vat))));
  if (d.roundOff) out.push(T(lr('Round off', `${d.roundOff < 0 ? '-' : ''}${amt(Math.abs(d.roundOff))}`)));
  out.push(T(rule('=')), T(lr('TOTAL', formatPrintRupees(d.total)), { bold: true }), T(rule('=')));
  for (const p of d.payments ?? []) out.push(T(lr(`Paid by ${p.method[0].toUpperCase()}${p.method.slice(1)}`, amt(p.amount))));
  if (d.change) out.push(T(lr('Change', amt(d.change))));
  out.push(T(''), T(center('Thank you. Please visit again.')));
  return out;
}

function ticketItem(l: TicketLine): PrintLine[] {
  let name = l.name;
  if (l.variant) name += ` (${l.variant})`;
  if (l.addons?.length) name += ` + ${l.addons.join(', ')}`;
  const [first, ...rest] = wrap(`${l.qty} x ${name}`, COLS);
  const out = [T(first, { bold: true }), ...rest.map((r) => T(`    ${r}`, { bold: true }))];
  if (l.note) out.push(...wrap(`Note: ${l.note}`, COLS - 4).map((r) => T(`    ${r}`)));
  return out;
}

function kotLines(d: KotDoc | CancelDoc): PrintLine[] {
  const out: PrintLine[] = [];
  if (d.type === 'cancel') out.push(T(center('*** CANCELLED ***', COLS / 2), { bold: true, size: 2 }));
  out.push(
    T(center(d.type === 'cancel' ? 'CANCELLED ITEMS' : 'KITCHEN TICKET')),
    T(rule('=')),
    T(`${isOrderLabel(d.table) ? 'ORDER' : 'TABLE'} ${toPrintable(d.table)}`, { bold: true, size: 2 }),
    T(`KOT #${d.number}   ${placeOf(toPrintable(d.table))}`, { bold: true }),
    T(lr(d.date, d.time)),
    T(`Staff: ${toPrintable(d.staff)}`),
    ...(d.station ? [T(`Station: ${toPrintable(d.station)}`, { bold: true })] : []),
    T(rule()),
  );
  for (const l of d.lines) out.push(...ticketItem(l));
  out.push(T(rule()));
  if (d.type === 'cancel') out.push(...wrap(`Reason: ${d.reason}`, COLS).map((r) => T(r, { bold: true })));
  return out;
}

function testLines(d: TestDoc): PrintLine[] {
  return [
    T(center('TEST PRINT', COLS / 2), { bold: true, size: 2 }),
    T(rule()),
    T(center(d.outlet)),
    T(center(`${d.date} ${d.time}`)),
    T(rule()),
    T('If you can read this, the printer works.'),
  ];
}

export function documentLines(doc: PrintDoc, opts: { reprint?: boolean } = {}): PrintLine[] {
  const body = doc.type === 'bill' ? billLines(doc) : doc.type === 'test' ? testLines(doc) : kotLines(doc);
  return opts.reprint ? [T(center('*** REPRINT ***'), { bold: true }), ...body] : body;
}

/** The ESC/POS bytes for a document. Identical for virtual and network printing. */
export function encodeDocument(doc: PrintDoc, opts: { reprint?: boolean } = {}): Uint8Array {
  return encodeLines(documentLines(doc, opts));
}
