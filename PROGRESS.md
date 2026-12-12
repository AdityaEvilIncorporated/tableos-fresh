# TableOS progress

Plan: `build-kit/plan/tasks.md`. Reference behaviour checks: `build-kit/reference/acceptance-tests/` (rewritten for this code base in `tests/acceptance/`).

| Task | Branch | Status | Tests | Notes / blockers |
|---|---|---|---|---|
| skeleton | feat/skeleton | merged | unit 18, acceptance 10, e2e 3 | |
| schema-seed | feat/schema-seed | in progress | | |
| escpos | feat/escpos | not started | | |
| go-live | feat/go-live | not started | | |
| auth-roles | feat/auth-roles | not started | | |
| menu-tables | feat/menu-tables | not started | | |
| control-center | feat/control-center | not started | | |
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
schema-seed, escpos, go-live (wave 2).
