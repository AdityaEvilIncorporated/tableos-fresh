# Runbook: restoring the database

Rule: **every restore goes to a new instance or database first.** Production is switched only after the checks pass.
Commands print a plan by default; add `--apply` to run them. They use your own `gcloud` sign-in (no keys in the repo).
Times may be given with an offset (`2026-12-20T14:05:00+05:30`); they are converted to UTC.

| Situation | Command | Expected time |
|---|---|---|
| Bad deploy or bad migration | Roll back the Cloud Run revision (Console > Cloud Run > tableos > Revisions). Migrations are expand-only, so the old app works. | 15 min |
| One restaurant's data deleted or damaged | `npm run db:restore -- --project <P> --restaurant <id> --pitr <time before the mistake> --apply` | 15–30 min |
| Whole database to a point in time | `npm run db:restore -- --project <P> --pitr <time> --apply`, check, then `--switch` | 30–60 min |
| Whole database from a daily backup | `gcloud sql backups list --instance=tableos-db`, then `npm run db:restore -- --project <P> --backup <id> --apply`, check, `--switch` | 30–60 min |
| Region lost | Off-site export in `gs://<P>-tableos-backups` (second region), see below | 1–3 h |
| Billing PC lost | Windows app on a new PC: Restore this outlet (docs/USER_GUIDE.md) | 15 min |

## One restaurant only

1. Find the restaurant id (control center > restaurant > the id in the address bar) and a time just before the mistake
   (control center > restaurant > Activity, or the admin audit log).
2. `npm run db:restore -- --project <P> --restaurant <id> --pitr <time>` and read the plan. It:
   - clones production as it was at that time into a new instance;
   - attaches the clone to the `tableos-backup` job and runs `restore-restaurant` against it;
   - detaches the clone.
3. Default is **merge**: rows that are missing now are added back; rows that exist are kept as they are. Add `--replace`
   to make the restaurant exactly as it was (orders and bills made since are removed; use only when the data since is
   wrong too).
4. The job raises the outlets' **sync epoch**. Each Windows app sees it on its next sync (within 15 s when online) and sends
   again every change it pushed since an hour before the restore point. The server ignores changes it already has and
   keeps the larger invoice and KOT counters, so nothing billed at the outlet is lost.
5. Check the restaurant in the control center, then delete the clone: `npm run db:restore -- --project <P> --drop <clone> --apply`.
6. Write an admin note on the restaurant saying what was restored and why.

## Whole database (point in time or backup)

1. Create the copy: `--pitr <time>` (any minute in the last 7 days) or `--backup <id>` (30 daily backups).
2. Check it before switching: run `npm run db:backup -- verify` pointed at the copy, or open it in Cloud SQL Studio
   with your own Google account and compare restaurant counts and the newest bills with the control center.
3. Switch: `npm run db:restore -- --project <P> --switch <new instance> --since <restore point> --apply`. It turns on
   backups and point-in-time recovery on the new instance, writes new versions of the two database secrets that point at it,
   attaches it to the service and jobs (a new revision reads the secrets), and runs `bump-epoch` so every hub resends.
4. Run `npm run go-live -- smoke --url <service url>`. From now on pass `--sql-instance <new instance>` to `go-live update`.
5. Keep the old instance 7 days (it may hold rows written after the restore point), then `--drop` it.

## Region loss (off-site export)

The nightly job exports to `gs://<P>-tableos-backups/daily/` in the second region (`asia-south2` for `asia-south1`);
first-of-month copies are in `monthly/` and the teardown copy in `final/`.

1. Deploy into the second region: `npm run go-live -- --project <P> --billing-account <B> --region asia-south2 --apply --admin-email <you>`
   (creates a new empty instance, migrates it and creates the roles).
2. Import the newest export: `gcloud sql import sql tableos-db gs://<P>-tableos-backups/daily/<newest>.sql.gz --database=app --project <P>`.
   Restaurants, staff and owner accounts come back; owners sign in with their passwords as before.
3. Run `bump-epoch` with the export time through the backup job so Windows apps resend everything since then:
   `gcloud run jobs execute tableos-backup --region asia-south2 --args=dist/ops/db-jobs.js,bump-epoch,<export time> --wait`.
4. Point the Windows apps at the new server address (Settings on the billing PC) if the URL changed.

## Restore drill (monthly, and before any risky migration)

`npm run db:restore-drill` locally (copies the local database), or in production:
`gcloud run jobs execute tableos-backup --region asia-south1 --args=dist/ops/db-jobs.js,drill --wait`.
It clones production as it was an hour ago, exports the clone, imports it into a scratch database, runs the backup checks
and a read-only report for the two busiest restaurants, records the time taken (RTO) and deletes the clone and scratch
database. The control center > Backups shows the last drill; an alert appears when none ran in 35 days.

## After any restore

- Record what happened in the admin audit (a note on the restaurant or a short incident note in docs/DB_RUNBOOK.md's log).
- Check control center > Backups the next morning: the nightly export and check should be green on the new instance.
