# Deploying TableOS

What you need, which settings exist, where you enter each key yourself, and the steps from nothing to a live
TableOS with the Windows installer pointing at it. The `go-live` tool does the heavy lifting; its full reference
is docs/go-live.md. Nothing here deploys by itself: every step is a command you run.

**Keys and passwords go only into Google Cloud Secret Manager, GitHub settings or the app's own screens.
Never put them in the repository, a `.env` file you commit, or a chat.**

## 1. Accounts you need
| Account | Needed for | Cost |
|---|---|---|
| Google account with **Google Cloud** and a **billing account** (card or UPI autopay) | Hosting: Cloud Run (app), Cloud SQL PostgreSQL (data), Secret Manager (keys), Cloud Build and Artifact Registry (images). Everything runs in Mumbai (`asia-south1`). | `go-live` prints a monthly estimate before creating anything. Cloud SQL is most of it. |
| **GitHub** (this repository) | Building the Windows installer (Actions) and storing the server address variable. | Free for this use. |
| **Authenticator app** on your phone | The control center admin's second sign-in step. | Free. |
| Optional: an **SMTP email account** (for example Google Workspace or Gmail with an app password, Zoho Mail, Brevo, Amazon SES) | Emailing owner invite links and the owner's day summary at shift close. Without it, you copy invite links by hand and no summaries are emailed. | Usually free at this volume. |
| Optional: a **Windows 10/11 PC** at each outlet that needs offline billing, and an **80 mm network (LAN/Wi-Fi) ESC/POS printer** | The TableOS Windows app and printed KOTs and bills. Without the app, use the virtual printer (on-screen previews). | Hardware only. |

No payment gateway, SMS or WhatsApp account is needed in this version.

## 2. Every setting, and who sets it
| Setting | What it is | Who sets it | Where |
|---|---|---|---|
| `DATABASE_URL` | Owner connection to the database (migrations, control center) | `go-live`, generated | Secret Manager `tableos-database-url` |
| `APP_DATABASE_URL` | The app's restricted connection (row-level security applies) | `go-live`, generated | Secret Manager `tableos-app-database-url` |
| `BETTER_AUTH_SECRET` | Signs sign-in cookies; 64 hex characters | `go-live`, generated | Secret Manager `tableos-auth-secret` |
| `FEATURE_SIGNING_KEY` | Signs the feature snapshot each Windows app receives (which features it may use offline, for up to `FEATURE_SNAPSHOT_DAYS`, default 14); 64 hex characters. Never put it in the repo. Changing it is safe: every PC takes a new snapshot at its next sync | `go-live`, generated | Secret Manager `tableos-feature-signing-key` |
| `BETTER_AUTH_URL`, `PUBLIC_BASE_URL` | The public address, used in invite links and QR codes | `go-live`, after deploy | Cloud Run service variables |
| `NODE_ENV=production` | Turns off test-only features | `go-live` | Cloud Run service variables |
| `SMTP_URL` (optional) | Outgoing email server, like `smtps://user:pass@smtp.example.com:465` | **You** | Secret Manager `tableos-smtp-url`, attached to the service (section 5) |
| `ANTHROPIC_API_KEY` (optional) | Turns on "Read menu from a photo or PDF" in Fast import. Without it, owners still import CSV and Excel | **You** | Secret Manager `tableos-anthropic-key`, attached to the service like `SMTP_URL` |
| `INSTALLER_URL` (optional) | Where owners download the Windows installer, shown on the setup readiness page (`/setup/ready`) | **You** | Plain variable, for example the GitHub release asset link |
| `SUPPORT_PHONE`, `SUPPORT_EMAIL` (optional) | Printed in the welcome kit and the welcome email | **You** | Plain variables |
| `ONBOARDING_ALERTS` (optional) | `on` sends stuck-onboarding emails outside production (always on in production) | **You** | Plain variable |
| `MAIL_FROM` (optional) | Sender shown on emails, like `Spice Route via TableOS <no-reply@yourdomain.in>`; defaults to `TableOS <no-reply@tableos.invalid>` | **You** | Cloud Run service variables (section 5) |
| `TABLEOS_DEFAULT_SERVER_URL` | Server address pre-filled on the Windows app's first-run screen | **You** | GitHub → Settings → Secrets and variables → Actions → **Variables** (section 6) |
| Admin email | The first control center admin | **You** | `go-live --admin-email` |
| Restaurant details, staff PINs, printer IP | Per restaurant | Admin and owners | In the app's screens |

`go-live` generates the database passwords and the auth secret itself and never prints them. You never need to see them.

## 3. Prepare (once)
The easiest place to run everything is **Google Cloud Shell** (console.cloud.google.com → the `>_` button): it already has
`gcloud`, `git` and `nvm`, and is signed in as you.
```sh
nvm install 22 && nvm use 22                # TableOS needs Node 22.12 or newer
git clone https://github.com/AdityaEvilIncorporated/tableos-fresh.git tableos && cd tableos
# (private repository: sign in when git asks, or upload the source zip from the GitHub release and unzip it)
npm ci
```
In the console: create a project (for example `my-tableos`) and note your billing account ID
(Billing → Account management, it looks like `0X0X0X-0X0X0X-0X0X0X`). On your own computer instead of Cloud Shell, install the
Google Cloud CLI and Node 22 first and run `gcloud auth login`.

## 4. Deploy
1. **See the plan and the cost** (creates nothing):
   ```sh
   npx go-live --billing-account 0X0X0X-0X0X0X-0X0X0X --project my-tableos
   ```
2. **Create everything** (about 15–20 minutes, most of it Cloud SQL):
   ```sh
   npx go-live --billing-account 0X0X0X-0X0X0X-0X0X0X --project my-tableos --apply --admin-email you@example.com
   ```
   At the end it prints `Admin setup link: …` and `TableOS is live at https://tableos-….a.run.app`. Keep that address.
   If a step fails, fix what it says and run the same command again: existing parts are skipped.
3. **Set up your admin account** with the setup link within 24 hours (password and authenticator; see docs/ADMIN_GUIDE.md).
4. **Check it**: `npx go-live smoke --url https://tableos-….a.run.app`.
5. **First restaurant**: control center → `Add restaurant` → send the owner the invite link. Owners follow docs/USER_GUIDE.md.

Do not run `npm run db:seed` or `npm run db:demo` against the live database: they add test accounts with known passwords.
Use docs/DEMO.md on a local or separate test project instead.

## 5. Email (optional, do it any time)
In Cloud Shell, with your SMTP provider's server, user and password (PASS is an app password from your provider, not your normal one). Type the value
yourself; it goes straight into Secret Manager and is not stored in your shell history if you start the line with a space:
```sh
 printf '%s' 'smtps://USER:PASS@smtp.example.com:465' | gcloud secrets create tableos-smtp-url --data-file=- --project my-tableos
gcloud run services update tableos --region asia-south1 --project my-tableos \
  --update-secrets=SMTP_URL=tableos-smtp-url:latest \
  --update-env-vars='MAIL_FROM=TableOS <no-reply@yourdomain.in>'
```
Or in the console: Secret Manager → Create secret `tableos-smtp-url`; then Cloud Run → `tableos` → Edit & deploy new revision →
Variables & secrets → Reference a secret, name `SMTP_URL`, secret `tableos-smtp-url`, version latest; add variable `MAIL_FROM`.
URL-encode special characters in the user or password (`@` becomes `%40`). Use port 465 with `smtps://` or 587 with `smtp://`.
To change the password later: `printf '%s' '…' | gcloud secrets versions add tableos-smtp-url --data-file=- --project my-tableos`,
then deploy a new revision. `go-live update` keeps these settings.

Check: create a test restaurant with your own email as owner; the invite should arrive within a minute. Failures are in
Cloud Run → `tableos` → Logs.

## 6. The Windows installer
1. GitHub → this repository → Settings → Secrets and variables → Actions → **Variables** → New repository variable:
   name `TABLEOS_DEFAULT_SERVER_URL`, value your `TableOS is live at` address.
2. Actions → **Windows app** → Run workflow (branch `main`). When it finishes, download the `TableOS-Setup` artifact
   (`TableOS-Setup-<version>.exe`) from the run page. A GitHub release (Actions → **Release**) also carries the installer, but only
   one built after step 1 has your address filled in; with an older one, type the address on the first-run screen.
3. On the billing PC run the installer. It is not code-signed, so Windows SmartScreen shows "Windows protected your PC":
   choose **More info → Run anyway**.
4. First run: server address (pre-filled), owner email and password → `Connect this PC`. Allow TableOS through the Windows
   firewall on **private** networks so waiter phones can reach it on port 8787.
5. Printer: give the printer a fixed IP address on the router, then owner → **Printer** → Network, that IP, port 9100 → `Test print`.
6. Run docs/hardware-test-checklist.md once per outlet.

## 7. Updates, costs and removal
- **New version**: pull the latest code in Cloud Shell, then `npx go-live update --project my-tableos --apply`
  (build, migrate, deploy, smoke check). Rebuild the installer (section 6, step 2) when the Windows app changed.
- **Costs**: Google Cloud console → Billing. Set a budget alert there (Billing → Budgets & alerts).
- **Backups** (made by `go-live`): 30 daily Cloud SQL backups, 7 days of point-in-time recovery, and a nightly job
  (`tableos-backup`, 04:00 IST) that exports to `gs://my-tableos-tableos-backups` in a second Indian region, checks the copy,
  runs data checks and retention, and emails alerts. Status: control center → Backups and DB health. Runbooks:
  docs/DB_RUNBOOK.md and docs/runbook-restore.md. Deployments made before this version get it all with `go-live update --apply`.
- **Alerts**: `go-live` creates an email channel to the admin email (or `--alert-email`) and alert policies for database CPU,
  connections and storage, server errors and a failed backup job.
- **Database passwords**: rotate every 90 days with `npx go-live rotate-db-password --project my-tableos --apply` (quiet hour).
- **Staging**: a second project made the same way (`npx go-live --project my-tableos-staging …`) has its own database, backups
  and alerts. Load it with `npm run db:seed-load` against the staging database (docs/load-test.md); never copy production data.
- **Remove everything** (deletes all restaurant data): `npx go-live teardown --project my-tableos --apply --confirm my-tableos`.
  It first exports the database to the backup bucket (kept), and the instance's final backup is kept 365 days. If that export
  fails, nothing is deleted.

## 8. Known limits that affect deployment
- The public address is the Cloud Run `…run.app` address. A custom domain is not handled by `go-live` in this version: if you map
  one, set `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` to it by hand, and note that `go-live update` sets them back to the `run.app`
  address, so set them again after each update.
- The Windows installer is not code-signed (SmartScreen warning).
- There is no password reset for owners or admins in this version (see docs/ADMIN_GUIDE.md section 4).
- Limits on sign-in attempts are kept per server instance; Cloud Run runs at most 4.
