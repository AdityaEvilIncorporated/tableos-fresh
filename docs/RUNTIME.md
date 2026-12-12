# Runtime contract

Written by Build Station from the project's runner profile and its locked acceptance tests. Do not edit
it: the station rewrites it. The worker session, the station's preflight and the clean room all run the
app this way.

## Lifecycle

1. install: `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci`
2. build: `npm run build`
3. services: `start postgres`
4. test: `npm test -- --reporter=junit --outputFile={junit}`
5. db:fresh: `a fresh database`
6. seed: `npm run db:seed`
7. start: `npm start`
8. acceptance: `npx playwright test -c tests/acceptance --reporter=line,junit`

After acceptance the clean room walks the journeys and runs the smoke checks; then it stops the app and
the services.

## Environment

- `PORT`: the port to serve on.
- `DATABASE_URL` and `ADMIN_DATABASE_URL`: the database owner (migrations, seeds, admin work).
- `APP_DATABASE_URL`: the app's own login role `tableos_app` (NOSUPERUSER, NOBYPASSRLS): row-level security
  applies to it. Serve requests with this one.
- `BETTER_AUTH_SECRET`: random, 32 bytes hex, new for every run (never hard-code one).
- `BETTER_AUTH_URL=http://localhost:$PORT`.
- `TZ=UTC`, `NODE_ENV=test`.
- `PLAYWRIGHT_BROWSERS_PATH` (read-only, the station's browsers) and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`:
  never download or install browsers.

## Database

- Services: postgres. PostgreSQL 15 on 127.0.0.1 over TCP only (no unix
  sockets), a fresh database `app` for every run; never assume data from an earlier run.
- `npm run db:migrate` (`not set`) applies every migration to an empty database;
  `npm run db:seed` (`npm run db:seed`) loads the data the acceptance tests expect. Both run
  with DATABASE_URL and must be idempotent on a fresh database.
- Tables live in schema `app`. Default privileges let `tableos_app` use the tables, sequences and functions
  the owner creates there, but migrations must still GRANT explicitly what the app role needs (and
  enable RLS with its policies): never rely on the defaults alone.

## Seed contract

Three restaurants (Demo Dhaba / DEMO with a full menu, 30 tables and staff; Second Cafe / CAFE for isolation tests; Fresh Bowl / FRSH, empty, with a pending owner invite), one admin with a fixed TOTP secret, no orders, bills or shifts.

- Admin user: email admin@tableos.test, password demo-admin-pass, role admin, TOTP enabled with base32 secret JBSWY3DPEHPK3PXP (SHA-1, 6 digits, 30-second step)
- Restaurant Demo Dhaba: address `12 MG Road, Bengaluru 560001`, GSTIN 29ABCDE1234F1Z5, FSSAI 11223344556677, status active, one outlet with code DEMO and name `Demo Dhaba`, printer_mode virtual, printer_tested_at null, hub_terminal_id null (no Windows app registered)
- Demo Dhaba owner user: owner@demo.test / demo-owner-pass, with owner staff record `Priya` with PIN 9999
- Demo Dhaba staff (active): Arjun cashier PIN 1111; Meera manager PIN 2222; Ravi waiter PIN 3333
- Demo Dhaba tables T1..T30, 4 seats each, codes DEMO-T1..DEMO-T30, all Free (no orders)
- Demo Dhaba categories, in this order: Starters, Main Course, Breads, Desserts, Beverages
- Demo Dhaba items (6): Paneer Tikka (Starters) 25000 paise, GST 5 %; Dal Makhani (Main Course) GST 5 % with variants Half 18000 and Full 30000; Veg Biryani (Main Course) 28000, GST 5 %; Butter Naan (Breads) 6000, GST 5 %, add-on Extra butter 1500; Gulab Jamun (Desserts) 12000, GST 5 %, marked out of stock; Fresh Lime Soda (Beverages) 9000, GST 18 %
- Restaurant Second Cafe: address `5 Park Street, Mumbai 400001`, GSTIN 27FGHIJ5678K1Z3, FSSAI 99887766554433, status active, outlet code CAFE; owner cafe-owner@demo.test / cafe-owner-pass with owner staff `Kabir` PIN 8888; tables C1..C5 (codes CAFE-C1..CAFE-C5); category Beverages with item Cold Coffee 15000 paise, GST 5 %
- Restaurant Fresh Bowl: address `3 Lodhi Road, New Delhi 110003`, GSTIN 07KLMNO9012P1Z1, FSSAI 12345678901234, status active, outlet code FRSH; no owner account, no menu, tables or staff
- Invitation for Fresh Bowl: email new-owner@fresh.test, token seed-invite-token-0001 (stored hashed), expires 2099-12-31, not accepted
- Expired invitation for Fresh Bowl: email late-owner@fresh.test, token seed-invite-token-expired, expired 2026-01-01, not accepted
- No orders, kitchen tickets, bills, payments, refunds, approvals, shifts, print jobs or QR orders; invoice_counters and ticket_counters are empty
- The seed is idempotent: running npm run db:seed again changes no row counts. seedOutletSqlite(db,'DEMO') loads the same DEMO catalog, tables and staff into SQLite

Task `schema-seed` (the earliest that needs it) implements `npm run db:seed` to load exactly this data, idempotently on a fresh database. The locked tests may rely on it; anything else a test needs it creates itself.

## Serving

- Bind so that BOTH http://localhost:$PORT and http://127.0.0.1:$PORT answer (dual stack: listen on
  `::` with IPv4 mapped, or on both addresses). The station waits for `/health` on both.
- Better Auth: `trustedOrigins` include http://localhost:$PORT and http://127.0.0.1:$PORT; no Secure
  cookies over plain http (useSecureCookies off when the URL is http).
- Rate limits are keyed by the normalized email (sign-in) or the terminal id, never by the client IP
  (every test comes from 127.0.0.1).
- Serve `/favicon.ico` (a missing favicon is a console error in the journeys).

## Tests

- Unit tests: `npm test -- --reporter=junit --outputFile={junit}`. It must write JUnit XML to the path the station passes as {junit} (in the command above), or the run counts as no tests.
  They run against a scratch database migrated with db:migrate.
- Acceptance: `npx playwright test -c tests/acceptance --reporter=line,junit`, from the project root, against the running app, with a JUnit report of
  its own. Every test must run: a skipped acceptance test fails the task, as a failing one does.
- tests/acceptance/ is the binding API and UI contract: exact texts, status values (mind the status casing),
  routes and payloads as the tests state them, and the X-TableOS-Now test clock header (a request that
  carries it runs at that time). The tests are locked: change the app, never the tests.

## Locked acceptance files

- tests/acceptance/fixtures/api.ts
- tests/acceptance/fixtures/bills.ts
- tests/acceptance/fixtures/golive.ts
- tests/acceptance/fixtures/hub.ts
- tests/acceptance/fixtures/hubflow.ts
- tests/acceptance/fixtures/restaurant.ts
- tests/acceptance/playwright.config.ts
- tests/acceptance/skeleton/test_skeleton_http.spec.ts
