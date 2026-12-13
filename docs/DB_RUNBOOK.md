# Database runbook

Day-to-day care of the TableOS database: what runs by itself, what to look at, and what to do when something is red.
Design and reasons: `docs/database-plan.md`. Detailed procedures: `docs/runbook-migrations.md` and
`docs/runbook-restore.md`. Load figures: `docs/load-test.md`. What we tell restaurants: `docs/data-protection.md`.

## 1. What runs by itself

| When | What | Where to see it |
|---|---|---|
| Daily (Cloud SQL) | Automated instance backup, 30 kept; point-in-time recovery with 7 days of logs | Cloud SQL → Backups; control center → Backups |
| 04:00 IST nightly | `tableos-backup` job: records the automated backup, exports the database to `gs://<project>-tableos-backups/daily/` (35 days; the 1st of each month also to `monthly/`, 400 days), restores the export into a scratch database and checks it, runs the data checks for every restaurant, applies retention, emails alerts | Control center → Backups and DB health; Cloud Run → Jobs → `tableos-backup` → Logs |
| Every sync (about every 30 s) | Each Windows app reports its version, changes waiting, oldest unsent change, database size and last local backup | Control center → DB health → Windows apps |
| Continuously | Cloud Monitoring alert policies (CPU, connections, storage, 5xx errors, failed backup job) email the alert address | Cloud console → Monitoring → Alerting |

The same jobs run by hand: `npm run db:backup -- <nightly|export|verify|integrity|retention [--dry-run]|hubs|status|drill>`.
Without `BACKUP_BACKEND=cloudsql` they use `pg_dump` into `BACKUP_DIR` (development, CI, staging without Cloud SQL).

## 2. Daily look (2 minutes)

1. Control center → **DB health**. Green means nothing to do. Otherwise read the alerts at the top.
2. Control center → **Backups**: last export today, last check passed.
3. Red Windows apps: call the restaurant (section 5).

## 3. Alerts and what to do

| Alert | Do this |
|---|---|
| No successful off-site export in 26 hours / export failed | Open the `tableos-backup` job logs. Usual causes: bucket permission removed, instance stopped. Fix, then run the job again: Cloud Run → Jobs → `tableos-backup` → Execute. |
| Backup check failed | Open the failed check on Backups. "Row counts" with a small difference after a busy night is safe to re-run; "Row-level security" or "Invoice counters" failing is serious: stop releases and investigate before the next deploy. |
| Export much smaller than usual | Compare table counts in the run details with the day before. A deleted restaurant explains it; otherwise treat as data loss and see `docs/runbook-restore.md`. |
| Point-in-time recovery is off | `npx go-live update --project <id> --apply` puts it back (step sql-backups). |
| No restore drill in 35 days | `npm run db:restore-drill` (section 6). |
| Nightly data check found problems | DB health → Data checks lists the restaurants; open each restaurant → **Check data** for examples (section 4). |
| Retention skipped tables | A table was busy (lock timeout 2 s). It catches up the next night; if it repeats, look for long transactions on DB health. |
| Connections over 80 % | DB health → Connections. Each server instance uses at most 6 app + 3 admin connections; at 4 instances that is 36 of 50. If instances were raised, lower `DB_POOL_APP` or add a pooler (database-plan.md section 10). |
| A query has run over 60 s | DB health → Running now. Statement timeouts end app queries after 15 s and admin work after 2 minutes; anything longer is a manual session. |
| Many dead rows | Autovacuum is behind. Usually `terminals` or `orders`. Run `VACUUM (ANALYZE) <table>;` in Cloud SQL Studio at a quiet hour. |
| CPU / storage over 80 % (email from Cloud Monitoring) | CPU: check slow queries on DB health, then size up the tier. Storage: auto-increase is on; check the export size trend. |
| Server errors (5xx) | Cloud Run logs. If it started with a release, roll back the revision (Cloud Run → Revisions → route 100 % to the previous one). |

## 4. Data checks

Per restaurant (control center → restaurant → **Check data**, any time; also nightly for all):

- **Rows belong to this restaurant**: every link between two restaurant tables stays inside the restaurant. A failure is a tenant leak: escalate at once.
- **No orphan orders or bills**: billed orders without a bill, bills without lines.
- **Invoice numbers have no gaps** and **counters are ahead of the last bill**: GST requires continuous numbering. A counter behind its bills means the next bill would clash; fix with `UPDATE invoice_counters SET last_seq = <max seq> WHERE outlet_id = … AND fy = …` after checking with the owner.
- **Bill totals add up**: total = taxable + CGST + SGST + round-off, and lines add up to the bill.
- **Payments match bills**: paid and refunded amounts match the payment and refund rows.

Checks only read. Repairs are made by hand, with an admin audit note on the restaurant explaining what was changed.

## 5. Windows apps (hubs)

DB health → Windows apps shows every outlet's current PC:

- **Green**: synced in the last 15 minutes, fewer than 100 changes waiting, local backup in the last day.
- **Amber**: no sync for 15 minutes (9 am to 11 pm), 100 or more waiting, or conflicts to review.
- **Red**: no sync for 2 hours (9 am to 11 pm), a change waiting over an hour, or no local backup in 24 hours.

Outside 9 am to 11 pm a PC that is switched off is not an alarm.

**Force resync** (super admins): **Resend 24 h** on the row. The PC sends every change from the last 24 hours again on its next
sync; the cloud ignores what it already has. Use it after a restore, or when an owner reports a bill missing online.
Audited as `outlet.resync`.

**Replace a PC** (owner does it): on the new PC, TableOS app → **Restore this outlet**. The old PC is cut off at once. If the old
PC had changes it never sent, it hands them to support the next time it reaches the internet; they appear under **Sync conflicts**
as "Unsent on a replaced PC". They are never added to the outlet automatically (the new PC owns the invoice numbers). Go through
them with the owner, re-enter anything that matters on the new PC, then **Resolve** with a note.

**Conflicts** of the kind "PC change replaced a newer online change" mean a row changed online was then overwritten by the PC
(the PC wins). Check the row with the owner and resolve with a note. Resolved conflicts are kept a year.

## 6. Restore and drills

See `docs/runbook-restore.md`. Monthly: `npm run db:restore-drill` (Cloud SQL: point-in-time clone an hour back, export, import
into a scratch database, checks, records the time taken, deletes the clone).

## 7. Retention

The nightly job removes, in batches of 5,000 with a 2 s lock timeout:

| Data | Kept |
|---|---|
| Idempotency keys | 24 hours |
| Print jobs | 90 days |
| Staff and browser sessions | 30 days after expiry |
| Sent emails | 90 days after sending |
| Sync receipts | 90 days |
| Restaurant exports | until they expire (7 days) |
| Resolved sync conflicts | 1 year |
| Activity log, admin audit, backup runs | 8 years |

Bills, bill lines, payments, refunds, shifts, invoice counters and orders are never removed by retention (GST: 8 years).
Moving rows older than 2 years to an archive schema is planned for when the first data reaches that age (2028).
Preview: `npm run db:backup -- retention --dry-run`.

## 8. Passwords

Rotate the database passwords every 90 days, at a quiet hour:

```
npx go-live rotate-db-password --project <id>          # plan
npx go-live rotate-db-password --project <id> --apply
```

New Secret Manager versions are added first, then the owner password changes, the migration job sets the app role's password, and a
new service revision picks up both. Requests may fail for about a minute; Windows apps keep billing offline. The backup job reads
the new secret on its next run.

## 9. Migrations

See `docs/runbook-migrations.md`. Before every release: `npm run db:migrate -- --dry-run` against staging, and the CI job
`migrate-copy` must be green.

## 10. Staging and load

Staging is a second Google Cloud project made with the same `go-live` (its own database and backups). Demo and load data:
`npm run db:seed-load` (see `docs/load-test.md`). Never copy production data to staging or laptops.

## 11. Who may touch the data

Super admins only, from the control center or with their own Google account in Cloud SQL Studio (never the app password), after
writing the reason as a note on the restaurant. Support admins use the app (view as owner, read only). Every export and download
is logged. Quarterly: review Cloud SQL IAM users and control center admins; remove anyone who left.
