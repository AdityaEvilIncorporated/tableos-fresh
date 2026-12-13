import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../db/seed.ts';
import { backupStatus, countsClose, verifyRestored } from './backups.ts';
import { cloudSql } from './cloudsql.ts';
import { cloudBackend, localBackend, nightly, runExport, withDatabase } from './db-jobs.ts';

const url = process.env.DATABASE_URL;

describe('backup checks', () => {
  it('row counts may drift by 1 % or 10 rows during an export', () => {
    expect(countsClose(100, 110)).toBe(true);
    expect(countsClose(100, 111)).toBe(false);
    expect(countsClose(10_000, 10_090)).toBe(true);
    expect(countsClose(10_000, 10_200)).toBe(false);
  });
});

describe('Cloud SQL backend', () => {
  function fake() {
    const calls: { method: string; url: string; body?: any }[] = [];
    const f = (async (u: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url: u, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (u.includes('metadata.google.internal')) return json({ access_token: 't', expires_in: 3600 });
      if (u.includes('/operations/')) return json({ status: 'DONE' });
      if (u.endsWith('/backupRuns?maxResults=5')) return json({ items: [{ id: '9', status: 'SUCCESSFUL', endTime: '2026-12-12T21:40:00Z' }] });
      if (u.includes('storage.googleapis.com')) return json({ size: '12345' });
      if (method === 'GET') return json({ state: 'RUNNABLE', settings: { backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: true, transactionLogRetentionDays: 7, backupRetentionSettings: { retainedBackups: 30 } } } });
      return json({ name: 'op-1' });
    }) as typeof fetch;
    return { calls, f };
  }

  it('exports to the off-site bucket (monthly prefix on the 1st) and reads the size', async () => {
    const { calls, f } = fake();
    const b = cloudBackend({ BACKUP_BUCKET: 'p-tableos-backups', DATABASE_URL: 'postgres://u:p@localhost/app' }, cloudSql({ project: 'p', instance: 'tableos-db', fetch: f, pollMs: 1 }));
    const out = await b.export('20261201T2230', true);
    expect(out).toEqual({ location: 'gs://p-tableos-backups/monthly/app-20261201T2230.sql.gz', sizeBytes: 12345 });
    const exp = calls.find((c) => c.url.endsWith('/instances/tableos-db/export'))!;
    expect(exp.body).toEqual({ exportContext: { fileType: 'SQL', uri: out.location, databases: ['app'] } });
    expect(calls.every((c) => !c.url.includes('metadata') || c.method === 'GET')).toBe(true);
  });

  it('reports the newest automated backup and point-in-time recovery', async () => {
    const { f } = fake();
    const b = cloudBackend({ BACKUP_BUCKET: 'x' }, cloudSql({ project: 'p', instance: 'tableos-db', fetch: f, pollMs: 1 }));
    expect(await b.automated()).toMatchObject({ ok: true, at: '2026-12-12T21:40:00Z', details: { pitrEnabled: true, logDays: 7, retainedBackups: 30 } });
  });

  it('never deletes the production instance', async () => {
    const { f } = fake();
    await expect(cloudSql({ project: 'p', instance: 'tableos-db', fetch: f }).deleteInstance('tableos-db')).rejects.toThrow(/Refusing/);
  });

  it('restores a check copy into a scratch database on the same instance', async () => {
    const { calls, f } = fake();
    const b = cloudBackend({ BACKUP_BUCKET: 'x', DATABASE_URL: 'postgres://u:p@localhost/app?host=/cloudsql/p:r:tableos-db' }, cloudSql({ project: 'p', instance: 'tableos-db', fetch: f, pollMs: 1 }));
    const target = await b.restoreToScratch('gs://x/daily/app-1.sql.gz', 'verify_20261213_abcd');
    expect(target).toBe('postgres://u:p@localhost/verify_20261213_abcd?host=/cloudsql/p:r:tableos-db');
    expect(calls.find((c) => c.url.endsWith('/import'))!.body).toEqual({ importContext: { fileType: 'SQL', uri: 'gs://x/daily/app-1.sql.gz', database: 'verify_20261213_abcd' } });
  });
});

describe.skipIf(!url)('backups against PostgreSQL', () => {
  // The demo admin must exist for the production check below, whatever ran before this file.
  beforeAll(async () => {
    await seed();
  }, 30_000);
  const owner = new pg.Pool({ connectionString: url, max: 2 });
  afterAll(() => owner.end());
  const env = () => ({ ...process.env, BACKUP_BACKEND: 'local', BACKUP_DIR: mkdtempSync(path.join(tmpdir(), 'bk-')), SMTP_URL: '' });

  it('nightly: exports, restores into a scratch database, checks it and records every step', async () => {
    const e = env();
    const lines: string[] = [];
    const code = await nightly(e, localBackend(e), (l) => lines.push(l));
    expect(lines.join('\n')).toContain('PASS Row-level security');
    expect(lines.join('\n')).toContain('PASS Invoice counters');
    expect(code, lines.join('\n')).toBe(0);
    const runs = await owner.query(`SELECT kind, status, size_bytes::int AS size_bytes, checks FROM backup_runs WHERE started_at > now() - interval '5 minutes' ORDER BY started_at DESC`);
    const verify = runs.rows.find((r) => r.kind === 'verify');
    expect(verify.status).toBe('ok');
    expect(verify.checks.map((c: { name: string }) => c.name)).toEqual(['Migrations', 'Row-level security', 'Row counts', 'Invoice counters']);
    expect(runs.rows.find((r) => r.kind === 'export').size_bytes).toBeGreaterThan(1000);
    const left = await owner.query(`SELECT datname FROM pg_database WHERE datname LIKE 'verify_%'`);
    expect(left.rows).toEqual([]);
  }, 120_000);

  it('a copy with tenant isolation switched off or a counter behind its invoices fails the check', async () => {
    const e = env();
    const b = localBackend(e);
    const x = await runExport(e, b);
    const scratch = `verify_tamper_${process.pid}`;
    const target = await b.restoreToScratch(x.location, scratch);
    const c = new pg.Client({ connectionString: target });
    await c.connect();
    try {
      await c.query('ALTER TABLE bills NO FORCE ROW LEVEL SECURITY');
      await c.query(`UPDATE invoice_counters SET last_seq = 0`);
      const checks = await verifyRestored(c, { production: true });
      const failed = checks.filter((k) => !k.ok).map((k) => k.name);
      expect(failed).toContain('Row-level security');
      expect(checks.find((k) => k.name === 'Row-level security')!.detail).toContain('bills');
      if ((await c.query('SELECT 1 FROM bills LIMIT 1')).rowCount) expect(failed).toContain('Invoice counters');
      expect(failed).toContain('No demo admin');
    } finally {
      await c.end();
      await b.dropScratch(scratch);
    }
    expect(withDatabase('postgres://a:b@h:5432/app?x=1', 'v')).toBe('postgres://a:b@h:5432/v?x=1');
  }, 120_000);

  it('status: green when everything is recent, red when the export is missing or a check failed', async () => {
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM backup_runs');
      const now = new Date('2026-12-13T05:00:00Z');
      const add = (kind: string, status: string, hoursAgo: number, size: number | null = null, details = {}) =>
        c.query(`INSERT INTO backup_runs(kind, status, started_at, finished_at, size_bytes, details) VALUES ($1, $2, $3, $3, $4, $5)`, [
          kind, status, new Date(now.getTime() - hoursAgo * 3600_000), size, JSON.stringify(details),
        ]);
      expect((await backupStatus(c, now)).alerts.map((a) => a.key)).toContain('export_missing');
      for (let d = 1; d <= 6; d++) await add('export', 'ok', 24 * d + 6, 1_000_000);
      await add('export', 'ok', 6, 990_000);
      await add('verify', 'ok', 5);
      await add('automated', 'ok', 7, null, { pitrEnabled: true });
      await add('drill', 'ok', 24 * 10);
      let s = await backupStatus(c, now);
      expect(s.alerts).toEqual([]);
      expect(s.level).toBe('green');
      expect(s.lastGoodExport!.sizeBytes).toBe(990_000);

      await add('export', 'ok', 2, 500_000);
      await add('verify', 'failed', 1);
      await add('automated', 'ok', 1, null, { pitrEnabled: false });
      s = await backupStatus(c, now);
      expect(s.level).toBe('red');
      expect(s.alerts.map((a) => a.key).sort()).toEqual(['export_shrank', 'pitr_off', 'verify_failed']);

      s = await backupStatus(c, new Date(now.getTime() + 30 * 3600_000));
      expect(s.alerts.map((a) => a.key)).toContain('export_missing');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
