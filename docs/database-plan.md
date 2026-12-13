# Database plan

Status: plan, 13 Dec 2026. Covers Part C (complete database management). Companion: `docs/onboarding-plan.md`.
Builds on what exists; nothing here replaces the v1 tenancy model.

## 1. What exists today (v1, on main)

| Piece | Where | Today |
|---|---|---|
| Cloud database | `tools/go-live/resources.ts` | Cloud SQL PostgreSQL 16, `db-g1-small`, 10 GB SSD with auto-increase, zonal (no HA), daily automated backup at 21:30 UTC (03:00 IST), 7 backups kept, no point-in-time recovery. |
| Roles | `003_data_model.sql`, `004_app_role_membership.sql` | Owner/migrating role (`tableos` in production) with an `owner_all` policy; app role `tableos_app` (NOSUPERUSER, NOBYPASSRLS). |
| Row-level security | `003_data_model.sql`, `src/db/tenant.ts` | Every table with `restaurant_id` has RLS enabled and forced, policy `tenant_isolation` on `app.restaurant_id`. `withTenant()` runs each request in a transaction with `SET LOCAL ROLE tableos_app` and `set_config(..., true)`. Auth tables, invites, setup tokens and the email outbox are not granted to the app role. Tested by `src/api/security.test.ts` from the catalog, not a fixed list. |
| Pools | `src/db/pg.ts` | Per Cloud Run instance: owner pool max 5, app pool max 10. Cloud Run max 4 instances. |
| Migrations | `src/db/migrate.ts`, `src/db/migrations/pg/001…009` | Files applied in name order, each in its own transaction, recorded in `schema_migrations`, guarded by advisory lock `4271001`. Hub has its own SQLite migrations (`migrations/sqlite/001…004`). Run by the `go-live update` job before deploy. |
| Hub | `src/hub/*`, `src/db/sync-tables.ts` | Outlet SQLite (WAL, full fsync), push/pull sync with `change_id` idempotency (`sync_receipts`), counters only move forward, 14 local backups, restore and replacement PC. |
| Audit | `audit_log` | Insert-only for the app role (UPDATE/DELETE revoked in 009); synced from hubs. |

## 2. Findings that the build must fix first

1. **Connections can exceed the instance limit.** Cloud SQL sets `max_connections` from memory; `db-g1-small` defaults to 50
   ([source](https://dev.to/gleb_otochkin/demystifying-max-connections-limit-in-cloud-sql-for-postgresql-55o6)). Our worst case
   is 4 instances × (5 + 10) = 60, plus the migrate job and Cloud SQL Studio. Fix in C1: app pool 6, owner pool 2 (= 32 at 4
   instances), `idleTimeoutMillis` 10 s, and a startup check that logs a warning when `instances × pools > max_connections − 10`.
2. **No point-in-time recovery and 7-day retention.** Fix in C2 (section 6).
3. **`go-live teardown` deletes the instance and with it the automated backups.** Fix in C2: teardown first takes an export to
   the off-site bucket and uses Cloud SQL's final-backup option (retained 1 to 365 days after deletion
   ([source](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/manage-backups-deleted-instance))); it refuses
   to run if the export fails.
4. **The control center uses the owner role, which bypasses tenant isolation through `owner_all`.** Acceptable for v1, but
   admin work grows in v2. Fix in C1: a separate `tableos_admin` role for the control center (no DDL, no access to secrets
   tables it does not need), keep the owner role for migrations only.
5. **Migration checksums are not stored,** so an edited old migration goes unnoticed. Fix in C1 (section 4).

## 3. Tenancy model

- **Shared database, shared schema, row-level security per restaurant.** One Cloud SQL instance, one database `app`.
  `restaurant_id` is the tenant key on every tenant row; `outlet_id` scopes within a restaurant (multi-outlet, phase 2 item 2,
  adds no new tenant key).
- Chosen over database-per-tenant because restaurants are small (≈ 50–200 MB a year each), migrations stay single-shot, and
  cross-restaurant admin views (control center, health) are plain queries. Revisit at ~2,000 active restaurants or 200 GB.
- Rules every new table follows (enforced by the existing catalog-driven security test):
  - has `restaurant_id uuid NOT NULL REFERENCES restaurants(id)` unless it is global (plans, templates, admin users, admin
    audit), and global tables are listed in one place (`GLOBAL_TABLES`) the test checks against;
  - RLS enabled and forced with `tenant_isolation`; grants to `tableos_app` only for tenant tables;
  - every query that lists rows (not one by id or by parent id) has an index that leads with `restaurant_id` or
    `outlet_id`, so RLS-filtered scans stay cheap.
- Roles after C1: `tableos` (owner, migrations only), `tableos_admin` (control center, RLS policy `admin_all`, audited by the
  app), `tableos_app` (POS, RLS), `tableos_readonly` (support queries, RLS-bypass off, read on an allow-list of views),
  `tableos_backup_verify` (scratch databases only).

## 4. Provisioning and migrations (C1)

### Provisioning
- One SQL function `provision_restaurant(p_request_id uuid, p_payload jsonb) RETURNS uuid`, called by the one-click create
  (onboarding-plan.md 7.1). It is **idempotent on `p_request_id`**: a retried request returns the same restaurant id and
  creates nothing new (stored in a `provisioning_requests` table).
- It creates, in one transaction: restaurant (status `draft` or `active`), outlet with `pin_key`, default tax settings, the
  onboarding row, the template's categories/items/variants/add-ons, tables, stations and printer profile, the plan
  assignment, and the invite (token hash only). The token is generated in the app and passed as a hash.
- Outlet codes are globally unique today (they start table codes and invoice numbers), so the function takes an advisory
  lock on the code and returns a clear conflict.
- Tests: calling it twice with the same request id gives one restaurant; with two different ids and the same code, one
  conflict; the new tenant's rows are invisible to another tenant under `tableos_app`.

### Migrations
- Keep `migrate.ts` and add, without changing how existing files run:
  - `schema_migrations.checksum` (SHA-256 of the file). On start the runner compares checksums of applied files and stops
    with the file name if one changed. Existing rows are back-filled from the current files by migration 010.
  - `--dry-run`: prints pending files and their rollback notes, applies them inside a transaction that is rolled back, and
    reports duration.
  - `lock_timeout = 5s` and `statement_timeout = 5min` per migration, so a migration never queues behind a long POS
    transaction and blocks tills.
  - A first-line marker `-- tableos:no-transaction` for statements that cannot run in a transaction
    (`CREATE INDEX CONCURRENTLY`). Such files must hold one statement and be idempotent (`IF NOT EXISTS`).
  - A header block in every new file: `-- rollback: …` (how to undo, or "forward fix only") and `-- safe-with-previous-app: yes`.
- **Zero downtime = expand, migrate, contract.** The previous app version keeps running during a deploy, so a migration may
  only add (tables, nullable columns, columns with defaults, indexes concurrently, new policies). Renames and drops happen in
  a later release, after no running code uses the old shape. A review checklist in `docs/runbook-migrations.md` (C1).
- **Migrate on a copy first** (new CI job `migrate-copy`): restore the previous release's schema plus `db:seed` and `db:demo`
  data into Postgres, run the new migrations, run the RLS test and the acceptance suite. Before production, `go-live update`
  runs the same migrations on a Cloud SQL clone (section 7) when `--verify-on-clone` is given; recommended for any migration
  that rewrites a table.
- **Hub (SQLite) migrations** stay in step: every Postgres migration that touches a synced table has a SQLite twin, and the
  sync protocol carries `schemaVersion`. The cloud accepts hubs one version behind; older hubs get a 426 with "Update the
  TableOS app on this PC" and keep billing offline.

## 5. Indexes and performance

- Hot paths and the index each needs (verify with `EXPLAIN` under `tableos_app` in a test):
  - live orders by table: existing `orders_live_by_table` (partial, open and billed) is right; add
    `orders(outlet_id, business_date)` for KOT numbering and reports;
  - bills by outlet and business date: existing `bills_business_date_idx` is right;
  - audit log: existing `audit_log(restaurant_id, created_at DESC)` and `(outlet_id, created_at DESC)`;
  - menu by restaurant: add `menu_items(restaurant_id) WHERE deleted_at IS NULL` (today only `category_id` is indexed);
  - tables by outlet: add `tables(outlet_id) WHERE deleted_at IS NULL`;
  - staff by outlet: add `staff(outlet_id) WHERE deleted_at IS NULL`;
  - sync: add `sync_receipts(terminal_id, applied_at)` (needed for retention and health);
  - multi-outlet reports (phase 2 item 2): `bills(restaurant_id, business_date)`;
  - control-center health (orders today, sales today per restaurant): a small `daily_outlet_stats` table updated when a bill
    is paid, instead of scanning bills for every restaurant on each dashboard load.
- `pg_stat_statements` on; slow-query log at 500 ms (`log_min_duration_statement`); top 10 slow queries on the DB health page.
- Partitioning: not now. `audit_log` and `bill_lines` are the first candidates (monthly range partitions) when either passes
  ~20 M rows.
- Autovacuum defaults are fine at our size; watch dead-tuple ratio on `orders` and `terminals` (heartbeat updates every 30 s).
  Heartbeats move to a narrow `terminal_heartbeats` table if `terminals` bloat shows up.

## 6. Backups (C2)

| Layer | What | Schedule | Retention | Where |
|---|---|---|---|---|
| Cloud SQL automated backups | Whole instance | Daily 21:30 UTC (03:00 IST, after closing) | 30 (up from 7) | Google-managed, multi-region by default |
| Point-in-time recovery | Write-ahead log | Continuous | 7 days | Google-managed |
| Off-site logical export | `gcloud sql export sql` of database `app` | Daily 22:30 UTC | Daily 35 days, first-of-month 13 months | Cloud Storage bucket in a second region, versioning and a retention lock, object lifecycle rules |
| Final backup on teardown | Whole instance | When `go-live teardown` runs | 365 days | Google-managed |
| Hub local backups | Outlet SQLite | As today (on demand and scheduled) | 14 | Billing PC; unchanged |

- All set by `go-live` (idempotent: `apply` updates an existing instance's backup settings), so a new environment is right
  from day one. The cost estimate in `tools/go-live/costs.ts` includes the bucket and PITR log storage.
- **Verification job** (Cloud Run job, nightly after the export): import the newest export into a scratch database
  `verify_YYYYMMDD` on the same instance, then check: `schema_migrations` matches the app, every tenant table still has RLS
  forced, row counts per table within 1 % of counts recorded at export time, every restaurant's invoice counter ≥ its highest
  invoice sequence, the seed admin is absent in production. Drop the scratch database. Write the result to `backup_runs`.
- `backup_runs` (global table): kind, started, finished, size, verified, checks failed, location. The admin **Backups** screen
  shows the last automated backup, last export with size, last verify result, and last restore drill, in green/amber/red.
- **Alerts:** no successful export in 26 hours, verify failed, export size down more than 20 % from the 7-day average, PITR
  disabled. Sent by Cloud Monitoring to the admin email list, and shown on the control center.

## 7. Restore tools (C3) and `docs/runbook-restore.md`

All restores go to a **new** instance or database first and are switched over only after checks, never in place.

| Restore | How | Expected time |
|---|---|---|
| Whole database, latest backup | `npm run db:restore -- --from backup --backup-id <id> --to-instance tableos-db-restore` (wraps `gcloud sql backups restore` onto a fresh instance), run checks, then switch the `tableos-database-url` secret and redeploy | 30–60 min |
| Point in time | `npm run db:restore -- --pitr "2026-12-20T14:05:00+05:30"` (wraps `gcloud sql instances clone --point-in-time`), checks, switch | 30–60 min |
| One restaurant only | Clone to the chosen time, export that restaurant with the tenant export tool (section 8) from the clone, then import into production in one transaction that replaces only that restaurant's rows; hubs of that restaurant are told to resync | 15–30 min |
| From off-site export | Create instance in the second region, `gcloud sql import sql`, checks, switch | 1–3 h |

- **Hubs after a cloud restore.** A restore to an earlier time can lose rows that hubs already pushed. Each restore bumps a
  `sync_epoch` on every affected outlet. A hub that sees a new epoch re-sends all operational rows since its last backup older
  than the restore point (change ids make this safe: rows already present are ignored, counters keep the larger value).
- Restore drill script `npm run db:restore-drill`: clones production to a point one hour ago, runs the verification checks and
  a read-only smoke (sign-in, reports for two restaurants), records RTO in `backup_runs`, deletes the clone. Monthly, and
  before any risky migration. The admin Backups screen shows the last drill.

## 8. Tenant data tools (C4)

- **Export** (owner or super admin): a zip with one CSV and one JSON file per table, `manifest.json` (restaurant, outlets,
  tables, row counts, schema version, SHA-256 per file) and a README explaining the columns. Generated by a background job,
  downloadable for 7 days, link audited. Bills and payments also exported as the GST summary the owner's accountant needs.
- **Import into a new restaurant** from an export:
  - *move*: keeps ids, for moving between our own environments;
  - *clone*: new ids for every row, new outlet code (table codes and invoice series follow the new code), staff without PINs,
    no bills or orders (catalog, tables, stations, settings only).
  Both run in one transaction and are refused if the manifest checksums do not match.
- **Archive**: status `archived`; no sign-in, no tills, no QR; data kept; export still available to super admins.
- **Soft delete**: status `deleted`, `delete_after = now() + 30 days`; behaves like archived; can be restored within the
  window by a super admin.
- **Permanent delete**: super admin only, after the window, typing the restaurant name to confirm, with a fresh export made
  in the last 7 days. Deletes every tenant row in dependency order in one transaction. The admin audit keeps one row
  (restaurant id, name, who, when, export checksum), no other personal data.
- **Legal retention:** GST law requires accounts and invoices to be kept for 72 months from the annual return due date.
  The owner is responsible for that; before permanent delete the screen says so and the export is the owner's copy. Owner
  requests under India's DPDP Act are handled with the same export and delete tools.

## 9. Hub to cloud sync health

- Already recorded: `terminals.last_seen_at`, `outlets.last_seen_at`, `sync_receipts`.
- Add: hub reports its pending push queue length, oldest unsynced change time, SQLite size, last local backup time and app
  version on each sync; stored in `hub_status` (one row per hub terminal).
- Health per outlet: green (synced in the last 5 minutes, queue < 100), amber (no sync 15 minutes during business hours, or
  queue ≥ 100), red (no sync 2 hours, or oldest unsynced change > 1 hour, or last local backup > 24 hours).
- Shown on the control center dashboard (phase 2 item 1) and the DB health page; red raises an alert to support.

## 10. Connection pooling

- In-app pools stay (section 2, finding 1, for the sizes). `withTenant()` uses only transaction-scoped settings
  (`SET LOCAL ROLE`, `set_config(…, true)`), so a transaction-mode pooler is safe; a test asserts that no code uses session
  `SET` or session advisory locks outside the migrator.
- When Cloud Run needs more than 4 instances, add a pooler (PgBouncer in transaction mode on a small VM, or Cloud SQL managed
  connection pooling if the instance moves to Enterprise Plus) and lower per-instance pools. The migrator always connects
  directly (it needs session advisory locks).

## 11. Monitoring and alerts

| Signal | Threshold | Action |
|---|---|---|
| CPU | > 80 % for 15 min | Check slow queries; size up the tier |
| Connections | > 80 % of `max_connections` | Check pools and instance count |
| Storage | > 80 % | Auto-increase is on; check archive job |
| Replication / PITR log | disabled | Page super admin |
| Backup, export, verify | see section 6 | Page super admin |
| Slow queries | p95 > 300 ms on POS routes | Index review |
| Hub sync | red outlets (section 9) | Support contacts the restaurant |
| Error rate | 5xx > 1 % for 5 min | Roll back revision |

Delivered by Cloud Monitoring alert policies created by `go-live` (email channel only, no keys), plus the in-app
**DB health** page for admins: connections in use, longest running query, top slow queries, table sizes, dead tuples, last
vacuum, last backup, migration version, hub health counts.

## 12. Data retention and archival

| Data | Keep in the live database | Then |
|---|---|---|
| Bills, bill lines, payments, refunds, shifts, invoice counters | 8 years (covers 72 months plus margin) | Rows older than 2 years move to `archive` schema tables (same RLS); purged after 8 years |
| Orders, KOTs, order items, QR orders | 2 years | Purged (bills keep the billed lines) |
| Audit log | 8 years | Archive schema after 2 years |
| Print jobs | 90 days | Purged |
| Sessions, staff sessions | 30 days after expiry | Purged |
| Idempotency keys | 24 hours | Purged |
| Email outbox (sent) | 90 days | Purged |
| Sync receipts | 90 days | Purged (hubs never resend rows older than their last acked change) |
| Backup runs, admin audit | 8 years | — |

A nightly `retention` job does this in batches of 5,000 rows with `lock_timeout`, logs counts to `backup_runs`, and is a no-op
in dry-run mode. The hub keeps 90 days of operational rows locally after they are acknowledged by the cloud.

## 13. Audit and access policy

- Who can touch production data directly: super admins only, through Cloud SQL Studio or `gcloud sql connect` with their own
  Google account (IAM database authentication), never the app's password. Each session needs a reason written in the admin
  audit (a "break-glass" entry made from the control center before connecting).
- Support uses the app (view as owner, read-only, audited), not SQL.
- Developers use seed and demo data only; production data is never copied to laptops. The restore drill runs in the cloud and
  deletes its clone.
- Secrets live in Secret Manager; database passwords rotate every 90 days by `go-live rotate-db-password` (new, C5).
- Every admin action that changes tenant data writes the admin audit; tenant changes made by owners and staff keep writing
  `audit_log` as today.
- Quarterly access review: list Cloud SQL IAM users and admin accounts on the control center; remove anyone who left.

## 14. Disaster recovery

| Scenario | RPO (data we can lose) | RTO (time to serve again) | How |
|---|---|---|---|
| Bad deploy or bad migration | 0 | 15 min | Roll back the Cloud Run revision; migrations are expand-only so the old app works |
| Accidental delete of one restaurant's data | ≤ 5 min | 30 min | Single-restaurant restore from a PITR clone (section 7) |
| Instance or zone failure | ≤ 5 min | ≤ 1 h | PITR clone in another zone, switch secret. Move to a regional (HA) instance when we pass 50 paying restaurants (failover in about a minute) |
| Region loss | ≤ 24 h | ≤ 4 h | Off-site export in the second region; hubs resend their rows on the new epoch, so outlets with the Windows app lose nothing they billed |
| Billing PC lost | Since last sync (usually seconds) | 15 min | Existing "Restore this outlet" on a new PC |

- During any cloud outage outlets with the Windows app keep billing offline; browser-only outlets cannot. The onboarding plan
  recommends the Windows app for every outlet that bills more than ~50 times a day.
- A DR test (region-loss path, from the off-site export) runs twice a year and is recorded in `backup_runs`.

## 15. Build order this plan implies (Part C)

1. C1 Provisioning and migrations: pool sizes, `tableos_admin` role, checksums, dry run, timeouts, no-transaction marker,
   rollback headers, `provision_restaurant()`, `migrate-copy` CI job, `docs/runbook-migrations.md`.
2. C2 Backups: go-live sets 30 backups, PITR, export bucket and schedule, teardown export and final backup, verify job,
   `backup_runs`, admin Backups screen, alerts.
3. C3 Restore tools and `docs/runbook-restore.md`, sync epoch for hubs, restore drill.
4. C4 Tenant data tools: export, import (move and clone), archive, soft delete, permanent delete.
5. C5 Health and performance: indexes above, `daily_outlet_stats`, `hub_status`, DB health page, retention job, alert
   policies, password rotation.

Each ships with unit and API tests (RLS checked under `tableos_app` for every new table), browser tests for new admin
screens at desktop and 360 px, hub offline tests where sync changes, and keeps every v1 acceptance test unchanged. Cloud-only
steps (Cloud SQL settings, buckets, alerts) are written into `go-live` and covered by its dry-run tests; nothing is deployed
from this track.

## 16. Decisions made in this plan

- Keep shared database with RLS; revisit at ~2,000 restaurants or 200 GB.
- Fix connection pool sizes before anything else (50-connection limit on `db-g1-small`).
- 30 daily backups, 7 days of PITR, daily off-site export to a second region, final backup on teardown.
- Restores always go to a new instance or database first.
- Expand/contract migrations only; checksums and dry run added to the existing runner.
- RPO ≤ 5 min and RTO ≤ 1 h for instance loss; HA instance from 50 paying restaurants.
- Bills and audit kept 8 years; operational detail 2 years.
