/**
 * Minimal ESC/POS for 80 mm printers with 48 columns (Font A). Text is pre-laid-out with
 * spaces, so the bytes and the preview always agree. Only these commands are emitted:
 *   ESC @        init               1B 40
 *   ESC E n      bold on/off        1B 45 n
 *   GS ! n       character size     1D 21 n   (0x00 normal, 0x11 double width+height)
 *   LF           end of line        0A
 *   ESC d n      feed n lines       1B 64 n
 *   GS V 66 0    feed and cut       1D 56 42 00
 */
export const COLS = 48;

export interface PrintLine {
  text: string;
  bold?: boolean;
  /** 2 = double width and height: at most 24 characters. */
  size?: 1 | 2;
}

const ESC = 0x1b;
const GS = 0x1d;

/** Thermal printers in code page 437 lack ₹ and most non-ASCII: print plain ASCII. */
export function toPrintable(s: string): string {
  return s
    .replace(/₹\s?/g, 'Rs. ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '');
}

export function encodeLines(lines: PrintLine[], opts: { feed?: number } = {}): Uint8Array {
  const out: number[] = [ESC, 0x40];
  let bold = false;
  let size: 1 | 2 = 1;
  for (const l of lines) {
    const wantBold = !!l.bold;
    const wantSize = l.size ?? 1;
    if (wantBold !== bold) out.push(ESC, 0x45, wantBold ? 1 : 0);
    if (wantSize !== size) out.push(GS, 0x21, wantSize === 2 ? 0x11 : 0x00);
    bold = wantBold;
    size = wantSize;
    const max = wantSize === 2 ? COLS / 2 : COLS;
    const text = toPrintable(l.text).slice(0, max);
    for (let i = 0; i < text.length; i++) out.push(text.charCodeAt(i));
    out.push(0x0a);
  }
  if (bold) out.push(ESC, 0x45, 0);
  if (size !== 1) out.push(GS, 0x21, 0);
  out.push(ESC, 0x64, opts.feed ?? 4);
  out.push(GS, 0x56, 0x42, 0x00);
  return Uint8Array.from(out);
}
