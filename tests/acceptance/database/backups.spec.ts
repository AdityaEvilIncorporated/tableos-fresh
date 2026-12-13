import { test, expect } from '@playwright/test';
import { adminApi, newApi, owner } from '../fixtures/api.ts';
import { supportApi, withDb } from './support.ts';

test('backups status: last automated backup, export, check and drill with green/amber/red and alerts', async () => {
  await withDb((c) =>
    c.query(`INSERT INTO backup_runs(kind, status, finished_at, size_bytes, location, checks)
             VALUES ('export', 'ok', now(), 4096, '/tmp/acceptance.dump', '[]'),
                    ('verify', 'ok', now(), NULL, '/tmp/acceptance.dump', '[{"name":"Row-level security","ok":true,"detail":"Forced on every restaurant table."}]')`),
  );
  const admin = await adminApi();
  try {
    const r = await admin.get('/api/admin/backups');
    expect(r.status, r.text).toBe(200);
    expect(['green', 'amber', 'red']).toContain(r.body.level);
    expect(r.body.lastGoodExport).toEqual(expect.objectContaining({ kind: 'export', status: 'ok', sizeBytes: expect.any(Number) }));
    expect(r.body.lastVerify.checks[0]).toEqual(expect.objectContaining({ name: 'Row-level security', ok: true }));
    expect(Array.isArray(r.body.alerts)).toBe(true);
    expect(r.body.runs.length).toBeGreaterThan(0);
  } finally {
    await admin.dispose();
  }
});

test('support admins can read backups; owners and signed-out callers cannot', async () => {
  const support = await supportApi();
  const own = await owner();
  const anon = await newApi();
  try {
    expect((await support.get('/api/admin/backups')).status).toBe(200);
    expect((await own.get('/api/admin/backups')).status).toBe(403);
    expect((await anon.get('/api/admin/backups')).status).toBe(401);
  } finally {
    await Promise.all([support.dispose(), own.dispose(), anon.dispose()]);
  }
});
