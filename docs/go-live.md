# Going live on Google Cloud

The `go-live` command creates everything TableOS needs in one Google Cloud project in Mumbai
(`asia-south1`). **Nothing is created or changed without `--apply`.**

## Before you start
- Install the Google Cloud CLI and sign in: `gcloud auth login`.
- Create (or pick) a project and have its billing account ID ready (Billing > Account management).
- Run from a checkout of this repository: `npm ci`.

## 1. See the plan and the cost (creates nothing)
```sh
npx go-live --billing-account 0X0X0X-0X0X0X-0X0X0X --project my-tableos
```
It lists each resource, the exact `gcloud` commands and an estimated monthly cost, and ends with
`Dry run only. Nothing was created. Run again with --apply to create these resources.`

## 2. Create everything
```sh
npx go-live --billing-account 0X0X0X-0X0X0X-0X0X0X --project my-tableos --apply --admin-email you@example.com
```
In order: billing link, APIs, Artifact Registry, image (Cloud Build), Cloud SQL PostgreSQL 16 with database
`app`, secrets (database URLs and auth secret, generated, never printed), the `tableos-run` service account
(Cloud SQL client and secret accessor only), the migration job, migrations and the first admin, then the
Cloud Run service. Existing resources are skipped (`exists, skipping`), so it is safe to run again.
It prints `Admin setup link: ...` (valid 24 hours) and `TableOS is live at <url>` after the smoke checks pass.

## 3. Ship a new version
```sh
npx go-live update --project my-tableos           # plan only
npx go-live update --project my-tableos --apply   # build, migrate, deploy, smoke-check
```

## Smoke checks on any deployment
```sh
npx go-live smoke --url https://tableos-xxxx-el.a.run.app
```
Checks `/health`, `/admin/login`, `/order/SMOKE-CHECK` and the invalid-code 404. A failure names the URL and exits 1.

## Tear down
```sh
npx go-live teardown --project my-tableos --apply --confirm my-tableos
```
Deletes the service, job, Cloud SQL instance (all restaurant data), secrets and repository. The project is kept.

## Point the Windows app at the live API
The installer's first-run screen is prefilled from the GitHub repository variable `TABLEOS_DEFAULT_SERVER_URL`
(go-live prints this step after `TableOS is live at`):

1. In GitHub: Settings > Secrets and variables > Actions > Variables > New repository variable.
   Name `TABLEOS_DEFAULT_SERVER_URL`, value the `TableOS is live at` URL.
2. Actions > "Windows app" > Run workflow. Download `TableOS-Setup-<version>.exe` from the run's artifacts.

An installer built before that step still works: type the live URL into the first-run screen's Server address.

## Costs
Estimates are list prices from `tools/go-live/costs.ts` (basis printed next to each line). Check the
Google Cloud pricing pages before going live; prices change.
