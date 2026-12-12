import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../core/errors.ts';
import { createClient, startTestServer, type TestClient, type TestServer } from '../testing/harness.ts';

describe('API app and SPA server', () => {
  let server: TestServer;
  let client: TestClient;

  beforeAll(async () => {
    server = await startTestServer({ now: '2026-12-12T06:00:00.000Z' });
    server.app.get('/api/_test/error', () => {
      throw new AppError(409, 'test_conflict', 'This is a test conflict.');
    });
    client = createClient(server.url);
  });

  afterAll(async () => {
    await server.close();
  });

  it('responds to GET /health with 200 ok', async () => {
    const res = await client.get('/health');
    expect(res.status).toBe(200);
    expect(res.text).toBe('ok');
  });

  it('responds to GET /api/version with version 0.1.0', async () => {
    const res = await client.get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: '0.1.0' });
  });

  it('serves SPA HTML titled TableOS on / and /restaurants', async () => {
    for (const p of ['/', '/restaurants', '/tables']) {
      const res = await client.get(p);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.text).toMatch(/<title>\s*TableOS\s*<\/title>/);
    }
  });

  it('serves /favicon.ico without 404', async () => {
    const res = await client.get('/favicon.ico');
    expect(res.status).toBe(200);
  });

  it('returns 404 JSON for unknown /api/* routes', async () => {
    const res = await client.get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body?.error?.code).toBe('not_found');
    expect(String(res.body?.error?.message ?? '').length).toBeGreaterThan(0);
  });

  it('returns standard JSON error shape for AppError', async () => {
    const res = await client.get('/api/_test/error');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: {
        code: 'test_conflict',
        message: 'This is a test conflict.',
      },
    });
  });

  it('supports POST /api/test/clock in test mode', async () => {
    const setRes = await client.post('/api/test/clock', { now: '2027-02-01T00:00:00.000Z' });
    expect(setRes.status).toBe(200);
    expect(server.clock.businessDate()).toBe('2027-02-01');

    const resetRes = await client.post('/api/test/clock', { now: null });
    expect(resetRes.status).toBe(200);
  });
});
