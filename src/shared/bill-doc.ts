import type { BillDoc } from '../escpos/documents.ts';

export interface BillLike {
  invoice: string;
  status: string;
  table: string;
  date: string;
  time: string;
  restaurant: BillDoc['restaurant'];
  lines: { name: string; variant: string | null; qty: number; rate: number; amount: number }[];
  subtotal: number;
  discount: number;
  discountKind: 'percent' | 'amount' | null;
  discountValue: number | null;
  taxes: { rate: number; cgst: number; sgst: number }[];
  roundOff: number;
  total: number;
  payments: { method: string; amount: number }[];
  isTest?: boolean;
}

/** The printable bill document for a stored bill (screen preview and print jobs use the same lines). */
export function billToDoc(b: BillLike): BillDoc {
  return {
    type: 'bill',
    restaurant: b.restaurant,
    invoiceNumber: b.invoice,
    date: b.date,
    time: b.time,
    table: b.table,
    lines: b.lines,
    subtotal: b.subtotal,
    discount: b.discount,
    discountLabel: b.discountKind === 'percent' ? `Discount ${b.discountValue}%` : 'Discount',
    taxes: b.taxes.map((t) => ({ rate: t.rate, cgst: t.cgst, sgst: t.sgst })),
    roundOff: b.roundOff,
    total: b.total,
    payments: b.payments.map((p) => ({ method: p.method === 'upi' ? 'UPI' : p.method, amount: p.amount })),
    // A training bill is closed as void but prints only the TEST heading.
    void: b.status === 'void' && !b.isTest,
    test: Boolean(b.isTest),
  };
}
