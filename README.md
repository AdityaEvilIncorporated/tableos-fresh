# TableOS

Restaurant POS for India: browser POS, Windows outlet hub, QR ordering and a control center.

## Requirements
Node 22.12+, PostgreSQL 15+.

## Setup
```sh
npm ci
# database owner + app role (RLS applies to tableos_app)
psql -c "CREATE ROLE tableos_app LOGIN PASSWORD 'tableos_app' NOSUPERUSER NOBYPASSRLS"
export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/app
export APP_DATABASE_URL=postgres://tableos_app:tableos_app@127.0.0.1:5432/app
export BETTER_AUTH_SECRET=$(openssl rand -hex 32) PORT=3000
npm run db:migrate && npm run db:seed
npm run build && npm start
```

## Tests
- Unit: `npm test`
- Acceptance (app running): `npx playwright test -c tests/acceptance`
- Browser e2e: `npm run test:e2e`

See `docs/RUNTIME.md` for the full runtime contract and `build-kit/` for the plan.
