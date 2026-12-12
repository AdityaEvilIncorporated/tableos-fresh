import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { formatPaise, formatPrintRupees } from '../../../src/shared/money.ts';
import { ROOT } from '../paths.ts';

test('health and version', async ({ request }) => {
  const h = await request.get('/health');
  expect(h.status()).toBe(200);
  expect((await h.text()).trim()).toBe('ok');
  const v = await request.get('/api/version');
  expect(await v.json()).toEqual({ version: '0.1.0' });
});

test('both localhost and 127.0.0.1 answer', async ({ request }) => {
  const port = process.env.PORT ?? '3000';
  for (const host of ['localhost', '127.0.0.1']) {
    expect((await request.get(`http://${host}:${port}/health`)).status()).toBe(200);
  }
});

for (const p of ['/', '/restaurants', '/tables', '/order/DEMO-T1']) {
  test(`GET ${p} serves the web app titled TableOS`, async ({ request }) => {
    const r = await request.get(p);
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('text/html');
    expect(await r.text()).toMatch(/<title>\s*TableOS\s*<\/title>/);
  });
}

test('favicon is served', async ({ request }) => {
  const r = await request.get('/favicon.ico');
  expect(r.status()).toBe(200);
});

test('unknown API route is a JSON 404', async ({ request }) => {
  const r = await request.get('/api/does-not-exist');
  expect(r.status()).toBe(404);
  const b = await r.json();
  expect(b.error.code).toBe('not_found');
  expect(String(b.error.message).length).toBeGreaterThan(0);
});

test('db:migrate is idempotent and records each migration once', async () => {
  const run = () => execFileSync('npm', ['run', 'db:migrate'], { stdio: 'pipe', cwd: ROOT });
  run();
  run();
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const r = await c.query('select count(*)::int n, count(distinct name)::int d from schema_migrations');
    expect(r.rows[0].n).toBeGreaterThan(0);
    expect(r.rows[0].n).toBe(r.rows[0].d);
  } finally {
    await c.end();
  }
});

test('money formatting helpers', () => {
  expect(formatPaise(12345600)).toBe('₹1,23,456.00');
  expect(formatPaise(26250)).toBe('₹262.50');
  expect(formatPrintRupees(26300)).toBe('Rs. 263.00');
});
