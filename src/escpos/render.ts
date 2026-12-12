import type { PrintLine } from './encode.ts';

/** Decode ESC/POS bytes back into the printed lines (for previews and .txt copies). */
export function decodeEscpos(bytes: Uint8Array): PrintLine[] {
  const lines: PrintLine[] = [];
  let bold = false;
  let size: 1 | 2 = 1;
  let cur = '';
  let curBold = false;
  let curSize: 1 | 2 = 1;
  let started = false;
  const mark = () => {
    if (!started) {
      curBold = bold;
      curSize = size;
      started = true;
    }
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x1b) {
      const cmd = bytes[i + 1];
      if (cmd === 0x40) i += 1;
      else if (cmd === 0x45) {
        bold = bytes[i + 2] === 1;
        i += 2;
      } else if (cmd === 0x64) {
        const n = bytes[i + 2];
        if (started) {
          lines.push({ text: cur, bold: curBold, size: curSize });
          cur = '';
          started = false;
        }
        for (let k = 0; k < n; k++) lines.push({ text: '' });
        i += 2;
      } else if (cmd === 0x61) i += 2;
      else i += 1;
    } else if (b === 0x1d) {
      const cmd = bytes[i + 1];
      if (cmd === 0x21) {
        size = bytes[i + 2] & 0x0f ? 2 : 1;
        i += 2;
      } else if (cmd === 0x56) i += bytes[i + 2] === 0x41 || bytes[i + 2] === 0x42 ? 3 : 2;
      else i += 1;
    } else if (b === 0x0a) {
      mark();
      lines.push({ text: cur, bold: curBold, size: curSize });
      cur = '';
      started = false;
    } else if (b >= 0x20 && b < 0x7f) {
      mark();
      cur += String.fromCharCode(b);
    }
  }
  if (started) lines.push({ text: cur, bold: curBold, size: curSize });
  // Trailing feed lines are paper, not content.
  while (lines.length && lines[lines.length - 1].text === '') lines.pop();
  return lines;
}

/** The printed lines as plain text. */
export function renderEscpos(bytes: Uint8Array): string[] {
  return decodeEscpos(bytes).map((l) => l.text);
}
