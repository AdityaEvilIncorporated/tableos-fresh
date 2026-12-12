import { createElement as h } from 'react';
import type { PrintLine } from '../../escpos/encode.ts';

/**
 * On-screen 80 mm preview of a print job: exactly the lines decoded from its ESC/POS bytes.
 * Accepts plain strings or decoded lines (bold and double size are shown).
 * Written without JSX so server code and tests can render it with any toolchain.
 */
export function ReceiptPreview({ lines, title }: { lines: (string | PrintLine)[]; title?: string }) {
  return h(
    'figure',
    { className: 'receipt', 'aria-label': '80 mm print preview', tabIndex: 0 },
    title ? h('figcaption', { className: 'sr-only' }, title) : null,
    h(
      'pre',
      null,
      lines.map((l, i) => {
        const line = typeof l === 'string' ? { text: l } : l;
        const cls = [line.bold ? 'b' : '', line.size === 2 ? 'x2' : ''].filter(Boolean).join(' ');
        return h('span', { key: i, className: cls || undefined }, line.text, '\n');
      }),
    ),
  );
}
