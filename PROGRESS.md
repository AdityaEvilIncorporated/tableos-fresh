# TableOS progress

Plan: `build-kit/plan/dag.json` (14 tasks). Acceptance tests in `tests/acceptance/` are locked.

| Task | Branch | Status | Unit tests | Acceptance |
|---|---|---|---|---|
| skeleton | feat/skeleton | merged to main | passing | skeleton 6/6 |
| schema-seed | feat/schema-seed | in progress | | |
| escpos | | not started | | |
| go-live | | not started | | |
| auth-roles | | not started | | |
| menu-tables | | not started | | |
| control-center | | not started | | |
| orders-kot | | not started | | |
| qr-ordering | | not started | | |
| billing-payments | | not started | | |
| print-jobs | | not started | | |
| shifts-reports | | not started | | |
| hub | | not started | | |
| hub-sync | | not started | | |

## Notes
- `tests/acceptance/package.json` sets `"type": "commonjs"` so the locked specs (which use `__dirname`) load. No locked file was edited.
- `@playwright/test` is pinned to 1.63.0 to match the browsers in the build environment.
- The server binds `::` (dual stack) and falls back to `0.0.0.0` on hosts without IPv6.
- CI runs the acceptance folders listed in `ACCEPTANCE_SUITES` in `.github/workflows/ci.yml`; add a folder when its task merges.

## Next
schema-seed, then the parallel group {escpos, go-live}.

## Open questions
None.
