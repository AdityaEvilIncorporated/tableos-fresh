import type { PrintLine } from '../../escpos/encode.ts';

/**
 * On-screen 80 mm preview of a print job: exactly the lines decoded from its ESC/POS bytes.
 * Accepts plain strings or decoded lines (bold and double size are shown).
 */
export function ReceiptPreview({ lines, title }: { lines: (string | PrintLine)[]; title?: string }) {
  return (
    <figure className="receipt" aria-label="80 mm print preview">
      {title ? <figcaption className="sr-only">{title}</figcaption> : null}
      <pre>
        {lines.map((l, i) => {
          const line = typeof l === 'string' ? { text: l } : l;
          const cls = [line.bold ? 'b' : '', line.size === 2 ? 'x2' : ''].filter(Boolean).join(' ');
          return (
            <span key={i} className={cls || undefined}>
              {line.text}
              {'\n'}
            </span>
          );
        })}
      </pre>
    </figure>
  );
}
