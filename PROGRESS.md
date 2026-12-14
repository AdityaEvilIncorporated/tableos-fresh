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
| orders-kot | feat/orders-kot | merged | unit 79, acceptance 63, e2e 15 | Order screen (menu, variants/add-ons dialog, notes, qty), KOTs numbered per IST business date, cancel tickets with reason, move/merge, billed-table lock, suspended-restaurant block on new orders, offline banner. |
| print-jobs | feat/print-jobs | merged | unit 98, acceptance 82, e2e 20 | Print jobs for KOTs, cancel tickets, bills and test prints; virtual and network settings (network fails at once in the cloud), preview, retry, reprint, raw ESC/POS download, `/prints` and `/settings/printer` screens. |
| shifts-reports | feat/shifts-reports | merged | unit 101, acceptance 87, e2e 21 | One open cash shift per outlet with expected/counted/difference, daily sales, top items, payment mix and tax totals over a date range, `/shift` and `/reports` screens. |
| hub | feat/hub | merged | unit 108, acceptance 87, e2e 21, hub 13 | Outlet hub over SQLite (`src/hub`): connect and restore from the cloud, offline order to KOT to bill to payment to shift, phone pairing, network printing over TCP, WAL with full fsync, backups, push/pull sync with change ids, replacement PC; cloud side `/api/hub/*`, `/api/sync/*` and view-only browser POS. |
| hub-sync | feat/hub-sync | merged | unit 111, acceptance 87, e2e 21, hub 13, Windows job | Electron shell (`src/desktop/main.ts`) with the first-run screen (server address, owner sign-in, Connect this PC / Restore this outlet), backups screen, `TableOS-Setup-0.1.0.exe` built by electron-builder on windows-latest (`.github/workflows/windows.yml`), offline hub tests that also run on Windows. Sync, backups and replacement landed with the hub branch. |
| gap-check | feat/gap-check | merged | unit 111, acceptance 87, e2e 26, hub 14, Windows job with hub tests | Brief checked line by line; see Gaps below. |
| advanced-features | feat/advanced-features | merged | unit 123, acceptance 87, e2e 30, hub 14, Windows job | Activity log (`/activity`, `GET /api/activity`), out-of-stock alerts on Tables (`GET /api/stock/alerts`), owner day summary on Reports (`GET /api/reports/summary`) emailed at shift close when `SMTP_URL` is set, email outbox sender (nodemailer), safe retries with `Idempotency-Key`, role table on Staff. See Advanced features below. |
| billing-payments | feat/billing-payments | merged | unit 89, acceptance 70, e2e 17 | GST bills (`src/core/gst.ts`), invoice numbers per outlet and FY under concurrency, discounts with approver PIN, cash/card/UPI payments with change and split, voids, refunds, approvals log, bill screen with 80 mm preview. |
| qr-ordering | feat/qr-ordering | merged | unit 94, acceptance 76, e2e 19 | Public menu and order API by table code, till heartbeat, staff accept/reject queue with nav badge, owner QR downloads (SVG/PNG), customer page at `/order/:code` built for 360 px. |
| hardening | feat/hardening | merged | unit 134, acceptance 87, e2e 38, hub 14, Windows job | Security headers and CSP, request size limits, limits on wrong admin codes, approval PINs, Windows-app connect, hub pairing and QR orders; RLS, app-role and secret-scan tests; axe WCAG AA checks on every screen and dialog at 360 px and desktop; loading, empty and error states; design fixes (waiter send bar, phone labels, F1/F3/F5/F6, Tables subtitle). See Hardening below. |
| testing | feat/testing | merged (PR #3) | unit 151, acceptance 87, e2e 39, hub 14, Windows job with full flow and installer install/uninstall | Full flow QR order → KOT → GST bill → payment → receipt → shift close → owner report as unit, API and browser tests. See Testing below. |
| demo-docs | feat/demo-docs | merged (PR #4) | unit 153, acceptance 87, e2e 39, hub 14 | `npm run db:demo` (Spice Route Kitchen with a week of trade), docs/DEMO.md, USER_GUIDE.md, ADMIN_GUIDE.md, DEPLOY.md. go-live update now keeps SMTP_URL and MAIL_FROM. See Demo data and docs below. |
| release | claude/project-thread-lgj9tk | merged (PRs #5, #8), released v1.0.0 (13 Dec 2026) | unit 153, acceptance 87, e2e 39, hub 14, Windows job and Release dry run green on PR #5 | docs/LAUNCH_SUMMARY.md, release notes `docs/releases/v1.0.0.md`, `.github/workflows/release.yml` (Actions > Release > Run workflow on main publishes v1.0.0 with the installer and source zip). Tagged v1.0.0. See Release below. |
| plan-onboarding-db | feat/onboarding-db-plan | merged | docs only (CI green) | docs/onboarding-plan.md (fast onboarding, also covers phase 2 items 3 and 4 where they touch onboarding) and docs/database-plan.md (tenancy, provisioning, migrations, backups, restore, tenant data tools, sync health, DR). Build order for Part B and Part C is in section 15 of each. |

## Phase 2 (v2)
Spec: `docs/v2-spec.md`. Items 3 (onboarding v2) and 4 (plans) are built with the fast-onboarding track (Part B), not twice.

| # | Item | Branch | Status | Tests | Notes / blockers |
|---|---|---|---|---|---|
| 0 | v2 spec | feat/v2-spec | merged (PR #6) | docs only | `docs/v2-spec.md` |
| 1 | Control center v2 | feat/v2-control-center | merged (PR #9) | unit 165, acceptance 92, e2e 44, hub 14 | Health dashboard, search/filter/sort, bulk suspend/reactivate, detail page, notes, read-only view as owner, admin roles, admin audit log. See Control center v2 below. |
| 2 | Multi-outlet | feat/v2-multi-outlet | merged (PR #12) | unit 179, acceptance 92, e2e 47, hub 14, Windows job + multi-outlet hub test | Chain menu with outlet prices, outlet switcher, owner dashboard, reports and compare across outlets, copy and share menus, Add outlet, owners with several restaurants. See Multi-outlet below. |
| 3 | Onboarding v2 | (onboarding track Part B) | merged (PRs #13, #18 to #21) | unit 295, acceptance 98, e2e 69, hub 14 | Built with Part B items 1, 2, 5, 6, 8; see Fast onboarding below |
| 4 | Plans and subscriptions | feat/v2-plans | merged (PR #16) | unit 267, acceptance 98, e2e 59, hub 14 | See Plans and subscriptions below |
| 5 | KDS | feat/v2-kds | merged (PR #15) | unit 220, acceptance 96, e2e 53, hub 14, Windows job + KDS hub test | Stations per outlet, one KOT per station, board New/Preparing/Ready/Served with timers, Late, sound, live updates (SSE), kitchen staff role, waiters see Ready, works on the Windows app offline. See KDS below. |
| 6 | Support and usage health | feat/v2-support | superseded by docs/features/roadmap-waves.md | | Now Wave 1 task 1.6 |
| 7 | Extra POS features | feat/v2-pos-extras | superseded by docs/features/roadmap-waves.md | | Spread over Waves 1 to 4 |

## Feature switches (Wave 0, docs/features/roadmap-waves.md)
Spec: `docs/features/feature-switches-spec.md`. Registry seed: `docs/features/feature-registry.json`.

| # | Task | Branch | Status | Tests | Notes |
|---|---|---|---|---|---|
| 0.1 | Feature registry and entitlements | feat/features-core | merged | unit 320, acceptance 98, e2e 69, hub 14 | See below |
| 0.2 | Features screens, live pricing, max features demo | feat/features-screens | merged (PR #27) | unit 349, acceptance 98, e2e 73, hub 14 | See below |
| 0.3 | Hub entitlement snapshot | feat/hub-entitlements | merged | unit 333, acceptance 98, e2e 69, hub 14, Windows job + snapshot tests | See below |
| 0.4 | Basic level without tables | feat/basic-level | in review (PR #29), paused 14 Dec | unit 389, acceptance 98, e2e 74, hub 14 (local) | See below; also skips automatic bill/KOT printing when printed_bill / printed_kitchen_ticket are off |
| 0.5 | Tax-class model | feat/tax-classes | merged (PR #26) | unit 367, acceptance 98, e2e 69, hub 14 | See below; docs/features/tax-classes.md |
| 0.6 | Signed hub auto-updater | feat/hub-updater | in review | unit 402, acceptance 98, e2e 75, hub 14, Windows update drill | See below; signing secret added by the owner 14 Dec 2026 |

### 0.1 (feat/features-core)
- Registry: `src/shared/features.ts` (types, `resolveFeatures`, `isOn`, `explain`, `dependenciesOf`, `dependantsOf`, level and pack presets, `GRANDFATHERED`, `UI_ONLY`) and `src/shared/feature-data.ts` (data). `src/shared/features.test.ts` fails if the data and the JSON disagree. The JSON gained `offline`, `never_block_close` and `when_off`; `business_type_adds` now names packs and features separately; `level` now follows `restaurant_level_keys` (every entry said `outlet`); QR ordering depends on tables (Questions 1 to 3).
- Resolution: kill switch (`feature_off`, "paused by TableOS"), entitlement (`plan_feature`), restaurant/outlet switch (`feature_off`), dependencies (`needs:<key>`). Entitlement = override, else Grandfathered or no level (every built feature), else the level plan's `plan_features`, else usage add-ons and packs (a pack brings what its features need: the Cafe pack brings tables).
- Migrations: PG `060_feature_switches.sql` (plan_features, restaurant_addons, feature_overrides, feature_settings, feature_requests, feature_kill_switches, feature_snapshots, `restaurants.business_type/level_id/feature_version`, RLS: the app role reads its own rows and may add requests only), `061_level_plans.sql` (plans.kind/level, level plans Basic to Automated at price 0, plan_features from `min_level`, legacy limits as `limit_outlets/staff/tills`), `062_grandfathered.sql` (every existing restaurant). SQLite `060_feature_switches.sql` (same restaurant columns).
- Service `src/services/features.ts`: the only writer; every change is audited (`feature.switched`, `feature.override_set`, `feature.override_cleared`, `feature.addon_added`, `feature.addon_ended`, `feature.level_changed`, `feature.kill_switch`) and bumps `restaurants.feature_version`. Switching off is refused with 409 `feature_in_use` while QR orders wait.
- API: `GET /api/features` (till's outlet; on the Windows app from the signed snapshot since 0.3, `source: hub`). Admin: `GET /api/admin/features`, `PUT /api/admin/features/:key/kill` (super), `GET /api/admin/restaurants/:id/features[?outletId=]`, `PUT .../features/switch`, `PATCH .../level`, `POST|DELETE .../features/overrides` (super, reason required; `limit_*` keys take `limitValue`), `POST .../addons`, `DELETE .../addons/:key` (super). `GET /api/admin/plans` lists the legacy plans as before plus `levels`.
- Guards (`requireFeature` / `assertFeature`, `src/api/middleware/features.ts`): move/merge, cancel ticket, order notes, discounts, card payments, refunds, out-of-stock (marking back in stock always works), photo import, KDS board/stream/stations, QR sheet/codes and the public QR menu and order routes, bill and KOT reprint, network printer, opening a shift (closing always works), daily and full reports, waiter/kitchen staff, outlet switching and menu copy/share/compare, connecting a new Windows PC, the emailed day summary. Pending QR orders, KDS ticket moves, voids, payments and hub sync are never refused. `src/api/features.test.ts` checks every guard off and on.
- Limits: `assertWithinLimit` reads through `limitOf` (override, then plan_features, then the plan's column; no plan = unlimited). Same limits and messages for Starter, Growth and Chain; saving a plan keeps its plan_features rows in step.

### 0.2 (feat/features-screens)
- Owner decisions (13 Dec 2026, final): (1) prices are never hard-coded: a live price list in the control center, super admin only; (2) build and test for the biggest restaurants first (Level 5, every pack, several outlets, many tills and staff, heavy volume), then check smaller levels with features off. Nothing is tuned for the first five customers.
- Live pricing (`src/services/pricing.ts`, migration `069_feature_prices.sql`): `price_list` (every level, pack, usage add-on and legacy plan: monthly price, usage rate, monthly cap, effective date, reason, who), `restaurant_prices` (locked = list price on the day the restaurant started the item; custom = super admin override with a reason; list = moved to the list price), `invoice_lines`, `billing_adjustments` (pro rata charges waiting for the next invoice). Prices start at 0 (legacy plans keep their current price). A list change applies to new restaurants from its date; with "move existing" each holder moves at its next billing cycle (custom prices are kept). Invoices bill each month at the price in effect on that month's first day and are never edited afterwards. Adding a pack or upgrading a level mid-cycle charges monthly / 30 x days to the next cycle; removals end at the next cycle (or now, on request). The hub never bills.
- API: `GET|PUT /api/admin/prices` (PUT super only), `GET|POST /api/admin/restaurants/:id/prices` (custom price or back to list; super only), `GET .../invoices/preview?months=`, `GET .../features/preview?level=&businessType=`, `GET /api/admin/feature-requests`, `POST /api/admin/feature-requests/:id` (quote, approve with who and how, switch_on, decline with a note; agents read only), owner `GET|POST /api/features/requests` (cloud only). Create takes `level`, `businessType` and `packs`; the template sets the business type.
- Screens: price list on Plans (change with date and reason, scheduled changes, history), Features and Prices cards on the restaurant page (level and business type with a preview, packs, switches per module with the reason when off, overrides, custom price, invoice preview, price history), `/admin/features` (pause a feature everywhere), `/admin/feature-requests`, owner `/features` (what is on, Ask), create form level and packs. POS hides QR orders, Kitchen, Shift, Reports and owner reports/compare when off and shows "Not switched on" with the reason on those pages; the setup wizard drops the printer and Windows app steps when their features are off.
- Max features demo (`src/db/max-demo.ts`, `npm run db:max -- --days 7 --bills 120`): Grand Pavilion, outlets GPA, GPB, GPC, Level 5 with Cafe, Outlet and Bar packs plus every optional built feature, 27 staff and 8 tills per outlet, 40 tables, four kitchen stations, heavy trade. Owner `owner@grandpavilion.test` / `grand-owner-pass`, PIN 5555. `src/db/max-demo.test.ts` runs a full day at Level 5 (KOT split to four stations, KDS, QR order, bills, payments, reports, owner view) and the same day at Level 1 (bigger features refuse with plain reasons; order, bill, payment and daily sales still work), then puts it back. The level 1 day without tables is task 0.4.
- tests/e2e/prints.spec.ts: the newest print job opens by itself, so the test opens the preview only when it is closed (it failed in the early morning IST on main too).

### 0.3 (feat/hub-entitlements)
- Signing: `src/core/feature-signing.ts`. `FEATURE_SIGNING_KEY` (64 hex) is the seed of an Ed25519 key, not an HMAC key: the Windows app only holds the public half, so a PC can check a snapshot but never make one (safer reading of spec section 5). Dev and test use a fixed dev key; production refuses to start without it. go-live generates Secret Manager `tableos-feature-signing-key` and passes it to the service; docs/DEPLOY.md lists it. Rotating it is safe (each snapshot carries its public key; PCs take the new one at the next sync).
- Cloud: `src/services/entitlements.ts` signs a snapshot per Windows app (resolved features, kill switches, level, packs, plan state, limits, cloud issue time, expiry `FEATURE_SNAPSHOT_DAYS`, default 14). Sent with Connect, Restore, `GET /api/hub/snapshot` and every `GET /api/sync/pull`; re-signed only when something changed or it is over an hour old. Kept in `feature_snapshots` (last 50 per PC, exact signed text). Migration `063_hub_entitlements.sql` (terminal_id, key_id, payload_text). No prices in the snapshot: the PC never bills subscriptions.
- Hub: `src/hub/entitlements.ts` + `src/shared/entitlements.ts`. Stored in hub_meta (backups carry it), checked on every feature check. Expiry runs on the cloud's timeline (time since arrival against the time granted), with a persisted clock high-water mark, so a PC clock hours off does not matter and winding it back does not extend it. Expired, missing after one was seen, edited or for another outlet: Basic level (never more than the last snapshot allowed; kill switches kept), banner `Reconnect to the internet to renew your features…`; 3 days or less left: warning banner. A PC that never had a snapshot (connected before 0.3) keeps every built feature until its first sync. `needs_internet` features are off on the PC only while it is offline (reason `needs_internet`), so QR ordering keeps working on an online hub (reading of spec section 5).
- New reasons `needs_internet`, `offline_expired` in `src/shared/features.ts` with plain messages. `GET /api/features` on the PC adds `snapshot` and `banner`; `/api/hub/status` adds `features`. POS shows the banner on the Windows app (`HubFeaturesBanner` in src/web/router.tsx).
- Never refused at sync: rows the PC accepted offline that used a feature now off (discount, card payment, refund, shift, order note, cancel ticket) are applied and noted once per feature per batch as `feature.applied_after_off` in the outlet's activity log.
- Tests: `src/shared/entitlements.test.ts` (signing, tamper, wrong key, production key check, expiry, skew, high water, Basic fallback, legacy, needs-internet), `src/hub/hub-entitlements-offline.test.ts` (no PostgreSQL, also on Windows: Automated level with every pack honoured offline 14 days with the PC clock 6 hours behind, warning, Basic after expiry with open bills paid, refund and shift close working, new shift refused, clock wound back, restart keeps the high-water mark, edited and wrong-outlet snapshots), `src/hub/hub-entitlements.test.ts` (cloud-connected, in the Windows job: level 5 + cafe/outlet/bar packs, connect needs the Windows app feature, signed snapshot matches `feature_snapshots`, no re-signing when unchanged, switch-off reaches the PC, a discounted card bill made offline syncs after both were switched off and is noted once, restore carries the snapshot, legacy PC until first sync).
- Local run on a fresh PostgreSQL 16 database: typecheck clean, unit 333, acceptance 98, e2e 69, hub 14.

### 0.4 (feat/basic-level)
- Paused 14 Dec 2026 for the account handover (docs/HANDOFF.md): all code and tests are in PR #29 and pass locally on a fresh database. Next: check GitHub CI (Windows job included), fix anything red, then the owner merges.
- Orders without a table (spec section 8): each sits on a hidden counter slot (`tables.kind = 'counter'`, labels `~1`..`~60`, codes `~<outlet id>-n`, never listed with tables, never counted as tables). Slots are made lazily (first counter order, sync snapshot and push) with ids `md5(outletId:counter:n)` as a uuid, so the cloud and an offline Windows app make the same rows. 60 open orders per outlet at most (`counter_full`).
- `orders.order_no`: the outlet's next number for the business date (max + 1 under the outlet lock), unique per outlet and day, never reused that day; a paid order frees its slot. Shown as `#N` (`PLACE_SQL`, `placeOf` in `src/shared/place.ts`): "ORDER #N" on the KOT, "Order #N" on the bill, KDS, messages and reports. Tokens (Counter level) will reuse the number later.
- Migrations: PG `064_counter_orders.sql`, SQLite `071_counter_orders.sql` (`tables.kind`, `orders.order_no` + unique index).
- API: `GET|POST /api/counter-orders`, `POST /api/counter-orders/:tableId/cancel` (empty orders only); items, send, bill and payments use the slot id on the usual table routes. Counter orders never move or merge (409 `counter_order`). With `tables_move_and_merge` off a new order at a real table is refused (`plan_feature`); an open one can still be finished. Counter orders work at every level (takeaway).
- Printing: send, bill issue and QR accept print only when `printed_kitchen_ticket` / `printed_bill` are on (reprint stays guarded as before). The setup training bill still makes its preview.
- POS: `/orders` (New order, open and paid today), nav shows Orders always and hides Tables when tables are off; `/tables` sends to `/orders` then. Order screen shows "Order #N", hides move/merge, offers "Cancel empty order". Setup wizard drops the tables step and go-live check when tables are off; the training bill then goes on a counter slot (removed at go-live, so the first real order is #1).
- Tests: `src/api/counter-orders.test.ts` (numbers, KOT and bill text, list, slot reuse, move/merge refused, 60-slot limit, Level 1 with printing off), `src/hub/hub-basic-level.test.ts` (offline Windows app, signed Level 1 snapshot: Features reasons, shift/KDS/table orders refused, orders #1 to #4, no prints, day totals), `src/hub/hub.test.ts` (counter order made on the PC syncs with its number and slot), `tests/e2e/basic-level.spec.ts` (Level 1 day in the browser at 360 px: setup without tables, go live, orders by number, cash and UPI, cancel, no prints, Features reasons, axe). Level 1 checks in tax-classes and max-demo tests now bill through counter orders.

### 0.5 (feat/tax-classes)
- Engine `src/core/tax.ts`: classes `gst_0/5/12/18`, `exempt`, and (possible, not offered yet) `gst_<rate>_incl`, `vat_<bp>`, `vat_<bp>_incl`; GST regime `regular` / `composition` / `unregistered`. `computeBill` (src/core/gst.ts) runs through it unchanged. Design: docs/features/tax-classes.md.
- Golden tests recorded from the GST-only code before the change: `src/core/tax-golden.test.ts`, `src/api/tax-golden.test.ts` (bills, invoice numbers, receipts byte for byte, reports).
- Migrations: PG and SQLite `070_tax_classes.sql` (restaurants.tax_regime, tax_class on menu_items / order_items / bill_lines, bills.tax_regime, vat_paise). NULL class = GST at gst_rate; existing restaurants stay regular.
- Setting: setup wizard (Not registered / Composition scheme) and `GET|PUT /api/admin/restaurants/:id/tax` (super admin, reason, audited). No control-center screen yet.
- Tested on a level 5 bar with every pack, two outlets and four tills billing at once, then level 1; hub offline (also on Windows) and hub-to-cloud sync.
- Ops: invoice counter checks in backups and integrity now skip setup-wizard TEST- bills (they made nightly backups red for a restaurant that printed its training bill before go-live).

### 0.6 (feat/hub-updater)
- electron-updater (GitHub Releases; `build.publish` in package.json) checks a few minutes after start and every 4 hours, downloads in the background (`src/desktop/updater.ts`). Nothing installs unless: the installer's Ed25519 signature checks out (`<installer>.sig`, made by `tools/updates/sign-update.ts` with secret `UPDATE_SIGNING_KEY`; the build carries the public half in `dist/desktop/config.json`; `src/core/update-signing.ts`); the staged rollout covers the restaurant; the outlet is quiet (`src/hub/updates.ts`: no open shift, no queued print jobs or failed ones from the last 12 hours, no open orders or bills, no billing for 15 minutes); a signed copy of the running version's installer is on disk.
- Staged rollout in the feature system: PG migration `067_hub_updates.sql` (`hub_update_rollouts` per version: percent 0 to 100, paused; `hub_update_rings` per restaurant: early or hold; both admin only). `src/services/hub-updates.ts` works out `updates.upTo` (newest version allowed; stable hash bucket per restaurant and version) and it travels in the signed entitlement snapshot. Admin: `GET /api/admin/hub-updates`, `PUT|DELETE /api/admin/hub-updates/:version`, `PUT /api/admin/restaurants/:id/update-ring` (super admins, audited `hub_update.*`); screen `/admin/updates` (Control center > App updates) with Windows apps per version from `hub_status` (the app now reports its own version).
- Rollback (`src/desktop/update-state.ts`, `updates/state.json` in the app's user data): before installing, the app stops the hub (closing backup) and copies `tableos.db`. A new version that throws at start, or starts 3 times without staying up 2 minutes, puts the data copy back and runs the previous installer silently; that version is never offered on the PC again. An installer that leaves the old version in place twice is skipped too.
- Screens on the Windows app: `Updates` (`/settings/updates`: version, stage, what it waits for, `Check now`, rollback notice, past notes) and `What's new` (`/whats-new`, opened once after an update). Hub API `GET /api/hub/update`, `POST /api/hub/update/check` and `/notes-seen` (billing PC only). Release notes come from `docs/releases/<tag>.md` via `latest.yml`.
- Release workflow: bakes the public key, signs the installer, uploads `latest.yml`, `.sig` and `.blockmap`. Without the secret it still builds but warns that the app will not update itself.
- Windows CI: `tools/updates/update-drill.ps1` builds 0.1.0, 0.1.1 and 0.1.2 (made to fail at start) against a local feed (`tools/updates/feed-server.mjs`): 0.1.0 updates to 0.1.1, a wrongly signed 0.1.2 is refused, the rightly signed 0.1.2 installs, fails and rolls back to 0.1.1. Plus `src/hub/hub-updates.test.ts` (offline, max features snapshot) and `src/api/hub-updates.test.ts` (Grand Pavilion).
- Apps from v1.0.0 and earlier have no updater: they need one manual install of the first release with it.
- **Paused 14 Dec 2026 (account handover).** Everything is pushed on `feat/hub-updater` (PR #28). All CI is green on it, the Windows update drill included (update 0.1.0 to 0.1.1, wrongly signed build refused, broken 0.1.2 rolled back to 0.1.1; the rollback needed a 10 s wait for the new installer to finish, commit 29f420f). Next: the owner merges PR #28, then mark 0.6 merged in the table above.

## Fast onboarding (Part B)
Plan: docs/onboarding-plan.md (section 15 build order). Also delivers phase 2 items 3 and 4.

| # | Piece | Branch | Status | Tests | Notes |
|---|---|---|---|---|---|
| B1+B2 | One-click create, drafts, invite QR/WhatsApp, templates | feat/v2-onboarding-create | merged (PR #13) | unit 208, acceptance 96, e2e 50, hub 14 | See below |
| 4 | Plans and subscriptions | feat/v2-plans | merged (PR #16) | unit 267, acceptance 98, e2e 59, hub 14 | See below |
| B3 | Fast menu import | feat/v2-menu-import | merged (PR #18) | unit 278, acceptance 98, e2e 62, hub 14 | See below |
| B4 | Bulk setup | feat/v2-bulk-setup | merged (PR #19) | unit 284, acceptance 98, e2e 64, hub 14 | See below |
| B5+B7 | Owner wizard, training mode, go-live gate, readiness page | feat/v2-owner-wizard | merged (PR #20) | unit 289, acceptance 98, e2e 67, hub 14 | See below |
| B6+B8+B9 | Onboarding board, welcome kit, first-week care | feat/v2-onboarding-board | merged (PR #21) | unit 295, acceptance 98, e2e 69, hub 14 | See below |

### B3 (feat/v2-menu-import)
- Menu → Fast import: a file with any columns (CSV or .xlsx, first sheet), cells pasted from a spreadsheet, a typed food-app style list, or a photo or PDF. All end on one review screen ("Check the menu") with inline fixes; saving sends the rows through the existing all-or-nothing import.
- Checks: duplicate item in a category, price 0 or above ₹1,00,000, price 10× the category median (amber), GST missing (filled from the category's usual rate, amber), GST not 0/5/12/18, variant without a price, add-on format.
- Photo/PDF: read with the Claude API only when ANTHROPIC_API_KEY is set on the server (no key in the repo); otherwise the option says "Photo import is not set up on this server. Paste or upload a file instead." Fixed banner on the review screen; Save is disabled until "I checked every row" is ticked, and the server refuses photo rows without it. 20 photos an hour per restaurant.
- Sample CSV and Excel downloads. Column matches are remembered per device for files with the same header.

### B1 and B2 (feat/v2-onboarding-create)
- Migration `011_onboarding_plans.sql` (rollback notes at the top): drafts (`restaurants.status = 'draft'`), optional GSTIN/FSSAI until go-live, owner name/phone/email and charges on `restaurants`, `invitations.token_enc` (so an invite can be sent again unchanged), `agent` admin role, `is_test` on orders and bills (training mode), `onboarding_templates`, `plans` (Starter 1/10/2, Growth 3/40/8, Chain unlimited), and under RLS: `onboarding`, `subscriptions`, `usage_snapshots`, `invoices`, `payment_records`. Hub SQLite `010_onboarding.sql` adds the same columns.
- `POST /api/admin/restaurants` is now the one-click create: name, contact person, mobile and/or email, city, address, GSTIN and FSSAI (optional), branch, outlet code (suggested when empty), plan, template, `draft`. It creates restaurant, outlet, subscription (trial clock starts at go-live), onboarding row, the template's menu and tables, and the invite with a QR code (SVG) and a WhatsApp share link. v1 payloads and messages still work.
- Drafts: `PATCH /restaurants/:id/draft`, `POST /restaurants/:id/create`. Invites: `POST /restaurants/:id/invites/resend` (same link) and `/invites` (new link; older unused links stop). Phone-only owners type their email on the invite page.
- Templates: five built in (cafe, dhaba, fine dining, QSR/counter, bar); `/admin/templates` screen; super admins add and edit (each save is a new version, restaurants keep the version they came from). `GET /api/admin/plans` for the form.
- Roles: super admin and onboarding agent create; support gets the v2 refusal; agents only view as owner on restaurants assigned to them. Seed adds `agent@tableos.test` / `demo-agent-pass`.
- Screens: Add restaurant form (desktop and 360 px), invite card with QR and WhatsApp, Onboarding card on the restaurant page (draft actions, send invite again), Templates screen.
- Tests: `src/api/onboarding-v2.test.ts`, `tests/acceptance/onboarding-v2/create.spec.ts`, `tests/e2e/onboarding-v2.spec.ts` (axe at 360 and 1366 px). Windows job: hub schema change only (columns), covered by the existing hub tests.

### Plans and subscriptions (feat/v2-plans)
- Plans page (/admin/plans): Starter, Growth, Chain with limits and price; super admins edit. Plan card on each restaurant: status, usage against limits, change plan, extend trial, invoices.
- Trial (14 days) starts at go-live; then grace (7 days, banner on the POS), then read only: new orders, bills and QR accepts are refused (403 plan_read_only); viewing, reprints and closing shifts still work. The Windows app gets the state at each sync.
- Limits: tills, staff and outlets checked when adding one (403 plan_limit with a plain message).
- No payment gateway: invoices (TOS/<year>/<number>) and Mark paid record a manual payment through the same function a gateway will call later (payment_records.source).
- Usage snapshot every hour for the usage history.

### B4 Bulk setup (feat/v2-bulk-setup)
- Tables: "Add many tables" takes ranges like `T1-T20, R1-R5` with seats each; all or nothing when a name already exists. "Print all QR codes (PDF)" gives A4 sheets, 12 a page.
- Staff: one line per person ("Ravi - cashier"), up to 50; random PINs shown once with a PIN slip PDF. Staff limit of the plan is checked for the whole batch.
- Copy setup (admin, restaurant page): copy menu, table layout, kitchen stations and printer settings from another restaurant's outlet code. Audited as restaurant.setup_copied.
- PDFs come from a small built-in writer (src/core/pdf.ts); the rupee sign prints as "Rs".

### B5 and B7 Owner wizard, go-live gate, readiness page (feat/v2-owner-wizard)
- `/setup` (owner, browser POS): 8 steps saved in `onboarding.steps`; first save moves the stage to `setup`. A `Setup is not finished` line shows on POS screens until live.
- Training bill: `POST /api/setup/test-bill` bills one or two priced items on a free table as `TEST-000001` (fy `0000`, `is_test`), prints `TEST - NOT A TAX INVOICE`, then closes it (bill status void, order closed) so nothing is owed and no report, shift or summary counts it. Stage `test_bill_done`.
- Go live: refused (409 `not_ready`) until every required gate row passes; deletes the training orders, bills and their print jobs (so the first real bill is 1), sets stage `live` and starts the trial. Audited (`setup.details_saved`, `setup.virtual_printer`, `setup.test_bill`, `setup.went_live`).
- Control center: the restaurant page shows the same Go-live checks until live.
- Readiness page `/setup/ready`: test print with tips, test QR (`/api/setup/qr-test.svg` opens `/qr-ok`), phone to billing PC note (shows `Connected to billing PC` in the Windows app), browser and screen check, installer link (`INSTALLER_URL`) and server address.

### B6, B8, B9 Onboarding board, welcome kit, first-week care (feat/v2-onboarding-board)
- `/admin/onboarding` (every admin; agents act only on their own): one card per restaurant from draft to live (and confirmed in the last 7 days) with agent, stage, time in stage, create to first real bill, blocked reason, last activity; `Stuck` after 24 hours without a stage change, `Draft over 30 days`. Tiles: in onboarding, stuck, median and average create to first bill (last 30), share within 20 minutes, most common blocked step.
- Actions: resend invite, open the restaurant page (view as owner, new link), welcome kit PDF, mark blocked with a reason / unblock (admin audit).
- Stuck alerts: hourly in production (or ONBOARDING_ALERTS=on), one email per stage to the assigned agent when SMTP_URL is set (`onboarding.stuck_alerted_at`).
- Welcome kit PDF (`/api/admin/restaurants/:id/welcome-kit.pdf`): sign-in steps without any password, staff quick guide, table QR cards, support from SUPPORT_PHONE / SUPPORT_EMAIL. The same text is emailed to the owner at go-live when SMTP_URL is set.
- First-week care: 9 checks for day 1, 3 and 7; 6 are worked out from bills, printers, print jobs, staff and shifts, the rest are ticked by an agent (`onboarding.care`, admin audit). All done → `Go-live confirmed` (stage `confirmed`).
- docs/ONBOARDING_PLAYBOOK.md: the agent's playbook (before the visit, the 20-minute day, problems, first week, measuring).

## Control center v2
Built on `feat/v2-control-center` (13 Dec 2026). Spec: docs/v2-spec.md section 1.
- Migration `010_control_center_v2.sql`: `admin_accounts` (super_admin/support, turned off), `admin_audit_log` (no app-role access), `admin_notes` (RLS, no app-role grants), four dashboard indexes. Rollback notes at the top of the file.
- API (`src/api/routes/admin.ts`, services `control-center.ts`, `admin-accounts.ts`, `admin-audit.ts`): `/api/admin/me`; dashboard with health, totals, `q/status/health/sort/dir`; `/overview`; notes; bulk; suspend/reactivate with optional reason; `/view-as` and `/view` (30-minute window per admin and restaurant, read through RLS as that restaurant); `/audit` with filters and `<at>~<id>` paging; `/admins` add, role, turn off/on, new setup link. Every change writes `admin_audit_log`; 60 changes a minute per admin; super-admin-only routes answer 403 `Only super admins can do this. Ask a super admin.`
- Sign-in: a turned-off admin gets 403 `This admin account is turned off. Ask a super admin to turn it on.` and turning off deletes their sessions.
- Screens: `/restaurants` (nav, KPIs, filters in the URL, bulk bar, health columns; 360 px shows select, name with codes/heartbeat/sales, health), `/restaurants/:id` (health, checklist, details, view as owner, outlets, staff, invites, notes, activity, status), `/restaurants/:id/view` (sticky read-only banner), `/admin/admins`, `/admin/audit`.
- Seed: support admin `support@tableos.test` / `demo-support-pass` (same authenticator key); `admin:create --role support`.
- Tests: `src/api/admin-v2.test.ts` (12), `tests/acceptance/control-center-v2/api.spec.ts` (5), `tests/e2e/control-center-v2.spec.ts` (5, with axe at 360 and 1366 px). Docs: ADMIN_GUIDE section 8, seed.md.
- Windows installer job: no change needed (no hub or desktop code changed); it still runs the full browser flow.

## Multi-outlet
Built on `feat/v2-multi-outlet` (13 Dec 2026). Spec: docs/v2-spec.md section 2 (2.1 rules, 2.2 API, 2.3 screens, 2.4 data).
- Migration `020_multi_outlet.sql` (this item uses 020–029; control center v2 has 010, database management 030–049): chain menu rows have `outlet_id NULL`; `menu_item_overrides` (price, GST rate, availability, stock per outlet) with RLS; report indexes. SQLite `005_menu_overrides.sql` (empty table so shared SQL runs on the hub).
- Menu: categories are the outlet's or the chain's; items follow their category. Outlet price, GST rate and "Sell at this outlet" per chain item; stock per outlet. Orders, bills, QR menu, stock alerts and the day summary all read the outlet's view. Customers never see chain prices or overrides.
- Owner across outlets (`/owner`): Today cards (sales, bills, open tables, last heartbeat, printer), Reports (sales, tax per rate and per outlet with the GSTIN, top items, payment mix, one or all outlets), Compare, Menus (copy menu all-or-nothing with skipped items listed; share an outlet's menu as the chain menu).
- Outlet switcher in the POS status bar (owners and managers), PIN of an owner or manager at the new outlet, audit on both outlets; owner sign-in asks which outlet when there are several; the Windows app's first run takes an outlet code.
- Control center: Add outlet on the restaurant page (super admin, admin audit `outlet.added`); the owner's PIN works there at once. Add restaurant can give an existing owner another restaurant ("Owner already uses TableOS"); their invite asks for their current password and a PIN.
- Tests: `src/api/multi-outlet.test.ts` (13: admin add outlet and roles, PIN isolation per outlet, chain/outlet names, override prices on bills, hidden items, stock per outlet, role refusals on every new route, switch outlet, copy menu, compare and chain report figures, RLS across two restaurants of one owner, share menu, rate limit), `src/hub/multi-outlet-hub.test.ts` (Windows app at the second outlet: outlet code, override prices offline, stock sync to that outlet only, price and availability changes reach the hub; also in the Windows job), `tests/e2e/multi-outlet.spec.ts` (control center Add outlet, Choose outlet, chain category and outlet price, owner tabs, switch outlet at 1366 px; owner tabs and switch dialog at 360 px; axe on each; cashiers do not see the owner view).
- Local run on a fresh PostgreSQL 16 database: typecheck clean, unit 179, acceptance 92, e2e 47, hub 14.

## Part C: database management
Plan: `docs/database-plan.md` (build order in section 15). Runbooks: `docs/DB_RUNBOOK.md`, `docs/runbook-migrations.md`, `docs/runbook-restore.md`; `docs/load-test.md`, `docs/data-protection.md`.

| # | Item | Branch | Status | Tests | Notes / blockers |
|---|---|---|---|---|---|
| C1 | Provisioning and migrations | feat/db-c1-migrations | merged (#11) | unit 199, acceptance 92, e2e 47, hub 14 | Pools app 6 / owner 3 with 10 s idle and a start-up budget warning; roles `tableos_admin` (asAdmin, no DDL, insert-only audit) and `tableos_readonly`; runner checksums, `--dry-run`, `--status`, lock/statement timeouts, `-- tableos:no-transaction`, rollback notes; `provision_restaurant()` idempotent on request id (admin create uses it); CI job `migrate-copy` from the last `v*` tag. Migration 030. |
| C2 | Backups | feat/db-c2-backups | merged (#14) | unit 235, acceptance 98, e2e 53, hub 14 | go-live: 30 Cloud SQL backups, PITR 7 days, off-site bucket (daily 35 d, monthly 400 d, final), nightly `tableos-backup` job (export, verify into scratch DB, alerts), final export before teardown. `backup_runs` table, `npm run db:backup`, admin Backups page with alerts. Migration 031. |
| C3 | Restore tools | feat/db-c2-backups | merged (#14) | (same run) | `npm run db:restore` (plan, then `--apply`): whole DB from backup, point in time, one restaurant (merge or replace), switch-over; sync epoch makes hubs resend; `npm run db:restore-drill`. docs/runbook-restore.md. Migration 032, SQLite 006. |
| C4 | Tenant data tools | feat/db-c2-backups | merged (#14) | (same run) | Export zip (CSV + JSON + manifest checksums, GST summary), owner exports too, 5 per hour; import as move or clone; archive, delete (30-day window), restore, permanent removal needs a fresh export and the typed name; audit on each. Migration 033. |
| C5 | Health and performance | feat/db-c5-health | in review | unit 260, acceptance 98, e2e 57, hub 14 | Migration 034 indexes (EXPLAIN tests under the app role); query timeouts (app 15 s, admin 2 min, idle transaction 1 min); data checks per restaurant and nightly (tenant links, orphans, invoice gaps and counters, bill totals, payments); retention job; DB health page; go-live alert policies and `rotate-db-password`. |
| C6 | Hub sync management | feat/db-c5-health | in review | (same run) | `hub_status` reported on each pull (version, queue, oldest unsent, size, last backup); hub list with green/amber/red; Resend 24 h (sync epoch per outlet); `sync_conflicts` (overwrote newer, replaced PC); a replaced PC hands its unsent changes to support, never into the outlet; restore tells the owner when the old PC had unsent changes. |
| C7 | Audit and compliance | feat/db-c5-health | in review | (same run) | Admin audit on every admin data action (exports, downloads, archive, delete, purge, import, resync, conflict resolved, break glass); owner exports in the activity log; owner Data page; retention rules; docs/data-protection.md. |
| C8 | Environments and load test | feat/db-c5-health | in review | (same run) | Staging = second go-live project (docs/DEPLOY.md); `npm run db:seed-load` (50 restaurants, 1,000 tills, 40,000 past orders in 26 s); `npm run load:run`; results in docs/load-test.md (1,807 bills a minute at realistic pace, p99 under 0.6 s, 0 errors). |

## KDS
Built on `feat/v2-kds` (13 Dec 2026). Spec: docs/v2-spec.md section 5.
- Migrations `050_kds.sql` (PostgreSQL; KDS uses 050–059) and SQLite `050_kds.sql`: `kitchen_stations` (RLS, catalog table synced to the hub), `menu_categories.station`, `kitchen_tickets.station/kds_status/preparing_at/ready_at/served_at` (older tickets marked served), staff role `kitchen`. The SQLite file rebuilds `staff` with foreign keys off for that file only (`-- sqlite: foreign_keys off` header in the runner, checked with `foreign_key_check` before commit) and drops the `kitchen_tickets` sync triggers so they are rebuilt with the new columns.
- Send to kitchen makes one KOT per station in station order (`tickets` in the answer, `ticket` is the first); prints show `Station: Bar` when the outlet has more than one station; cancel tickets go to the item's station.
- API (`src/api/routes/kds.ts`, `src/services/kds.ts`): board, SSE stream (checks every second, pings every 15 s, max 20 per outlet), advance/undo with the expected state (stale tap 409), station settings and category station (owner, online; audit `kds.stations_changed`, `menu.category_station`), 120 taps a minute per staff member.
- Screens: `/kds` full screen (station tabs, live state, clock, sound, three columns or a 360 px switch, whole-card tap, Undo, Late chip with `--accent`), `/kds/stations` (owner). Kitchen staff are sent to `/kds` after their PIN; POS nav has **Kitchen** for roles with `kds.use`; order lines show Preparing/Ready/Served.
- Tests: `src/api/kds.test.ts` (10), `src/hub/kds-hub.test.ts` (offline tablet flow and sync; also in the Windows job), `tests/e2e/kds.spec.ts` (3, axe at 1366 and 360 px).
- Onboarding templates now create the template's stations (Kitchen first) when a restaurant is created from a template.
- Local run on a fresh PostgreSQL 16 database after merging main (fast onboarding B1-B2): typecheck clean, unit 220, acceptance 96, e2e 53, hub 14.

## Conventions
- Tests per task: unit tests next to the code (`src/**/*.test.ts`), API acceptance tests in `tests/acceptance/<task>/`, browser tests in `tests/e2e/`.
- Test files resolve repo paths from their own location (`tests/acceptance/paths.ts`), never from the working directory.
- `@playwright/test` is pinned to 1.63.0 so it matches the installed browsers.
- The server listens on `::` (dual stack) and falls back to `0.0.0.0` where IPv6 is off.
- Styles import `build-kit/design/design-tokens.css` and `tableos-base.css` directly; app additions are in `src/web/styles/app.css`.

## Next
v1.0.0 is released from main (https://github.com/AdityaEvilIncorporated/tableos-fresh/releases/tag/v1.0.0) and phase 2 items 1 to 5 are merged. Items 6 and 7 are superseded by `docs/features/roadmap-waves.md`; the next build step is Wave 0 task 0.1 (feature registry and entitlements), prompts in `docs/features/prompts.md`. Owner: deploy with docs/LAUNCH_SUMMARY.md, set `TABLEOS_DEFAULT_SERVER_URL`, rebuild the installer.

Tidy (13 Dec 2026): PR #10 (PROGRESS bookkeeping for control center v2) closed unmerged because it conflicted with main; its one change is included here. No other open PRs.

## Release
- Released 13 Dec 2026 from main `c832702`: `TableOS-Setup-1.0.0.exe`, `tableos-1.0.0-source.zip` and SHA-256 files. Final check on main against a fresh PostgreSQL 16 database before tagging: migrate, seed, unit 153, acceptance 87, browser 39, hub 14 all passed; `db:demo` loaded 93 bills and a second run changed nothing; main CI green on Linux and Windows.
Prepared on `claude/project-thread-lgj9tk` (13 Dec 2026), branched from `feat/demo-docs` (PR #4).
- `docs/LAUNCH_SUMMARY.md`: what is built, test results, known limits, and the owner's exact steps to merge, release, deploy and use.
- `docs/releases/v1.0.0.md`: release notes.
- `.github/workflows/release.yml`: run from Actions on `main` (or push a `v*` tag). Checks the commit is on `main` and the notes exist, builds `TableOS-Setup-<version>.exe` on windows-latest with a silent install and uninstall check, zips the source with `git archive`, adds `.sha256` files and creates the release. On pull requests that change it, it builds both files as artifacts and publishes nothing.
- Docs no longer say "0.1.0" where they mean this release; docs/go-live.md names the installer `TableOS-Setup-<version>.exe`.

## Demo data and docs
Done on `feat/demo-docs` (13 Dec 2026), branched from `feat/testing`.
- `npm run db:demo` (`src/db/demo.ts`, data in `src/db/demo-data.ts`): Spice Route Kitchen, Pune (outlet `SRK`), owner `owner@spiceroute.test`, 4 staff with PINs, 14 tables, 8 categories and 27 items with variants, add-ons, 5 % and 18 % GST and one item out of stock. The first run adds the 7 business days before today through the real services: a shift per day, 10–20 visits a day sent to the kitchen, GST bills paid by cash, card and UPI, discounts, one cancelled item, one void and re-bill, one refund, one day ₹50 short, activity log entries and a test print; today has T3 occupied and F1 billed. Running it again changes nothing.
- Tests (`src/db/demo.test.ts`): second run changes no counts; 7 closed shifts with bills each day and the void, refund, cancel, discount and short count; owner sign-in sees the live tables, reports, day summary and activity log; every setup checklist row is Done; every staff PIN works.
- Docs: `docs/DEMO.md` (what is loaded and a 10-minute walkthrough), `docs/USER_GUIDE.md` (owner setup, PINs, shifts, orders, QR orders, bills, prints, reports, CSV format, Windows app, common messages), `docs/ADMIN_GUIDE.md` (admin account, onboarding, suspend, helping owners, roles, data, server care), `docs/DEPLOY.md` (accounts, every setting and who sets it, where to enter SMTP and the installer server address, deploy steps, known limits). README links them.
- Fix found while writing DEPLOY.md: `go-live update` redeployed the service with `--set-secrets`/`--set-env-vars`, which would have removed a hand-added `SMTP_URL` and `MAIL_FROM` on every update. It now uses `--update-secrets`/`--update-env-vars`. Test in `tools/go-live/cli.test.ts`.

## Testing
Done on `feat/testing` (12–13 Dec 2026), branched from `feat/hardening`.
- Unit (`src/escpos/flow-receipt.test.ts`): one table's visit without a server: mixed 5 % and 18 % GST with CGST/SGST per rate and round-off, the kitchen ticket (lines, note, no prices), the paid receipt's ESC/POS bytes decoding to the same lines with Paid by Cash and change, all within 48 columns, and split payments adding back to the total.
- API (`src/api/full-flow.test.ts`): a brand-new restaurant from the control center through one business day: admin creates it, owner accepts the invite and sets up staff, menu and a table, cashier opens the shift, a guest orders by QR code, the waiter accepts, KOT #1 prints, the cashier bills (exact GST figures, invoice number, printed TAX INVOICE), takes cash with change, reprints the receipt (Paid by Cash, ESC/POS starts with ESC @), the table is free, the shift closes with no difference, and the owner's daily report, tax totals, payment mix, top items, day summary and activity log all match; cashiers and waiters are refused the report.
- Browser (`tests/e2e/full-flow.spec.ts`): the same flow on screen at the Demo Dhaba, guest on a 360 px phone: QR order, accept on QR orders, KOT on Prints, bill dialog and 80 mm preview, cash with change, Paid by Cash on the receipt, Close shift, Reports with day summary, daily sales, tax totals and top items.
- Windows job: now runs the browser full flow against the local cloud server on windows-latest before the hub tests, and after building the installer installs it silently, checks `TableOS.exe`, `app.asar` and the unpacked SQLite module are there, then uninstalls silently and checks it is gone.
- Local run before push: typecheck clean; unit 151 passed; acceptance 87 passed; e2e 39 passed; hub 14 passed.

## Hardening
Done on `feat/hardening` (12–13 Dec 2026).
- Security
  - Every answer carries a Content Security Policy (scripts, styles, fonts and calls only from the same server, no framing, no plugins), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, a Permissions-Policy, and HSTS when `BETTER_AUTH_URL` is https. API answers are `no-store` unless a route says otherwise.
  - Request bodies: at most 2 MB (the 1 MB menu CSV fits), 25 MB for hub sync and connect; larger gets 413 `The request is too large (over 2 MB). Send less data at once, then try again.`
  - Attempt limits: wrong admin authenticator codes (10 per address in 15 minutes); owner password on the Windows app's Connect/Restore now shares the sign-in page's 10-per-email limit (it had none); wrong manager/owner approval PINs (5 per staff member in 15 minutes; they still do not count towards the till lockout); QR customer routes (20 orders per 10 minutes and 300 reads per minute per phone address).
  - Hub pairing limit was keyed by the `X-Forwarded-For` header, which a phone can set to anything, so the 6-digit code could be guessed without limit. It now uses the phone's own socket address plus an outlet-wide cap of 50 wrong codes in 10 minutes, and compares codes in constant time.
  - Tests (`src/api/security.test.ts`): row-level security forced with a `tenant_isolation` policy on every table that has `restaurant_id` (found by querying the catalog, not a fixed list), the app database role cannot read tables without a restaurant (sign-in, invites, email outbox, retry keys), no private keys, cloud keys, tokens or SMTP passwords in tracked files and no `.env` files, the test clock is off when asked, and each limit above.
  - Reviewed and left as they were: sign-up is off; owner/admin cookies are httpOnly and SameSite=Lax (secure on https); PINs and tokens are stored hashed; the test clock is off in production and in the Windows app; every POS route checks the role table; inputs are validated with field messages and length limits.
- Accessibility and 360 px
  - `tests/e2e/hardening.spec.ts` runs axe-core (WCAG 2.1 A and AA) and a sideways-scroll check on every screen at 360 px and 1366 px: sign-in pages, invite and setup links, not found, the QR page (with a cart), all POS screens, the bill screen, the variant, bill and PIN dialogs, and the control center including its form with errors.
  - Fixed: scrollable tables and print previews could not be reached by keyboard; stock buttons' spoken names did not include their visible text; dialog Close buttons were named differently from what they show.
- Error texts: every not-found and conflict message now says what to do next (for example `This bill does not exist. Open the table again to see its current bill.`). Screens show the server's message, or a fallback that ends with what to do; a lost connection reads `Could not reach TableOS. Check the internet connection, then try again.`
- Loading and empty states: a labelled spinner (`Loading tables…`) instead of a flash of the empty state on Tables, Menu, Staff, Prints, QR orders, Reports and Backups; empty states with an icon and the next step; Printer settings no longer hang on `Loading…` when the load fails.
- Design comparison (build-kit/design, screenshots of each mockup against the app)
  - Waiter phone order: the Send to kitchen button becomes a bar at the bottom while there are new items, saying how many (`Send to kitchen (1 new item)`), as in `waiter-order.html`.
  - Phone fields put the label above the input (`Find item` in the mockup).
  - Keyboard shortcuts from DESIGN.md that were missing: F1 Tables, F3 and `/` search the menu, F5 Record payment, F6 discount; shown as `.kbd` on desktop and announced with `aria-keyshortcuts`.
  - Tables shows `<outlet code> · <outlet name> · <name> (<role>)` under the title, as in `pos-tables.html`.
  - Left as built (documented differences): the order screen keeps category chips above the items instead of a 200 px column (the chips wrap and fit 360 px); table cards also show the table code; the shift screen keeps the single Close shift form decided earlier.

## Advanced features
Built on `feat/advanced-features` (12 Dec 2026). Only what fits the spec; the brief's "Later" list is out of scope in the spec (see Decisions).
- Activity log: every bill, payment, void, refund, cancelled or removed sent item, move/merge, QR decision, stock mark, menu/table/staff change, printer change, shift open/close and bill reprint is written to `audit_log` with who did it and a plain sentence; refused actions (403) and PIN lockouts too. PINs are never stored. Owner and manager read it at `/activity` (filter by date and kind). The app database role can add and read entries but not change or delete them. The Windows app writes the same log offline and syncs it to the cloud (insert only).
- Out-of-stock alerts: the Tables screen shows `Out of stock: …` with a link to the menu while any item is out of stock, refreshed every 30 seconds; `GET /api/stock/alerts` says who marked each item and when.
- Owner day summary: Reports shows `Day summary · <weekday>` for a single day: net sales against the same weekday last week, average bill, top seller, discounts, voids, refunds, items cancelled after sending, unpaid bills, cash short/over per shift, rejected QR orders, refused actions and items out of stock. When a shift closes (in the browser POS, or when the Windows app's close syncs) and `SMTP_URL` is set, the summary is emailed to the owner.
- Email: `email_outbox` is now actually sent (nodemailer, `SMTP_URL`, optional `MAIL_FROM`), right after queueing and every minute; each message is tried at most 3 times, 5 minutes apart. This also delivers owner invite emails, which were queued but never sent before.
- Offline resilience: every change from the browser POS, waiter phones and the QR page carries an `Idempotency-Key`; if the answer is lost, the page sends it again (after 0.8 s and 2 s) and the server answers from the first try instead of saving twice. Works on the cloud and on the Windows app.
- Role permissions: the Staff screen shows a table of what each role can do (fixed by the spec's permission table).
- Tests: `src/api/advanced.test.ts`, the offline hub test in `src/hub/hub-offline.test.ts`, `tests/e2e/advanced.spec.ts`.

## Gaps
Found by reading `build-kit/tableos-brief.md` line by line against the code and tests (12 Dec 2026). All fixed on `feat/gap-check`.
- Fixed: the owner had no way to download table QR codes in the browser POS (API only). Tables > Manage tables now has SVG and PNG links per table (hidden in the Windows app, whose address is local). Test: `tests/e2e/qr.spec.ts`.
- Fixed: builds run under `NODE_ENV=test` (CI and the Windows installer job) shipped React's development build, so the QR page loaded about 153 KB of gzipped JavaScript (limit 150 KB) and the till ran slower code. `vite build` now always builds for production (about 90 KB on the QR page). Test: QR page JavaScript under 150 KB gzipped (`tests/e2e/qr.spec.ts`).
- Fixed: journeys 4 (Bill > Cash > Record payment) and 6 (Close shift) had no browser test in the Windows app's own window. Test: `tests/acceptance/hub/ui.spec.ts`.
- Fixed: journey 2 (Menu import ending in `Menu imported`) was only tested through the API and for errors in the browser. Test: `tests/e2e/menu-tables.spec.ts`.
- Fixed: the status bar always said `Printer: Virtual`; it now shows the outlet's mode (`Network 192.168.1.50:9100`). Test: `tests/e2e/prints.spec.ts`.
- Fixed: 360 px check now also covers the waiter order screen and QR orders (`tests/e2e/shell.spec.ts`).
- Fixed: Windows CI had no PostgreSQL, so the hub tests that talk to the cloud server only ran on Linux. The Windows job now starts the runner's preinstalled PostgreSQL, seeds, starts the server and runs `npm run test:hub`.
- Partly open (needs a deployment): the installer's first-run server address is empty until something is live. `go-live` now prints, after `TableOS is live at`, the exact step to set `TABLEOS_DEFAULT_SERVER_URL` and rebuild the installer; docs/go-live.md has the steps. Test: `tools/go-live/cli.test.ts`.
- Left to later threads by plan: full keyboard and contrast audit, every screen at 360 px, design comparison (hardening); end-to-end test across the whole flow to owner report (testing).

## Decisions
Made without asking, per the owner's autonomous-run instruction (12 Dec 2026).
- Build tasks run one after another in a single cloud thread rather than in parallel threads; later tasks depend on earlier code, and this saves usage.
- Owner-only refusals read `Only the owner can <action>.` (spec wording for the menu, applied to tables, staff and printer too).
- Menu item names are unique within a category, not the whole outlet, because the CSV import matches items by category and name.
- Table codes stay reserved after a table is renamed or deleted, so printed QR codes never point at a different table.
- Cancel tickets share the KOT number sequence of the business date; a cancelled sent item links to its cancel ticket (`order_items.cancel_ticket_id`, migration 006).
- An order whose items are all removed or cancelled ends with status `cancelled`, and its table is Free.
- Tapping an item that already has an identical unsent line (same variant, add-ons and note) adds to that line's quantity.
- Owner invites are emailed only when `SMTP_URL` is set; otherwise the admin copies the link (spec fallback).
- A suspended restaurant's owner gets 409 after a correct password and no session is kept; a wrong password still gets 401.
- Offline browser POS: the page content sits in a disabled fieldset, so every button and field is disabled until the connection returns.

- Staff sessions expire 12 hours after sign-in by the real clock, not the business clock that tests can move.
- Discounts of 0 need no approval; a discount above 0 by a cashier needs a manager or owner PIN. Approver PINs do not count towards the till's PIN lockout.
- The reference refund test billed with a cashier on a table the cashier created; tables are owner-only in the spec, so the rewritten test has the owner add the table. Assertions are unchanged.
- The acceptance fixture's `uniq()` used mostly the timestamp, so ten labels made at once could collide; it now uses random characters. Two tills adding the same label at once get the normal 409.
- A voided bill prints `*** VOID ***` under `TAX INVOICE` and keeps its number.
- QR ordering counts as available when any till of the outlet sent a heartbeat in the last 120 seconds. Tills send one every 30 seconds; hub-connected outlets will use the hub's heartbeat instead.
- The public menu leaves out GST rates; customers see names, prices and stock only.
- Web pages are lazy-loaded per route, so the QR page loads about 90 KB gzipped (limit 150 KB).
- Only the owner can download table QR codes, matching who can manage tables.
- The customer page remembers its own orders in local storage so their status survives a reload; nothing personal is stored.
- Prints happen inside the same transaction as the KOT or bill, but a print failure is stored on the job and never rolls back the order or bill.
- Cancel tickets print as their own job type (`cancel`). Voiding a bill does not print anything; the spec only asks for prints on send and bill.
- The reference print test checked a Rs. 263.00 total on a table holding 2 x Paneer Tikka (Rs. 525.00). The rewritten test bills a second table with one Paneer Tikka; the assertions are unchanged.
- Any signed-in staff member can see, retry and reprint jobs; only the owner changes printer settings or runs a test print.
- Shift close is one form: Close shift, counted cash, Confirm. The difference shows live as a warning before Confirm.
- Reports allow at most 366 days per request and list every date in the range, including days without bills.
- Payment mix subtracts refunds per method on the refund's own date, so a range can show a negative method total.
- The hub runs the same services as the cloud: a small adapter translates their PostgreSQL SQL ($n parameters, casts, now(), = ANY, FOR UPDATE) for SQLite, and a per-request context picks the hub's database, so several hubs can run in one process (the tests do).
- Hub writes are serialised through one queue with `BEGIN IMMEDIATE`; printing over the network happens after COMMIT so a slow printer never holds the write lock.
- Change capture uses SQLite triggers into `sync_queue` in the same transaction; rows applied from the cloud are not queued again. The cloud records each change id in `sync_receipts`, so a resent batch changes nothing.
- The hub pulls the whole (small) catalog only when its fingerprint changes, plus pending QR orders, restaurant status and counters. Counters always keep the larger value on both sides.
- The hub's printer settings can be changed on the billing PC (needed to point at the outlet printer); the newer of the hub's and the browser's change wins.
- The billing PC's own window shows tables and menu before anyone enters a PIN; every change still needs a PIN.
- A table can now hold two live orders: after a restore from an older backup, sync brings back a bill taken after that backup next to an order taken since. Table actions use the newest; the older bill stays in Bills to be paid. The unique index was replaced by a plain one.
- Hub acceptance tests take over the DEMO outlet, so they run last (`npm run test:hub`) after a setup step that closes DEMO's open test orders. Seeding releases any test hub from the seeded outlets.
- The Windows job has no PostgreSQL: it runs the unit suite (cloud tests skip) including offline hub tests over SQLite, then builds the installer. The cloud-connected hub tests run on Linux CI.
- No live server exists (nothing is deployed), so the first-run screen's server address is empty unless the repository variable `TABLEOS_DEFAULT_SERVER_URL` is set; the Windows job bakes it into `dist/desktop/config.json`.
- A network print counts as delivered when the printer closes its side after the data, or one quiet second after the data left (printers send no acknowledgement); a printer that stops reading still times out. This also makes the timeout test hold on Windows, where loopback buffers are larger.
- Gap check: QR code downloads sit under Tables > Manage tables (owner only), not on every card, to keep the waiter view uncluttered.
- Gap check: the go-live tool prints the installer step rather than setting the GitHub variable itself, so it never needs a GitHub token.
- The installer is unsigned (no code-signing certificate in the repo); Windows SmartScreen will warn on first run.
- Advanced features: the brief's "Later" list (payment gateway, subscriptions, inventory and recipes, loyalty, multi-outlet reports, sales pipeline, kitchen display, USB/Bluetooth/58 mm printers) is listed as out of scope in spec.md, so none of it was built. Nothing in the brief or spec is marked optional at feature level.
- "Low-stock alerts" without inventory (out of scope) means alerts for items marked out of stock: a banner on Tables for every role, the list in the day summary, and who marked each item from the activity log.
- The activity log is written by one middleware after a change succeeds (outside the change's own transaction), so services stay unchanged; a failed log write is reported in the server log and never fails the till's action.
- Refused actions are logged for 403 permission refusals only (not 401 sign-in prompts), so the owner sees attempts beyond a role, not every expired session.
- The activity log is readable by owner and manager (the `reports.view` permission); no new permission name was added, because the spec fixes the list in `/api/me`.
- Roles stay fixed as in the spec's permission table; the Staff screen explains them instead of making them editable.
- The day summary compares with the same weekday last week, not the day before, because restaurant sales follow the week.
- The day summary email goes out at each shift close (no clock-based schedule), because Cloud Run may pause between requests and the shift close is the owner's natural end of day. Two shifts in a day send two emails; the later one has the full day.
- Repeat requests: keys are scoped to the till cookie (or `public` for the QR page), method and path, and kept 24 hours. Refusals (4xx) are replayed too so a retry never changes the outcome; server errors are not kept so they can be retried. Sign-in, PIN switching, pairing, hub and sync calls are never replayed.
- The stock banner's link reads `Mark items back in stock` (not "Menu"), so the nav's Menu link keeps a unique name.

- Hardening: QR and other public limits are off under `NODE_ENV=test`, because every test request comes from one address; the unit test turns them on for its own app. Sign-in, code, approval-PIN and pairing limits count only failures and stay on in tests.
- Hardening: limits are kept in memory per server instance. Cloud Run may run a few instances, so the real ceiling is a small multiple of each limit; that still stops guessing, and needs no extra service.
- Hardening: on Cloud Run the client address is the last `X-Forwarded-For` entry (added by Google's front end); everywhere else, including the Windows app on the restaurant Wi-Fi, the socket address is used and the header is ignored.
- Hardening: no CSRF token was added. Owner, admin and till cookies are SameSite=Lax and every change is JSON or CSV sent by fetch, so another site cannot send them with the cookies; Better Auth checks the origin on its own routes.
- Hardening: the CSP allows inline style attributes (`style-src 'unsafe-inline'`) because React sets them; scripts stay `'self'` only.
- Hardening: `Send to kitchen (N new items)` counts lines, not portions, so 2 x Paneer Tikka on one line is 1 new item.

- Testing: the browser full flow sends the `X-TableOS-Now` test clock on every request (till and phone) with a random 2025 date, so that day holds only its own bill and report totals can be checked exactly while sharing the Demo Dhaba with other tests.
- Testing: the API full flow builds its own restaurant through the control center (not the seed), so it covers onboarding too and its KOT and invoice numbers start at 1.
- Testing: on Windows the full flow runs before the hub tests, because the hub tests take over the DEMO outlet and make its browser POS view-only.
- Testing: the installer check installs per user into the runner's temp folder and uninstalls again; it does not start the app, because the first-run screen needs a live server address.
- Testing: split payments put the leftover paise on the last part (as built in `splitAmount`); the test checks that rather than an even spread.

- Demo data: the sample restaurant is a separate command (`npm run db:demo`), not part of `npm run db:seed`, so the seed contract the tests rely on (docs/seed.md) stays unchanged and production never gets demo history by accident.
- Demo data: history is made through the same services the API uses (orders, billing, shifts, printing), not raw inserts, so totals, GST, invoice numbers and KOT numbers are exactly what the app would produce. A fixed random seed makes it the same every time, shifted to the day it is loaded.
- Demo data: history is written only when the outlet has no orders yet, so re-running is a no-op; to start over, recreate the database.
- Demo data: activity log entries for the history are written by the seed with the same sentences as the API middleware, since the middleware only runs on HTTP requests.
- Docs: Markdown files in `docs/` (as asked), written for the owner, admins and staff in plain words, with UI labels copied from the code.
- Docs: no owner/admin password reset exists in 0.1.0; it is listed as a known limit in ADMIN_GUIDE and DEPLOY rather than built here (it is not in the spec).
- Docs: custom domains are documented as a manual step and a known limit, because `go-live update` resets the public address to the run.app URL.

- Release: the installer and Windows app get version 1.0.0 at build time (`electron-builder -c.extraMetadata.version`); `package.json` and the server's `/api/version` stay `0.1.0`, because the locked skeleton acceptance test pins `/api/version` to `0.1.0`.
- Release: the release workflow only publishes from commits on `main`, and refuses to overwrite an existing release.
- Release: our own `tableos-<version>-source.zip` (from `git archive`, tracked files only) is attached in addition to GitHub's automatic source archives, with SHA-256 checksums for it and the installer.
- Release: the release installer uses `TABLEOS_DEFAULT_SERVER_URL` if it is set when the workflow runs; nothing is deployed, so it is empty now and owners type the address once.

- v2 spec: onboarding v2 (item 3) and plans (item 4) overlap the fast-onboarding track Part B; the spec lists their requirements as acceptance criteria for Part B so they are built once.
- v2 spec: admin roles are kept in a new `admin_accounts` table rather than a Better Auth user field, so the auth schema stays generated; existing admins become super admins.
- v2 spec: "view as owner" is read-only admin endpoints gated by a logged start (30 min window), with no owner session, so it cannot be used to act as the owner.
- Onboarding plan (13 Dec 2026): the 20-minute target runs from `Create restaurant` to the first real bill, with menu, tables and staff prepared before the visit on a `draft` restaurant; GSTIN and FSSAI move to a go-live gate ("Not registered for GST" is an explicit choice); test bills use a training mode with a `TEST-` series so real invoice numbers start clean; new admin role `agent`; photo/PDF menu extraction only when a server key is set and always needs a human tick; trial starts at go-live.
- Database plan (13 Dec 2026): keep shared Postgres with RLS; first fix pool sizes (4 instances x 15 = 60 can exceed the 50-connection default on db-g1-small); 30 daily backups, 7-day PITR, daily off-site export to a second region, final backup on teardown; restores always go to a new instance first; expand/contract migrations with checksums and dry run; RPO 5 min / RTO 1 h for instance loss.
- Part C, C1 (13 Dec 2026): owner pool is 3, not the plan's 2, because Better Auth sessions use it (4 × 9 = 36 of 50). `asAdmin()` switches to `tableos_admin`; the migration runner re-runs `tableos_ensure_role_access()` after each run so tables from other branches are covered without extra SQL. `TABLEOS_ADMIN_ROLE=off` falls back to the owner role. Migration number ranges: control center 010–019, multi-outlet/onboarding 020–029, database management 030–049. A retried admin create with the same `requestId` returns the first restaurant with a fresh invite link (only the hash of the first link is kept).

- Control center v2: suspend/reactivate keep working without a reason (the v1 one-click flow and its locked tests); a reason is optional there and required for bulk and View as owner.
- Control center v2: health is worked out on every request (no stored score); "errors" are failed prints plus PIN lockouts in 24 h. The usage health score of item 6 will build on this.
- Control center v2: dashboard filtering and sorting run on the server in memory after one query; fine for hundreds of restaurants. Move to SQL paging if the list passes about 2,000.
- Control center v2: support admins may create owner invite links (common support task) but not restaurants.
- Onboarding: v1 restaurants and seeded ones have no `subscriptions` row and are treated as unlimited and active, so plan limits never touch the seed contract or the locked tests.
- Onboarding: the v1 5-row setup checklist stays as is (locked tests read "0 of 5 done"); "First bill" now ignores training-mode test bills. The wizard's go-live checklist is separate.
- Onboarding: GSTIN/FSSAI are optional at create and checked at the go-live gate. A restaurant not registered for GST prints "BILL OF SUPPLY" and no GSTIN line; the hub gets empty text for the missing values (its SQLite columns stay NOT NULL).
- Onboarding: the create button keeps the v1 label "Create" (browser tests depend on it); labels avoid the word "Name" twice (owner is "Contact person", outlet is "Branch or area").
- Onboarding: templates are stored as the CSV import format, so a template menu goes through the same checks and the same all-or-nothing save as an import.
- Testing: e2e `full-flow` reads the 100 newest print jobs, so on a database reused across many local runs it can miss its own ticket (other suites stamp jobs with later test-clock dates). CI uses a fresh database each run; locally, recreate the database before a full run.
- Multi-outlet: an item belongs where its category does (chain or outlet), so outlet-only extras go in an outlet category; this keeps names unique per category and the hub schema unchanged.
- Multi-outlet: variant prices are the same at every outlet; outlet prices apply to items without variants.
- Multi-outlet: the Windows app gets chain rows rewritten as its outlet's own with overrides applied, instead of learning about chains; a hub stock mark on a chain item becomes that outlet's override in the cloud.
- Multi-outlet: an outlet added in the control center shares the first outlet's PIN key so the owner's PIN works there at once (each staff record is still per outlet).
- Multi-outlet: giving an existing owner account a second restaurant needs the admin to tick "Owner already uses TableOS"; without it the v1 "email already exists" refusal stands.
- Multi-outlet: a manager can move a till only with an owner or manager PIN of the target outlet (staff records are not linked across outlets).
- Multi-outlet: the owner menu screen asks for hidden chain items (`/api/menu?all=1`) only when the restaurant has more than one outlet.
- Plans: a restaurant with no subscription row (created before plans) has no limits and never goes read only; changing its plan creates one. Limits count tills seen in the last 30 days, not revoked ones. Agents may change plan or extend trial only before go-live; invoices are for super admin and support; Mark paid is super admin only.
- Database: one PR for C2–C4 (they share the run log, restore code and admin screens).
- Database: `migrate-copy` runs acceptance on a second database without demo data because a locked print test depends on order of data.
- Database: a clone import brings menu and tables only; a move brings everything, staff come inactive without PINs and the owner gets a new invite.
- Database: permanent removal keeps admin audit rows (restaurant id set to null, kept in details) and needs an export made in the last 7 days.
- Database: archived and deleted restaurants are closed to tills, QR and sign-in; the Windows app sees them as suspended.
- Database: C5 to C8 ship in one PR (they share the health page, the hub status table and the docs).
- Database: indexes in 034 are plain CREATE INDEX (tables are small before launch); later ones on big tables use CONCURRENTLY.
- Database: hub health uses business hours 9 am to 11 pm IST for the no-sync alarms, so PCs switched off at night are not red.
- Database: a replaced PC's unsent changes are kept as conflict reports and never applied, because the new PC owns the invoice numbers.
- Database: no archive schema yet; retention only purges operational rows. Bills and orders stay (GST, 8 years); archiving is due when data reaches 2 years (2028).
- Database: `daily_outlet_stats` from the plan is not built yet: the dashboard reads indexed per-restaurant, per-date queries (010). Build it if the dashboard gets slow with many restaurants.
- Database: local backups restore through SQL (pg_restore to a file, then psql) so a newer pg_dump client works with an older server.

- KDS: stations are kept by code (kitchen, bar, ...) and a category stores the code, so a chain category maps to the same station at every outlet; an outlet without saved stations uses Kitchen and Bar (15 minutes).
- KDS: the live board uses Server-Sent Events that re-check the board every second (works the same on the cloud and the hub, and picks up changes synced from a hub); the screen falls back to a 5-second refresh while the stream is down.
- KDS: ticket taps are not written to the activity log (like sends); station settings are. On an outlet with the Windows app, the cloud board is view-only like orders.
- KDS: the role table on Staff keeps its four columns; kitchen staff are explained in a line under it.
- Menu import: .xlsx is read and the sample written by a small built-in reader (src/core/xlsx.ts), no new parsing dependency. Old .xls files are not read; save as .xlsx or CSV. The photo reader uses the official Anthropic SDK (loaded only on the cloud server when a photo is sent) with model claude-opus-5-5 (MENU_EXTRACT_MODEL overrides) and server-side refusal fallback. Column matches are remembered in the browser (per agent's device), not on the server. A list line without a price is a category heading only if it ends with a colon or the next line has a price; otherwise it is an item to price.
- The hourly usage meter runs only in production (or with USAGE_METER=on): on a test server it wrote rows while the seed idempotency test compared row counts.
- Setup wizard: the wizard's Tax step explains GST and does not offer service charge or packaging charge, because bills do not add them yet (the columns from 011 stay unused). Add both to bills (cloud and Windows app) before offering them.
- Setup wizard: the training bill is made in one step on a free table (not typed through the order screen), is numbered from a separate TEST- series stored with year 0000, and is closed as void at once; go-live deletes it as the admin role (bills are append-only to the app role). Only the browser POS runs the wizard.
- Setup wizard: restaurants without an onboarding row (v1 and seeded) count as live and see no wizard or setup line.
- Readiness page: the phone check is a note plus "Connected to billing PC" when the page is opened from the Windows app; the installer link comes from INSTALLER_URL (optional).
- Onboarding board: "first real bill" is read from the bills table (first non-test bill) instead of being written by the billing code, so bills synced from the Windows app count too.
- Welcome kit: emails cannot carry attachments yet (the outbox is plain text), so the welcome email carries the kit's text and the printable PDF is downloaded from the board. It is emailed at go-live (the invite email already covers create).
- First-week care: an agent may also tick a check the data has not met (for example a printer fixed but not yet tested); the board shows whether each tick came from the data or an agent.

## Questions
Found while checking `docs/features/` (product-roadmap.md, feature-switches-spec.md, feature-registry.json, roadmap-waves.md) against main on 13 Dec 2026. Each says what will be built until the owner decides otherwise.

1. **Registry fields missing from the JSON.** (Done in 0.1.) The spec (section 1) gives each entry `offline`, `whenOff`, `neverBlockClose` and `uiOnly`/`notYetBuilt`, and the sync plan prompt reads "the offline field" from `feature-registry.json`, but the JSON has none of them. Safest reading: task 0.1 adds `offline`, `when_off` and `never_block_close` to the JSON and the TypeScript registry together, so the JSON stays the seed and the agreement test covers them; `notYetBuilt` is `built: false`.
2. **`business_type_adds` names keys that do not exist.** (Done in 0.1.) It lists `cafe_pack` (cafe) and `bar_pack` (bar); no feature has those keys and the packs are keyed `cafe` and `bar`. Safest reading: these mean "add the pack `cafe` / `bar`"; 0.1 fixes the JSON to name packs, and the registry test fails on any unknown key there.
3. **QR ordering without tables.** (Done in 0.1.) `qr_menu_and_ordering` comes with the Cafe pack from level 2, but tables (`tables_move_and_merge`) start at level 3 and today every QR order is placed by table code. The registry gives it no dependency. Safest reading: QR ordering depends on tables until a counter QR path exists; an outlet below level 3 with the Cafe pack gets tables switched on with it.
4. **Staff roles at levels 1 and 2.** (Done in 0.1 as read.) `staff_roles` starts at level 3, but cashier and manager roles, PINs and the role table are used everywhere today (`src/core/permissions.ts`), and `staff_sign_in_and_pins` is always on. Safest reading: owner, manager and cashier always exist; the switch only gates the waiter and kitchen roles (and the kitchen role also needs `kitchen_screen_and_stations`).
5. **58 mm paper.** Onboarding templates already let an admin choose a 58 mm printer (`src/services/templates.ts`), but ESC/POS output is 80 mm / 48 columns only and the registry marks `58_mm_paper` not built. Safest reading: keep the stored choice, print the 80 mm layout until Wave 1.3; the template screen should say 58 mm is not supported yet.
6. **Migration numbers.** (0.1 used 060 to 062.) The spec says to use the next free number after `050_kds.sql`, but 050 to 059 is the KDS range. Safest reading: the feature switches track uses 060 to 069 (PG) and the next free SQLite numbers, each with the `-- rollback:` first line.
7. **Tenant table list.** Correction (0.1): `src/db/tables.ts` feeds the RLS and SQLite tests only; tenant export, integrity and restore find tenant tables by their `restaurant_id` column, so the new feature tables are covered automatically. They are listed in `CLOUD_TENANT_TABLES`; `feature_kill_switches` and `plan_features` stay outside (platform data).
8. **Restaurants without a plan.** (Done in 0.1 as read.) Restaurants with no `subscriptions` row (v1 and seeded ones) are unlimited and active today. Safest reading: the Grandfathered entitlement keeps them unlimited, besides the three legacy plans keeping their limits.
9. **Owner decisions** (decided 13 Dec 2026): prices live in the control center price list (0 until set, never hard-coded); build for the biggest restaurants (Level 5 with every pack) first, not for the first five customers. See 0.2.

## Blocked
Nothing open. (0.6: the owner added the `UPDATE_SIGNING_KEY` secret on 14 Dec 2026; the next release run confirms it.)

## Notes for later tasks
- auth-roles: Better Auth config is in `src/server/auth.ts`; schema in `002_auth.sql`. Regenerate SQL with `scripts/auth-schema.ts` if the config changes. Invitation tokens are stored as SHA-256 hex.
- Serve tenant requests through `withTenant()` on `APP_DATABASE_URL`; use `asAdmin()` only for control-center and global lookups.
- go-live: the built server reads migrations from `src/db/migrations`, so the image must include that folder.
- menu-tables: table status comes from the table's live order (`open` = Occupied, `billed` = Billed); orders-kot and billing must set `orders.status` accordingly. Owner-only refusals read `Only the owner can <action>.`
