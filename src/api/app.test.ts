import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../core/errors.ts';
import { createClient, startTestServer, type TestServer } from '../testing/harness.ts';

describe('server', () => {
  let s: TestServer;
  let api: ReturnType<typeof createClient>;
  beforeAll(async () => {
    const webDir = mkdtempSync(path.join(tmpdir(), 'web-'));
    writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>TableOS</title>');
    writeFileSync(path.join(webDir, 'robots.txt'), 'ok');
    s = await startTestServer({ now: '2026-12-12T06:00:00Z', webDir });
    s.app.get('/api/_boom', () => {
      throw new AppError(409, 'test_conflict', 'Test conflict. Do something else.');
    });
    api = createClient(s.url);
  });
  afterAll(() => s.close());

  it('serves health and version', async () => {
    expect((await api.get('/health')).text).toBe('ok');
    expect((await api.get('/api/version')).body).toEqual({ version: '0.1.0' });
  });
  it('serves the SPA for screen paths and static files as is', async () => {
    for (const p of ['/', '/restaurants', '/order/DEMO-T1']) {
      const r = await api.get(p);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(r.text).toContain('<title>TableOS</title>');
    }
    expect((await api.get('/robots.txt')).text).toBe('ok');
  });
  it('blocks path traversal', async () => {
    const r = await api.get('/..%2Fpackage.json');
    expect(r.text).toContain('<title>TableOS</title>');
  });
  it('returns JSON 404 for unknown API routes', async () => {
    for (const m of ['GET', 'POST']) {
      const r = await api.request(m, '/api/nope', m === 'POST' ? {} : undefined);
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('not_found');
      expect(r.body.error.message.length).toBeGreaterThan(0);
    }
  });
  it('maps AppError and bad JSON', async () => {
    const r = await api.get('/api/_boom');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('test_conflict');
    const bad = await api.post('/api/test/clock', '{not json', { 'content-type': 'application/json' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('invalid_json');
  });
  it('controls the clock', async () => {
    const r = await api.post('/api/test/clock', { now: '2027-04-01T00:00:00Z' });
    expect(r.body.now.startsWith('2027-04-01T00:00:0')).toBe(true);
    expect((await api.post('/api/test/clock', { now: 'x' })).status).toBe(422);
    await api.post('/api/test/clock', { now: null });
    expect(Math.abs(Date.parse(s.clock.iso()) - Date.now())).toBeLessThan(2000);
  });
});

describe.skipIf(!process.env.DATABASE_URL)('public menu', () => {
  let s: TestServer;
  beforeAll(async () => {
    const { seed } = await import('../db/seed.ts');
    await seed();
    s = await startTestServer();
  }, 30_000);
  afterAll(() => s.close());

  it('returns the menu for a table code and 404 for an unknown one', async () => {
    const api = createClient(s.url);
    const r = await api.get('/api/public/tables/DEMO-T3/menu');
    expect(r.status).toBe(200);
    expect(r.body.table).toEqual({ code: 'DEMO-T3', label: 'T3' });
    expect(r.body.categories.slice(0, 5).map((c: { name: string }) => c.name)).toEqual(['Starters', 'Main Course', 'Breads', 'Desserts', 'Beverages']);
    expect(JSON.stringify(r.body)).not.toContain('Cold Coffee');
    for (const code of ['SMOKE-CHECK', 'nope', 'DEMO-T999']) {
      const nf = await api.get(`/api/public/tables/${code}/menu`);
      expect(nf.status).toBe(404);
      expect(nf.body.error.message).toBe('This table code is not valid. Please ask the staff.');
    }
  });
});
