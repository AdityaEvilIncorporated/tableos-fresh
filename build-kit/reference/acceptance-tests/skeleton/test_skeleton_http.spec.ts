import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Client } from 'pg';
import { loadApp } from '../fixtures/api';

test('health and version', async ({ request }) => {
  const h = await request.get('/health');
  expect(h.status()).toBe(200);
  expect((await h.text()).trim()).toBe('ok');
  const v = await request.get('/api/version');
  expect(v.status()).toBe(200);
  expect(await v.json()).toEqual({ version: '0.1.0' });
});

for (const path of ['/', '/restaurants']) {
  test(`GET ${path} serves the web app titled TableOS`, async ({ request }) => {
    const r = await request.get(path);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('text/html');
    expect(await r.text()).toMatch(/<title>\s*TableOS\s*<\/title>/);
  });
}

test('unknown API route is a JSON 404', async ({ request }) => {
  const r = await request.get('/api/does-not-exist');
  expect(r.status()).toBe(404);
  const b = await r.json();
  expect(b.error.code).toBe('not_found');
  expect(String(b.error.message).length).toBeGreaterThan(0);
});

test('db:migrate is idempotent and records each migration once', async () => {
  const run = () => execFileSync('npm', ['run', 'db:migrate'], { stdio: 'pipe' });
  run();
  run();
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const r = await c.query('select count(*)::int n, count(distinct name)::int d from schema_migrations');
    expect(r.rows[0].n).toBeGreaterThan(0);
    expect(r.rows[0].n).toBe(r.rows[0].d);
  } finally {
    await c.end();
  }
});

test('money formatting helpers', async () => {
  const root = process.env.BS_REPO_ROOT ?? path.resolve(__dirname, '../../..');
  const m = await loadApp([
    'src/shared/money.ts', 'src/shared/money/index.ts', 'shared/money.ts',
    'src/lib/money.ts', 'src/money.ts', 'packages/shared/src/money.ts',
  ].map((p) => path.resolve(root, p)));
  expect(m.formatPaise(12345600)).toBe('₹1,23,456.00');
  expect(m.formatPaise(26250)).toBe('₹262.50');
  expect(m.formatPrintRupees(26300)).toBe('Rs. 263.00');
});
