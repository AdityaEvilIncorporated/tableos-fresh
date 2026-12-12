/** Money is always an integer number of paise. These helpers only format it. */

function groupIndian(rupees: string): string {
  if (rupees.length <= 3) return rupees;
  const head = rupees.slice(0, -3);
  const tail = rupees.slice(-3);
  return `${head.replace(/\B(?=(\d{2})+$)/g, ',')},${tail}`;
}

function split(paise: number): { negative: boolean; rupees: string; fraction: string } {
  if (!Number.isSafeInteger(paise)) throw new RangeError(`Amount must be a whole number of paise, got ${paise}`);
  const abs = Math.abs(paise);
  return {
    negative: paise < 0,
    rupees: groupIndian(String(Math.trunc(abs / 100))),
    fraction: String(abs % 100).padStart(2, '0'),
  };
}

/** Screen format with Indian grouping: 12345600 -> "₹1,23,456.00". */
export function formatPaise(paise: number): string {
  const { negative, rupees, fraction } = split(paise);
  return `${negative ? '-' : ''}₹${rupees}.${fraction}`;
}

/** Printout format (thermal fonts often lack ₹): 26300 -> "Rs. 263.00". */
export function formatPrintRupees(paise: number): string {
  const { negative, rupees, fraction } = split(paise);
  return `${negative ? '-' : ''}Rs. ${rupees}.${fraction}`;
}

/** Parse a rupee string such as "262.50" or "1,23,456" into paise. Returns null if invalid. */
export function parseRupees(input: string): number | null {
  const s = input.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const paise = Number(m[2]) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] ? -paise : paise;
}
