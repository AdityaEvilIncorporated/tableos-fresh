/**
 * Format an integer amount in paise using Indian digit grouping (en-IN).
 * Examples:
 *   12345600 -> "₹1,23,456.00"
 *   26250    -> "₹262.50"
 *   -50000   -> "-₹500.00"
 */
function formatIndianRupeeAmount(paise: number): { sign: string; formatted: string } {
  if (!Number.isFinite(paise)) {
    throw new RangeError(`Expected a finite number of paise, received ${paise}`);
  }
  const rounded = Math.round(paise);
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const rupees = Math.floor(abs / 100);
  const remPaise = abs % 100;

  const rupeeStr = String(rupees);
  let groupedRupees: string;
  if (rupeeStr.length <= 3) {
    groupedRupees = rupeeStr;
  } else {
    const last3 = rupeeStr.slice(-3);
    const rest = rupeeStr.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    groupedRupees = `${rest},${last3}`;
  }

  const paiseStr = String(remPaise).padStart(2, '0');
  return { sign, formatted: `${groupedRupees}.${paiseStr}` };
}

export function formatPaise(paise: number): string {
  const { sign, formatted } = formatIndianRupeeAmount(paise);
  return `${sign}₹${formatted}`;
}

/**
 * Format an integer amount in paise for 80 mm thermal printouts using "Rs.".
 * Examples:
 *   26300    -> "Rs. 263.00"
 *   12345600 -> "Rs. 1,23,456.00"
 */
export function formatPrintRupees(paise: number): string {
  const { sign, formatted } = formatIndianRupeeAmount(paise);
  return `${sign}Rs. ${formatted}`;
}
