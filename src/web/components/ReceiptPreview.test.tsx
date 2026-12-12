// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { decodeEscpos, encodeDocument } from '../../escpos/index.ts';
import { ReceiptPreview } from './ReceiptPreview.tsx';

describe('ReceiptPreview', () => {
  it('shows the decoded lines, keeping spaces', () => {
    const lines = decodeEscpos(encodeDocument({ type: 'kot', number: 1, table: 'T1', date: '14-12-2026', time: '12:30', staff: 'Ravi', lines: [{ qty: 2, name: 'Paneer Tikka' }] }));
    render(<ReceiptPreview lines={lines} />);
    const fig = screen.getByRole('figure', { name: '80 mm print preview' });
    expect(fig.textContent).toContain('KOT #1   Table T1');
    expect(fig.querySelector('.x2')?.textContent).toContain('TABLE T1');
  });
});
