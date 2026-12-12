import { test, expect } from '@playwright/test';
import path from 'node:path';
import { loadApp } from '../fixtures/api';

const ROOT = process.env.BS_REPO_ROOT || path.resolve(__dirname, '../../..');
const MOD = [
  '../../src/web/components/ReceiptPreview.tsx', '../../src/client/components/ReceiptPreview.tsx',
  '../../src/shared/escpos/ReceiptPreview.tsx', '../../src/shared/escpos/index.tsx',
  '../../src/shared/escpos/index.ts', '../../src/web/ReceiptPreview.tsx', '../../src/components/ReceiptPreview.tsx',
].map((p) => path.resolve(ROOT, p.replace(/^(\.\.\/)+/, '')));

// ReceiptPreview is a React component: render it to static HTML and inspect the markup.
test('receipt preview exposes "80 mm print preview" with the given lines', async () => {
  const m = await loadApp(MOD);
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const lines = ['KOT #1   Table T1', '2 x Paneer Tikka', 'Note: less spicy'];
  const html = renderToStaticMarkup(React.createElement(m.ReceiptPreview, { lines }));
  expect(html).toMatch(/aria-label="80 mm print preview"|aria-labelledby/);
  for (const l of lines) expect(html).toContain(l.replace(/ {2,}/g, (s) => s)); // spaces kept (pre or nbsp)
});
