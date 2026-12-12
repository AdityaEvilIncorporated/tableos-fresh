# TableOS progress

Plan: `build-kit/plan/tasks.md`. Reference behaviour checks: `build-kit/reference/acceptance-tests/` (rewritten for this code base in `tests/acceptance/`).

| Task | Branch | Status | Tests | Notes / blockers |
|---|---|---|---|---|
| skeleton | feat/app-skeleton | merged | unit 18, acceptance 10, e2e 3 | |
| schema-seed | feat/schema-seed | merged | unit 32, acceptance 16, e2e 3 | Seed contract in docs/seed.md. Admin TOTP key changed to an ASCII secret so Better Auth's own TOTP works (see seed-data.ts). |
| escpos | feat/escpos | merged | unit 41, acceptance 20, e2e 3 | `src/escpos/` (encode, render, documents, transports) and `ReceiptPreview`. Cloud refuses network printing with the spec message. |
| go-live | feat/go-live | merged | unit 50, acceptance 32, e2e 3 | `npx go-live` (dry run, apply, update, teardown, smoke), Dockerfile, docs/go-live.md. Nothing deploys without `--apply`. Also adds `admin:create` and the public menu endpoint used by the smoke check. |
| auth-roles | feat/auth-roles | merged | unit 59, acceptance 44, e2e 7 | Admin TOTP login and setup link, owner invites at /api/invites, till cookies with PIN switching (Ctrl+K), lockout after 5 wrong PINs, staff page, role permissions. |
| menu-tables | feat/menu-tables | merged | unit 70, acceptance 52, e2e 11 | Categories, items with variants and add-ons, all-or-nothing CSV import, stock flags, tables with fixed codes and Free/Occupied/Billed status. Item names are unique per category (migration 005). |
| control-center | feat/control-center | merged | unit 75, acceptance 58, e2e 13 | Admin restaurant list, create with outlet and 7-day owner invite link (emailed only when SMTP_URL is set), live 5-row checklist, suspend/reactivate (blocks owner sign-in and till setup), new invite link. |
| orders-kot | feat/orders-kot | not started | | |
| qr-ordering | feat/qr-ordering | not started | | |
| billing-payments | feat/billing-payments | not started | | |
| print-jobs | feat/print-jobs | not started | | |
| shifts-reports | feat/shifts-reports | not started | | |
| hub | feat/hub | not started | | |
| hub-sync | feat/hub-sync | not started | | |

## Conventions
- Tests per task: unit tests next to the code (`src/**/*.test.ts`), API acceptance tests in `tests/acceptance/<task>/`, browser tests in `tests/e2e/`.
- Test files resolve repo paths from their own location (`tests/acceptance/paths.ts`), never from the working directory.
- `@playwright/test` is pinned to 1.63.0 so it matches the installed browsers.
- The server listens on `::` (dual stack) and falls back to `0.0.0.0` where IPv6 is off.
- Styles import `build-kit/design/design-tokens.css` and `tableos-base.css` directly; app additions are in `src/web/styles/app.css`.

## Next
orders-kot.

## Notes for later tasks
- auth-roles: Better Auth config is in `src/server/auth.ts`; schema in `002_auth.sql`. Regenerate SQL with `scripts/auth-schema.ts` if the config changes. Invitation tokens are stored as SHA-256 hex.
- Serve tenant requests through `withTenant()` on `APP_DATABASE_URL`; use `asAdmin()` only for control-center and global lookups.
- go-live: the built server reads migrations from `src/db/migrations`, so the image must include that folder.
- menu-tables: table status comes from the table's live order (`open` = Occupied, `billed` = Billed); orders-kot and billing must set `orders.status` accordingly. Owner-only refusals read `Only the owner can <action>.`
