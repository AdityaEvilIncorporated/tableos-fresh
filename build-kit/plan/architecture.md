# TableOS: Architecture

## Stack
| Piece | Version | Why |
|---|---|---|
| Node.js | 22 LTS (`engines >=22.12`) | Runtime for the API, hub, tools and tests |
| TypeScript | 5.9 | Required language |
| Hono + @hono/node-server | 4.x / 1.x | Small HTTP framework. One app factory serves both the cloud and the hub |
| Kysely | 0.28 | Type-safe SQL with PostgreSQL and SQLite dialects, so services are written once for both |
| pg | 8.x | PostgreSQL driver (int8 parsed to Number; paise sums stay far below 2^53) |
| better-sqlite3 | 12.x | SQLite for the Windows hub (WAL, `synchronous=FULL`) |
| better-auth | 1.3+ | Online login: email/password with sign-up disabled, plus the twoFactor plugin (TOTP) for admins |
| zod | 4.x | Request validation |
| React + react-router | 19 / 7 | One web app for the control center, POS and QR page (the QR route is lazy-loaded) |
| Vite | 7.x | Builds the web app |
| qrcode | 1.5 | Table QR codes as SVG and PNG |
| nodemailer | 7.x | Optional invite email when `SMTP_URL` is set |
| Electron + electron-builder | ≥37 / 26 (devDependencies) | Windows app shell and NSIS installer |
| Vitest + jsdom + @testing-library/react | 3.x / 26 / 16 | Unit, API and UI tests, with a JUnit XML reporter |
| Playwright | 1.5x | Browser journeys (`npm run test:e2e`, CI only) |
| tsx | 4.x | Runs TypeScript scripts (`db:migrate`, `db:seed`, `admin:create`, `go-live`) |

Node built-ins provide:
- crypto: scrypt for PINs, randomUUID, HMAC for TOTP in tests;
- net: ESC/POS over TCP;
- zlib and fs.

There is no ORM, no Terraform and no Docker on the Mac. Images are built by Cloud Build.

## Repository layout
```
package.json  tsconfig.json  tsconfig.build.json  vite.config.ts  vitest.config.ts  playwright.config.ts
Dockerfile  electron-builder.yml  index.html (<title>TableOS</title>)
src/
  core/      money.ts clock.ts ids.ts errors.ts pin.ts permissions.ts gst.ts invoice.ts csv-menu.ts table-code.ts
  escpos/    encode.ts render.ts documents.ts transports/{virtual,network}.ts
  db/        types.ts pg.ts sqlite.ts tenant.ts migrate.ts seed.ts migrations/{pg,sqlite}/NNN_*.sql
  services/  menu.ts tables.ts staff.ts orders.ts billing.ts payments.ts approvals.ts printing.ts
             shifts.ts reports.ts qr.ts onboarding.ts checklist.ts sync-apply.ts hub-registry.ts
  api/       app.ts  middleware/{auth,tenant,errors,view-only}.ts
             routes/{admin,auth,staff,menu,tables,orders,bills,print,shifts,reports,qr,public,sync,hub}.ts
  server/    index.ts auth.ts mail.ts create-admin.ts
  hub/       hub.ts store.ts setup.ts pairing.ts sync-client.ts backups.ts restore.ts
  desktop/   main.ts preload.ts
  web/       main.tsx router.tsx api.ts components/{ReceiptPreview,OfflineBanner,PinPad,Field,ViewOnlyBanner}.tsx
             control/ pos/ qr/ hub/
  testing/   harness.ts totp.ts render.tsx hub-harness.ts fake-printer.ts fake-gcloud.ts
tools/go-live/  cli.ts plan.ts resources.ts costs.ts runner.ts smoke.ts
tests/acceptance/   locked acceptance tests (vitest)
tests/e2e/          Playwright journeys 1–6
docs/  go-live.md release-checklist.md hardware-test-checklist.md
.github/workflows/  ci.yml windows.yml
```
Unit tests sit next to their code as `src/**/*.test.ts(x)`.

## Data model
**General conventions**
- Ids are UUID strings made with `crypto.randomUUID()`, so the hub and the cloud never collide.
- Money columns are `bigint` paise in PostgreSQL and `INTEGER` in SQLite.
- Timestamps are `timestamptz` in PostgreSQL and ISO-8601 UTC text in SQLite. Services return ISO strings.
- `business_date` is a `YYYY-MM-DD` string in Asia/Kolkata.
- Every tenant table has `restaurant_id` and `outlet_id`.
- Catalog tables have `updated_at`, `deleted_at` (soft delete) and `change_seq`. In PostgreSQL a trigger fills `change_seq` from the sequence `catalog_change_seq`.

**Global and identity tables**
- Global:
  - `restaurants(id, name, address, gstin unique, fssai, status active|suspended, status_seq, created_at)`.
  - `outlets(id, restaurant_id, code unique [A-Z0-9]{1,4}, name, printer_mode virtual|network, printer_ip, printer_port, printer_tested_at, hub_terminal_id null, last_seen_at)`.
- Identity:
  - Better Auth tables `user`, `session`, `account`, `verification` and `twoFactor`, with `user.role` admin|owner.
  - `restaurant_members(user_id, restaurant_id)`.
  - `invitations(id, restaurant_id, email, token_hash, expires_at, accepted_at)`.
  - `admin_setup_tokens(user_id, token_hash, expires_at, used_at)`.
  - `email_outbox`.
- Staff and terminals:
  - `staff(id, restaurant_id, outlet_id, name, role owner|manager|cashier|waiter, pin_hash, pin_lookup, user_id null, active)`. `pin_lookup` is an HMAC of the PIN keyed per outlet, unique per outlet, so the PIN can be looked up and its uniqueness enforced. `pin_hash` is scrypt.
  - `terminals(id, outlet_id, kind browser|hub|phone, token_hash, failed_pins, locked_until, last_seen_at, revoked_at)`.
  - `staff_sessions(id, terminal_id, staff_id, token_hash, expires_at)`.

**Catalog tables**
- `menu_categories(name, position)`.
- `menu_items(category_id, name, price_paise, gst_rate_bp 0|500|1200|1800)`.
- `item_variants(item_id, name, price_paise)`.
- `item_addons(item_id, name, price_paise)`.
- `dining_tables(label, seats, code unique, immutable)`.

**Outlet-owned tables**
These are written by exactly one writer: the hub when one is registered, otherwise the cloud.
- Orders and tickets:
  - `item_stock(item_id, out_of_stock)`.
  - `orders(table_id, status open|billed|closed|cancelled, source pos|qr)`.
  - `order_items(order_id, item_id, name, variant_name, unit_price_paise, addons_json, addons_paise, gst_rate_bp, qty, note, status pending|sent|cancelled, ticket_id, cancel_reason)`.
  - `kitchen_tickets(order_id, business_date, ticket_no, kind new|cancel, staff_id)`.
- Bills and money:
  - `bills(order_id, invoice_no, fy, seq, business_date, discount_kind, discount_value, subtotal/discount/taxable/cgst/sgst/round_off/total paise, paid_paise, refunded_paise, status unpaid|paid|refunded|void, void_reason)`.
  - `bill_lines(bill_id, name, variant_name, qty, rate_paise, amount_paise, discount_paise, taxable_paise, gst_rate_bp, cgst_paise, sgst_paise)`.
  - `payments(bill_id, method cash|card|upi, amount_paise, reference, shift_id, business_date, staff_id)`.
  - `refunds(bill_id, method, amount_paise, reason, shift_id, business_date)`.
  - `approvals(action discount|void|refund|cancel_item, ref_id, amount_paise, reason, requested_by, approved_by null)`.
  - `shifts(opened_by, opening_paise, opened_at, closed_by, counted_paise, expected_paise, difference_paise, closed_at)`.
- Counters:
  - `invoice_counters(outlet_id, fy, last_seq)`.
  - `ticket_counters(outlet_id, business_date, last_no)`.
- Printing, QR and audit:
  - `print_jobs(kind kot|cancel|bill|test, ref_id, is_reprint, status queued|printed|failed, error, escpos bytea/blob, created_at)`.
  - `qr_orders(table_id, items_json, note, status pending|accepted|rejected, reason, order_id)`.
  - `audit_log`.

**Sync tables**
- Cloud only: `sync_receipts(change_id primary key, terminal_id, applied_at)`.
- Hub only (SQLite):
  - `sync_queue(seq, change_id, entity, entity_id, op, row_json, created_at, pushed_at)`, filled by AFTER INSERT/UPDATE triggers on the outlet-owned tables, inside the same transaction.
  - `hub_meta(key, value)`, holding the server URL, terminal token, pull cursor, restaurant status, pairing code and `needs_resync`.

**Row-level security**
- Migrations create the role `tableos_app` (NOLOGIN) and grant it to the connecting user.
- Every tenant table has `ENABLE` and `FORCE ROW LEVEL SECURITY`, with a policy `restaurant_id = current_setting('app.restaurant_id', true)::uuid` for both USING and WITH CHECK.
- `withTenant(db, {restaurantId, outletId}, fn)` opens a transaction and runs `SET LOCAL ROLE tableos_app` and `set_config('app.restaurant_id', …, true)`.
- Admin code and public QR code use the narrow helpers `asAdmin(...)` and `resolveTableCode(...)`, which run as the connecting role for global lookups only.
- Services also filter by outlet explicitly, which is the only scoping in SQLite.

**Invoice numbers**
- `INSERT … ON CONFLICT (outlet_id, fy) DO UPDATE SET last_seq = invoice_counters.last_seq + 1 RETURNING last_seq` runs in the same transaction as the bill insert. The row lock serialises concurrent bills.
- On SQLite the hub uses `BEGIN IMMEDIATE`.
- Sync pushes counters. The cloud keeps `max(last_seq)`.
- Restore and resync set the hub's counter to `max(local, cloud)`.

## Interfaces
**Routes**
`createApp({db, dialect, mode:'cloud'|'hub', clock, printerTransport, hubContext?})` serves both the cloud and the hub. Route groups:
- Auth and identity:
  - `/api/auth/*`: Better Auth, cloud only.
  - `/api/me`.
  - `/api/invitations/:token[/accept]`.
  - `/api/admin-setup/:token[/complete]`.
  - `/api/pos/{terminals,switch-user,sign-out-user,heartbeat}`.
- Control center: `/api/admin/restaurants[/:id[/checklist|/suspend|/reactivate|/invite]]`.
- Staff, menu and tables:
  - `/api/staff[/:id]`.
  - `/api/menu`, `/api/menu/{categories,items}[/:id]`, `/api/menu/import`, `/api/menu/items/:id/stock`.
  - `/api/tables[/:id[/qr.svg|/qr.png]]`.
- Orders and tickets: `/api/tables/:id/order`, `/api/tables/:id/order/items`, `/api/orders/:id/{send,move,merge,bill}`, `/api/order-items/:id[/cancel]`.
- Bills and payments: `/api/bills[/:id[/payments|/void|/refunds|/reprint]]`, `/api/approvals`.
- Printing: `/api/print-jobs[/:id[/retry|/escpos|/preview]]`, `/api/tickets/:id/reprint`, `/api/settings/printer[/test]`.
- Shifts and reports: `/api/shifts/{current,open}`, `/api/shifts/current/close`, `/api/reports/daily?from&to`.
- QR: `/api/qr-orders[/:id/accept|/reject]`, `/api/public/tables/:code/{menu,orders}`, `/api/public/qr-orders/:id`.
- Hub (cloud side, bearer hub token): `/api/hub/register`, `/api/hub/restore`, `/api/hub/snapshot`, `/api/sync/{push,pull}`.
- Hub only: `/api/hub/{setup,status,pair,backups,restore-backup}`.

**Response shapes**
- Bill responses use camelCase paise fields (`subtotal`, `discount`, `taxable`, `cgst`, `sgst`, `roundOff`, `total`, `paid`, `refunded`), plus `invoiceNo` and `status`.
- Action responses include `message` with the screen text (for example `{"message":"Sent to kitchen",…}`).

**Staff identity**
- An httpOnly cookie `tableos_terminal` and a `tableos_staff` session cookie.
- Approval actions take `approverPin`.

**View-only**
- The middleware `view-only.ts` returns 409 for the operational writes listed in spec §9 when `outlets.hub_terminal_id` is set and the request is not from the hub.

**Clock**
- `src/core/clock.ts`. The test harness can pass `now`. The clock starts there and advances in real time, and tests can call `clock.set()`.

**Printing**
- `encode(doc) → Uint8Array`.
- `render(bytes) → {lines:[{text,bold,size,align}]}`.
- Transports `virtual(dir?)` and `network({host,port,timeoutMs:5000})` share one `deliver(job)` path.
- In cloud mode the network transport is replaced by a refusing transport that fails with the spec's message.

**Hub**
- `createHub({dataDir, port=8787, serverUrl?, localKey, clock?})` returns `{url, pairingCode, close(), kill()}`.
  - `kill()` simulates power loss: it closes without a WAL checkpoint and without a backup.
- The hub serves the built web app and `createApp({mode:'hub'})` over SQLite.
- The Electron window sends `X-TableOS-Local-Key`. Other clients must pair first (`POST /api/hub/pair {code}`).
- `sync-client.ts` pushes the `sync_queue` in batches of up to 500 and pulls with a cursor, on startup and every 15 s.
- `backups.ts` uses `better-sqlite3`'s `backup()` into `dataDir/backups/tableos-YYYYMMDD-HHmmss.db` and keeps 14.

**go-live**
- `tools/go-live/cli.ts` (bin `go-live`).
- Resources are declared in `resources.ts`, each with `exists`, `create` and `delete` gcloud argument lists.
- Commands run through an injectable `CommandRunner`: a real `execFile` runner and `src/testing/fake-gcloud.ts`.
- `costs.ts` holds documented list-price assumptions.
- Smoke checks use `fetch`.

**Environment variables**
- `DATABASE_URL` (falls back to the PG* variables).
- `PORT` (default 3000).
- `BETTER_AUTH_SECRET` (a dev default when `NODE_ENV!=production`).
- `PUBLIC_BASE_URL`.
- `SMTP_URL` (optional).
- `HUB_PORT`.
- `TABLEOS_DEFAULT_SERVER_URL` (build-time default for the installer).

## Install, build, test, start (clean checkout)
- `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` is the only step that uses the network.
- `npm run build`: `vite build` (to `dist/web`), then `tsc -p tsconfig.build.json` (to `dist/`).
- `npm run db:migrate` applies the PostgreSQL migrations (creating the database if it is missing) under an advisory lock.
- `npm run db:seed` migrates, then idempotently upserts the seed contract.
- `npm run admin:create -- --email <e>` creates an admin and prints the setup link.
- `npm start` runs `node dist/server/index.js`. It migrates at boot and listens on `$PORT`.
- `npm test` runs `vitest run` over `src/**/*.test.ts(x)` and `tests/acceptance/**`. For JUnit XML: `npm test -- --reporter=junit --outputFile={junit}`.
- **Test database**:
  - The vitest global setup creates a template database `tableos_tpl_<run>` (migrated and seeded) from `DATABASE_URL`.
  - `startTestServer({now?})` clones it per test file with `CREATE DATABASE … TEMPLATE` and drops it afterwards. The role needs CREATEDB.
- **Test harness**: `src/testing/harness.ts` exports:
  - `startTestServer → {baseUrl, databaseUrl, clock, close}`;
  - `createClient(baseUrl)` (a cookie-jar fetch returning `{status, json, text, headers}`);
  - later tasks add `signInAdmin`, `signInOwner`, `switchUser(client, pin)`, `startTestHub`, `startFakePrinter()` and `fakeGcloud()`.
  - `src/testing/render.tsx` provides `renderApp(path, {baseUrl})` for jsdom UI tests against a real test server.
- **Acceptance tests** live in `tests/acceptance/`. A separate test writer writes them from the spec alone, and they are then locked.
- `npm run test:e2e` runs the Playwright journeys 1–6 against a seeded server (CI only).
- `npm run desktop:dist` rebuilds native modules for Electron and builds the NSIS installer. It runs only in `.github/workflows/windows.yml` (windows-latest), which also runs the hub tests on Windows.
