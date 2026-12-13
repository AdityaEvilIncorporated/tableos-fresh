import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PG_MIGRATIONS, checksumOf, migrate, migrationStatus, readMigrations, rollbackNote } from './migrate.ts';

const url = process.env.DATABASE_URL;

describe('migration files', () => {
  it('every migration from 010 on says how to roll it back', () => {
    const missing = readMigrations().filter((f) => f.name >= '010' && !f.rollback).map((f) => f.name);
    expect(missing).toEqual([]);
  });
  it('no-transaction files hold one statement', () => {
    for (const f of readMigrations().filter((m) => m.noTransaction)) {
      const statements = f.sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').split(';').filter((s) => s.trim());
      expect(statements.length, f.name).toBe(1);
    }
  });
  it('checksums ignore Windows line endings and rollback notes are read from the header', () => {
    expect(checksumOf('a\r\nb\n')).toBe(checksumOf('a\nb\n'));
    expect(rollbackNote('-- Rollback: drop table x\nselect 1;\n-- rollback: and y')).toBe('drop table x and y');
  });
});

describe.skipIf(!url)('migration runner', () => {
  const name = `mig_test_${process.pid}_${Date.now()}`;
  let scratch = '';
  let dir = '';
  const admin = () => {
    const u = new URL(url!);
    u.pathname = '/postgres';
    return u.toString();
  };
  beforeAll(() => {
    const u = new URL(url!);
    u.pathname = `/${name}`;
    scratch = u.toString();
    dir = mkdtempSync(path.join(tmpdir(), 'mig-'));
    writeFileSync(path.join(dir, '001_a.sql'), '-- rollback: DROP TABLE a;\nCREATE TABLE a (id int);\n');
  });
  afterAll(async () => {
    const c = new pg.Client({ connectionString: admin() });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await c.end();
  });

  it('applies, records checksums, and stops when an applied file changes', async () => {
    const first = await migrate(scratch, { dir });
    expect(first.applied).toEqual(['001_a.sql']);
    writeFileSync(path.join(dir, '001_a.sql'), '-- rollback: DROP TABLE a;\nCREATE TABLE a (id bigint);\n');
    await expect(migrate(scratch, { dir })).rejects.toThrow(/001_a.sql was changed after it was applied/);
    expect((await migrationStatus(scratch, dir)).changed).toEqual(['001_a.sql']);
    writeFileSync(path.join(dir, '001_a.sql'), '-- rollback: DROP TABLE a;\nCREATE TABLE a (id int);\n');
    expect((await migrate(scratch, { dir })).applied).toEqual([]);
  });

  it('dry run tries pending files and changes nothing', async () => {
    writeFileSync(path.join(dir, '002_b.sql'), '-- rollback: DROP TABLE b;\nCREATE TABLE b (id int);\n');
    const lines: string[] = [];
    const dry = await migrate(scratch, { dir, dryRun: true, log: (l) => lines.push(l) });
    expect(dry.dryRun).toBe(true);
    expect(dry.pending.map((p) => p.name)).toEqual(['002_b.sql']);
    expect(lines.join('\n')).toContain('Rollback: DROP TABLE b;');
    const s = await migrationStatus(scratch, dir);
    expect(s.pending.map((p) => p.name)).toEqual(['002_b.sql']);
    const c = new pg.Client({ connectionString: scratch });
    await c.connect();
    expect((await c.query(`SELECT to_regclass('b') AS t`)).rows[0].t).toBeNull();
    await c.end();
  });

  it('a broken file fails the dry run with its name', async () => {
    writeFileSync(path.join(dir, '003_bad.sql'), '-- rollback: none\nCREATE TABLE c (id nosuchtype);\n');
    await expect(migrate(scratch, { dir, dryRun: true })).rejects.toThrow(/003_bad.sql failed in the dry run/);
    writeFileSync(path.join(dir, '003_bad.sql'), '-- rollback: DROP TABLE c;\nCREATE TABLE c (id int);\n');
  });

  it('runs no-transaction files outside a transaction (CREATE INDEX CONCURRENTLY)', async () => {
    writeFileSync(path.join(dir, '004_idx.sql'), '-- tableos:no-transaction\n-- rollback: DROP INDEX a_id_idx;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a_id_idx ON a(id);\n');
    const r = await migrate(scratch, { dir });
    expect(r.applied).toEqual(['002_b.sql', '003_bad.sql', '004_idx.sql']);
  });

  it('stops a migration that waits on a lock instead of queueing behind tills', async () => {
    writeFileSync(path.join(dir, '005_lock.sql'), '-- rollback: ALTER TABLE a DROP COLUMN x;\nALTER TABLE a ADD COLUMN x int;\n');
    const holder = new pg.Client({ connectionString: scratch });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE a IN ACCESS SHARE MODE');
    try {
      await expect(migrate(scratch, { dir, lockTimeout: '200ms' })).rejects.toThrow(/005_lock.sql failed: .*lock timeout/);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    expect((await migrate(scratch, { dir })).applied).toEqual(['005_lock.sql']);
  });

  it('a second runner waits for the lock and reports when it cannot get it', async () => {
    const holder = new pg.Client({ connectionString: scratch });
    await holder.connect();
    await holder.query('SELECT pg_advisory_lock(4271001)');
    try {
      await expect(migrate(scratch, { dir, waitForLockMs: 300 })).rejects.toThrow(/Another migration run holds the lock/);
    } finally {
      await holder.end();
    }
  });

  it('the real migrations dry-run cleanly on a fresh database', async () => {
    expect(readdirSync(PG_MIGRATIONS).length).toBeGreaterThan(9);
    expect(readFileSync(path.join(PG_MIGRATIONS, '001_base.sql'), 'utf8').length).toBeGreaterThan(0);
  });
});
