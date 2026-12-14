# TableOS handoff (paused 14 Dec 2026)

Work was paused so a new Claude account can carry on. Read this file and PROGRESS.md first.

## Repo and rules
- Repo: `AdityaEvilIncorporated/tableos-fresh`, default branch `main`. Product: TableOS, restaurant POS for India
  (Hono API, PostgreSQL with RLS, SQLite Windows app "hub", React web, Vitest, Playwright, Electron).
- Never push to `main`. Work on a feature branch (`feat/<name>`), open a PR, and the owner merges it (or merge only with the owner's
  go ahead once every CI job is green: unit, acceptance, e2e, hub, Windows).
- Commits use author `AdityaEvilIncorporated <64796505+AdityaEvilIncorporated@users.noreply.github.com>`, with no AI trailers
  (no Co-Authored-By) and no agent files.
- Never weaken locked tests in `tests/acceptance`. Never regenerate the tax golden tests casually.
- Never ask the owner to paste tokens, keys or passwords in chat. No deploys without the owner.
- Keep PROGRESS.md, docs/USER_GUIDE.md and docs/ADMIN_GUIDE.md up to date with each task.
- Keep replies to the owner short and plain.

## Owner's standing decisions (final)
1. Prices are never hard-coded. Level, pack and add-on prices live in the control center price list
   (`/admin/plans`, super admin only) and apply live from a date.
2. Build and test for the biggest restaurants first (Level 5 with every pack, several outlets, many tills and staff, heavy volume),
   then check smaller levels with features switched off. Max features demo: `npm run db:max`.

## Source of truth
- `PROGRESS.md` (state of every task, decisions, questions), `docs/features/prompts.md` (the next steps, in order),
  `docs/features/roadmap-waves.md`, `docs/features/feature-switches-spec.md`, `docs/features/feature-registry.json`,
  `docs/features/tax-classes.md`, plus `build-kit/` (spec and architecture) and the locked tests in `tests/acceptance`.

## State at the pause
| Task | Branch | PR | State |
|---|---|---|---|
| Step 0 tidy | | #23 | merged |
| 0.1 Feature registry and entitlements | feat/features-core | #24 | merged |
| 0.2 Features screens, live pricing, max demo | feat/features-screens | #27 | merged |
| 0.3 Hub entitlement snapshot | feat/hub-entitlements | #25 | merged |
| 0.5 Tax-class model | feat/tax-classes | #26 | merged |
| 0.4 Basic level without tables | feat/basic-level | #29 | open. Locally on a fresh DB every suite passed: unit 389/389, acceptance 98/98, e2e 74/74, hub 14/14. GitHub CI not yet confirmed. Next: check CI, fix anything red, then merge. See PROGRESS.md 0.4 |
| 0.6 Signed hub auto-updater | feat/hub-updater | #28 | open; the rollback step of the update drill was being fixed. See PROGRESS.md 0.6 |

After 0.4 and 0.6 are merged, Wave 0 is done. The next step is "4. Sync track: plan, then build" in `docs/features/prompts.md`.

## Migration numbers
- PostgreSQL: 010 control center v2, 011 onboarding/plans, 020–029 multi-outlet, 030–049 database management, 050–059 KDS,
  060–069 feature switches (060–062 core, 063 hub snapshot, 064 counter orders (0.4), 067 hub updater (0.6), 068 free,
  069 live pricing), 070 tax classes. Use 072+ for new work and check `src/db/migrations/pg/` first.
- SQLite (Windows app): 001–006, 010, 011, 050, 060, 070, 071 used. Add every new SQLite file to the list in `src/db/sqlite.test.ts`.
- Every migration from 010 starts with a `-- rollback: ...` line. Never edit a migration once it is on main (checksums).

## Local test setup (cloud container)
- PostgreSQL 16 runs locally (`sudo service postgresql start` if it stopped). Create role `tableos_app` and database `app`;
  env as in `.github/workflows/ci.yml`:
  `NODE_ENV=test TZ=UTC PORT=3000 DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/app ADMIN_DATABASE_URL=(same) APP_DATABASE_URL=postgres://tableos_app:tableos_app@127.0.0.1:5432/app BETTER_AUTH_URL=http://localhost:3000 BETTER_AUTH_SECRET=<any 64 hex> ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`.
- Order, on a freshly recreated database: `npm run db:migrate`, `npm test` (unit), then `npm run build`, `npm run db:seed`,
  start `npm start` by hand, then `npx playwright test -c tests/acceptance`, `npm run test:e2e`, `npm run test:hub`.
  Reruns on a reused database give false failures.
- Only the GitHub REST API (`gh api`) works in the cloud sessions.

## Secrets in use (names only; values are never in the repo or chat)
- `FEATURE_SIGNING_KEY`: Ed25519 seed (64 hex) that signs Windows app feature snapshots; Secret Manager
  `tableos-feature-signing-key`, made by `go-live`. Tests use a dev key.
- `UPDATE_SIGNING_KEY`: GitHub Actions secret for signing Windows app updates (0.6). The owner set it on 14 Dec 2026.
- Others are listed in `docs/DEPLOY.md`.

## Project memory (copy of tableos-build-conventions.md, 14 Dec 2026)
- Repo in use: AdityaEvilIncorporated/tableos-fresh (main). Feature branches feat/v2-<name>; merge when unit, acceptance, e2e, hub and CI are green.
- PG migration number ranges per thread: 010 control center v2, 020–029 multi-outlet (020_multi_outlet.sql), 030–049 database management, 011 onboarding/plans, 050–059 KDS (sqlite 050_kds.sql). Every file from 010 needs a `-- rollback: ...` first line; never edit a migration once on main (checksums).
- Commits: author AdityaEvilIncorporated <64796505+AdityaEvilIncorporated@users.noreply.github.com>, no AI trailers. Force-push is blocked by auto mode.
- Local tests in the cloud container: PostgreSQL 16 is running; create role tableos_app and db `app`, env as in .github/workflows/ci.yml. Recreate the db before a full run (reruns on a reused db cause false failures in admin-v2 and shifts tests).
- KDS merged via PR #15 (13 Dec 2026). New staff role 'kitchen' (perm kds.use only); stations by code in kitchen_stations, menu_categories.station; KOT split per station. SQLite migrations that rebuild a table use header `-- sqlite: foreign_keys off`. src/db/sqlite.test.ts lists every SQLite migration file: add yours there.
- Database management Part C merged (PRs #11, #14, #17, 13 Dec 2026): migrations 030–034, SQLite 006. Ops CLI `npm run db:backup -- <nightly|export|verify|integrity|retention|hubs|drill>`, `npm run db:restore`, `db:seed-load` + `load:run`. Runbook docs/DB_RUNBOOK.md. Unit tests that need demo admin must call seed() themselves (file order changes).
- Fast onboarding Part B: PRs #13, #16 (plans), #18 (menu import), #19 (bulk setup), #20 (owner wizard /setup, TEST- training bills with fy '0000', go-live gate), #21 (onboarding board, welcome kit, first-week care). Usage meter and stuck alerts run only in production (or USAGE_METER=on / ONBOARDING_ALERTS=on) so test data stays still. Agent playbook: docs/ONBOARDING_PLAYBOOK.md.
- Multi-outlet design (merged via PR #12): chain menu rows have outlet_id NULL + menu_item_overrides; hub gets chain rows rewritten as its own outlet's.
- Feature switches 0.1 (PR #24, feat/features-core): migrations 060–062 used, SQLite 060. Restaurants with no level_id get every built feature (keeps tests unchanged); hub allows all until 0.3 snapshot. Guards: requireFeature/assertFeature in src/api/middleware/features.ts; src/api/features.test.ts fails if a guard lacks a switch-off case. Registry data src/shared/feature-data.ts must match the JSON.
- Feature switches track (Wave 0, docs/features/): PG migrations 060–069. Docs-vs-code conflicts and the readings Wave 0 follows are in PROGRESS.md "Questions" (added by tidy PR #23, 13 Dec 2026); registry JSON lacks offline/when_off fields and business_type_adds uses cafe_pack/bar_pack (mean packs cafe/bar).
- Hub snapshot 0.3 (PR #25, feat/hub-entitlements): PG migration 063 (069 belongs to features screens). FEATURE_SIGNING_KEY is an Ed25519 seed (not HMAC), dev fallback key outside production. Hub state lives in hub_meta keys entitlements*/clock_high_water; HubContext.features(now). Local Playwright: export PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers.
- Tax classes 0.5 (PR #26, feat/tax-classes): PG + SQLite migration 070. Engine src/core/tax.ts; NULL tax_class = GST at gst_rate. Golden tests (src/core/tax-golden.test.ts, src/api/tax-golden.test.ts) must never be regenerated casually. VAT/_incl classes refused by menu API until Wave 4. Tests that bill under a test clock must use a date after today when they add packs/levels (addons start at real now). Design: docs/features/tax-classes.md.
- Features screens 0.2 (PR #27, feat/features-screens): PG migration 069 (live pricing in src/services/pricing.ts). Max features demo `npm run db:max` (Grand Pavilion GPA/GPB/GPC, owner@grandpavilion.test / grand-owner-pass, PIN 5555); tests use seedMax()/resetMaxFeatures(). Run acceptance against a server started by hand (`npm start`) on a fresh db.
- Hub updater 0.6 (PR #28, feat/hub-updater): PG migration 067 (068 free). Scripts live in tools/updates/ (tools/release/ is gitignored by `release/`). Release needs secret UPDATE_SIGNING_KEY (owner action). Windows job runs tools/updates/update-drill.ps1. Owner added the secret 14 Dec. Paused at handover 14 Dec: PR #28 open, rollback step of the drill was being fixed (see PROGRESS.md 0.6). Project rule: owner merges PRs to main.
- Basic level 0.4 (feat/basic-level): PG 064, SQLite 071. Orders without a table sit on hidden counter slots (tables.kind='counter', 60 per outlet, deterministic ids from src/shared/counter.ts, made lazily); orders.order_no per outlet+business day, shown "#N" (src/shared/place.ts). Queries that list or count tables must filter kind='table'. Routes /api/counter-orders; web /orders.
- Owner decisions (13 Dec 2026): level and pack prices are admin-editable settings that apply live (no hardcoded prices). First customers are full-feature (max level) restaurants, so build and test for level 5 plus every pack, not a minimal level.

## How to restart in a new account
1. Sign in to claude.ai with the new account and open Claude Code on the web.
2. Connect GitHub for that account (claude.ai/connect-github), signing in as AdityaEvilIncorporated, and make sure the
   Claude GitHub app is installed on `AdityaEvilIncorporated/tableos-fresh` (github.com/apps/claude, Configure, add the repo).
3. Create a new project and add the repo `AdityaEvilIncorporated/tableos-fresh` to it. Pick an environment with network
   access so npm and Playwright work.
4. Open the project settings and paste the project instructions below.
5. In the project chat, send the first message below.

### Project instructions (paste as is)
```
You are HQ for building TableOS (restaurant POS for India), repo AdityaEvilIncorporated/tableos-fresh, default branch main. Owner: Aditya.

Source of truth: docs/HANDOFF.md, PROGRESS.md, docs/features/prompts.md, docs/features/*.md, build-kit/, and the locked tests in tests/acceptance (never weaken assertions).

How to act:
- Do the work yourself when it fits one thread: code, test locally (see docs/HANDOFF.md), push to a feature branch feat/<name>, open a PR.
- For parallel groups in docs/features/prompts.md, start one thread per group, each told its tasks, branch, migration numbers and to update PROGRESS.md.
- Never push to main; main changes only via a PR. Merge only when every CI job is green and I have allowed it.
- Commits: author AdityaEvilIncorporated <64796505+AdityaEvilIncorporated@users.noreply.github.com>, no AI trailers, no agent files.
- Prices are never hard-coded: they live in the control center price list, edited live by super admin.
- Build and test for the biggest restaurants first (Level 5 with every pack), then smaller levels with features off.
- Track progress from GitHub (branches, PRs, PROGRESS.md, CI). On "status", reply with a short table: task, branch, tests passing, blocker.
- Never ask me to paste tokens or passwords in chat.
- Keep replies short and plain; save usage: use smaller models for routine work.
- Save lasting facts to project memory (start from the "Project memory" section of docs/HANDOFF.md).
```

### First message (paste as is)
```
Read docs/HANDOFF.md and PROGRESS.md. First finish the open PRs: #29 (0.4 Basic level without tables) and #28 (0.6 hub auto-updater): check CI, fix anything red, and tell me when they are green so I can merge. Then run the next step from docs/features/prompts.md (step 4, Sync track).
```
