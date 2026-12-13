# Runbook: database migrations

Files: `src/db/migrations/pg/NNN_name.sql`, applied in name order by `npm run db:migrate` (and by the go-live
migration job before each deploy). Hub (SQLite) twins live in `src/db/migrations/sqlite/`.

## Commands

| Command | What it does |
|---|---|
| `npm run db:migrate` | Applies pending files, each in its own transaction, under advisory lock 4271001. |
| `npm run db:migrate -- --dry-run` | Runs pending files inside one transaction and rolls it back. Prints each file's time and rollback note. Nothing changes. |
| `npm run db:migrate -- --status` | Lists applied, pending and changed files. Exits 1 if an applied file was edited. |

## What the runner enforces

- **Checksums.** `schema_migrations.checksum` holds the SHA-256 of each applied file (line endings normalised). If an
  applied file is edited, the runner stops before applying anything and names the file. Fix: restore the file and put the
  change in a new migration. Rows from before checksums existed are filled from the current file on the first run.
- **Timeouts.** Each migration runs with `lock_timeout = 5s` and `statement_timeout = 5min` (override with
  `MIGRATION_LOCK_TIMEOUT`, `MIGRATION_STATEMENT_TIMEOUT`), so it never queues behind a long POS transaction and freezes tills.
  A lock timeout fails the deploy cleanly; run it again in a quiet hour.
- **One runner at a time.** A second run waits up to 60 s for the lock, then stops with "Another migration run holds the lock".
- **No-transaction files.** First line `-- tableos:no-transaction` for `CREATE INDEX CONCURRENTLY`. One statement per file,
  always `IF NOT EXISTS`. The dry run skips them and says so.
- **Role access.** After each run the runner calls `tableos_ensure_role_access()`, which gives the control center role
  (`tableos_admin`) access to every table, through an `admin_all` policy where row-level security is on, and the support
  read role (`tableos_readonly`) read access limited to one restaurant. New tables need nothing extra for these two roles;
  they still need their own `tenant_isolation` policy and grants for `tableos_app`.

## Header every new file carries

```sql
-- What this migration does, in one line.
-- rollback: how to undo it (exact SQL), or "forward fix only" and why.
-- safe-with-previous-app: yes (or no, with the reason and the release plan)
```

A unit test (`src/db/migrate-runner.test.ts`) fails if a file from 010 on has no rollback note.

## Zero downtime: expand, migrate, contract

The previous app revision keeps serving while the new one starts, so a migration may only:

- add tables, nullable columns, columns with a default, indexes (`CONCURRENTLY` on big tables), policies, functions;
- widen a CHECK constraint (drop and re-add with more values in the same transaction).

Renames, drops, NOT NULL on existing columns and narrowing constraints wait for a later release, after no running code uses
the old shape. Data back-fills over 10,000 rows run in batches from a script, not in the migration.

## Review checklist (before merging a migration)

1. Header present; rollback SQL actually works (try it on a scratch database).
2. Every new table with `restaurant_id`: RLS enabled and forced, `tenant_isolation` and `owner_all` policies, grants to
   `tableos_app` only for what the POS needs. The catalog-driven test in `src/api/security.test.ts` checks this.
3. Every list query has an index leading with `restaurant_id` or `outlet_id`.
4. Synced tables: SQLite twin added and `src/db/sync-tables.ts` updated.
5. `npm run db:migrate -- --dry-run` against a copy with demo data passes. CI's `migrate-copy` job does this from the last
   release (`v*` tag) with seed and demo data, then runs the security, database and acceptance tests.
6. For migrations that rewrite a large table: run `go-live update --verify-on-clone` (see docs/runbook-restore.md for clones).

## Numbering

Parallel branches pick from separate ranges to avoid clashes: control center v2 010–019, multi-outlet and onboarding
020–029, database management 030–049. The runner applies whatever is pending in name order, so a lower number merged
later still runs.
