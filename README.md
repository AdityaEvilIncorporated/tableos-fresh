# TableOS

Restaurant POS for India: browser POS, Windows outlet hub, QR ordering and a control center.
Plan and design: `build-kit/`. Progress: `PROGRESS.md`.

## Requirements
Node 22.12+ and PostgreSQL 15+.

## Set up
```sh
npm ci
cp .env.example .env   # then fill in values; load them into your shell
# the app's login role (row-level security applies to it)
psql -c "CREATE ROLE tableos_app LOGIN PASSWORD '<choose one>' NOSUPERUSER NOBYPASSRLS"
npm run db:migrate
npm run db:seed
```

Sample restaurant for demos: `npm run db:demo` (Spice Route Kitchen with a week of trade, see docs/DEMO.md).

## Guides
- docs/LAUNCH_SUMMARY.md: what is built, test results, known limits, and the steps to release, deploy and use it
- docs/DEMO.md: sample restaurant and a 10-minute walkthrough
- docs/USER_GUIDE.md: owners, managers, cashiers and waiters
- docs/ADMIN_GUIDE.md: control center admins
- docs/DEPLOY.md: accounts, settings, where to enter keys, and deploying (tool reference in docs/go-live.md)

## Run
```sh
npm run build && npm start      # http://localhost:$PORT
npm run dev                     # Vite dev server for the web app (proxies /api to :3000)
```

## Test
```sh
npm test                                   # unit tests (needs DATABASE_URL)
npx playwright test -c tests/acceptance    # API acceptance tests, app running and seeded
npm run test:e2e                           # browser tests (starts the app if it is not running)
```
