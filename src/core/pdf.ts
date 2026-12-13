/**
 * A very small PDF writer: A4 pages with Helvetica text, filled rectangles and thin dashed lines.
 * Enough for printable sheets (table QR codes, the staff PIN slip, the welcome kit). No dependency.
 */

export const A4 = { w: 595.28, h: 841.89 };

// Helvetica glyph widths (1/1000 em) for ASCII 32..126, from the standard font metrics.
const W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667,
  611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833,
  556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** Text the standard fonts can show: Latin letters stay, anything else becomes '?'. ₹ is written as Rs. */
export function pdfSafe(s: string): string {
  return s.replace(/₹\s?/g, 'Rs ').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '?');
}

export function textWidth(s: string, size: number, bold = false): number {
  let w = 0;
  for (const ch of pdfSafe(s)) w += W[ch.charCodeAt(0) - 32] ?? 556;
  return (w * size * (bold ? 1.06 : 1)) / 1000;
}

/** Shorten text with "..." to fit a width. */
export function fit(s: string, size: number, max: number, bold = false): string {
  if (textWidth(s, size, bold) <= max) return s;
  let t = s;
  while (t.length > 1 && textWidth(`${t}...`, size, bold) > max) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

const esc = (s: string) => pdfSafe(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const n = (x: number) => (Math.round(x * 100) / 100).toString();

export class PdfPage {
  ops: string[] = [];
  /** Text with its baseline at y (points from the bottom). align: left edge, centre or right edge at x. */
  text(x: number, y: number, s: string, size: number, opts: { bold?: boolean; align?: 'left' | 'center' | 'right'; gray?: number } = {}) {
    const w = textWidth(s, size, opts.bold);
    const left = opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x;
    const g = opts.gray ?? 0;
    this.ops.push(`${n(g)} g BT /${opts.bold ? 'F2' : 'F1'} ${n(size)} Tf ${n(left)} ${n(y)} Td (${esc(s)}) Tj ET`);
  }
  rect(x: number, y: number, w: number, h: number, gray = 0) {
    this.ops.push(`${n(gray)} g ${n(x)} ${n(y)} ${n(w)} ${n(h)} re f`);
  }
  /** A thin dashed rectangle outline (cut lines). */
  dashed(x: number, y: number, w: number, h: number, gray = 0.75) {
    this.ops.push(`q ${n(gray)} G 0.5 w [3 3] 0 d ${n(x)} ${n(y)} ${n(w)} ${n(h)} re S Q`);
  }
  line(x1: number, y1: number, x2: number, y2: number, gray = 0.6, width = 0.75) {
    this.ops.push(`q ${n(gray)} G ${n(width)} w ${n(x1)} ${n(y1)} m ${n(x2)} ${n(y2)} l S Q`);
  }
  /** A QR code from its module matrix (size × size, row-major, true = dark) with its lower-left corner at x, y. */
  qr(x: number, y: number, side: number, modules: { size: number; get: (r: number, c: number) => boolean }) {
    const m = side / modules.size;
    const parts: string[] = [];
    for (let r = 0; r < modules.size; r++) {
      let c = 0;
      while (c < modules.size) {
        if (!modules.get(r, c)) {
          c++;
          continue;
        }
        const start = c;
        while (c < modules.size && modules.get(r, c)) c++;
        parts.push(`${n(x + start * m)} ${n(y + side - (r + 1) * m)} ${n((c - start) * m)} ${n(m)} re`);
      }
    }
    this.ops.push(`0 g ${parts.join(' ')} f`);
  }
}

export class PdfDoc {
  pages: PdfPage[] = [];
  constructor(readonly title = 'TableOS') {}
  page(): PdfPage {
    const p = new PdfPage();
    this.pages.push(p);
    return p;
  }
  toBuffer(): Buffer {
    const objs: string[] = [];
    const add = (body: string) => {
      objs.push(body);
      return objs.length;
    };
    add('<< /Type /Catalog /Pages 2 0 R >>');
    add(''); // pages, filled in below
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    add(`<< /Title (${esc(this.title)}) /Producer (TableOS) >>`);
    const kids: number[] = [];
    for (const p of this.pages.length ? this.pages : [new PdfPage()]) {
      const stream = p.ops.join('\n');
      const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${content} 0 R >>`));
    }
    objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    let out = '%PDF-1.4\n';
    const offsets: number[] = [];
    objs.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, 'latin1'));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}
