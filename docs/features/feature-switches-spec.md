# Feature switches: implementation spec

Source: `docs/features/product-roadmap.md` (the owner's plan) and `docs/features/feature-registry.json` (the 75 features, their level, pack, dependencies and whether they are built). This file says how to build it on the current code (main after PR #21). Read the roadmap first; this spec does not repeat its reasoning.

Rules that apply to every task in this track:
- Existing restaurants keep everything they have today. The migration creates a **Grandfathered** entitlement that turns on every feature marked `built: true` in the registry for every existing restaurant and outlet.
- Billing, invoice numbering, staff sign-in and PINs, the activity log, security, backups, data export and FSSAI printing have **no switch** (`always_on` in the registry).
- Turning a feature off hides it and refuses new use; it never deletes data. History stays readable and exportable.
- Same error shape as the rest of the API (`AppError`, `{ error: { code, message } }`), plain messages that say what to do next, same status bar, spacing and classes as `build-kit/design`.

## 1. Feature registry (code)

`src/shared/features.ts`, imported by the API, the web app and the hub (no server-only imports). Built from `feature-registry.json`; the JSON is the seed and a unit test fails if the TypeScript registry and the JSON disagree.

Each entry: `key`, `name`, `module`, `level` (`restaurant` or `outlet`, from `restaurant_level_keys`), `minLevel`, `pack`, `optional`, `usageAddon`, `dependsOn`, `defaultOn` (derived: on if the outlet's level is at or above `minLevel`, or the pack is held, otherwise off), `offline` (`works_offline` | `needs_internet` | `hub_snapshot`), `whenOff` (one plain sentence for the UI) and `neverBlockClose` (true for anything that must not stop an already open bill or order from being finished).

Helpers: `isOn(ctx, key)`, `explain(ctx, key)` (which layer says no and why, used by the admin screen and by error messages), `requireFeature(key)` (Hono middleware), `dependenciesOf(key)`, `dependantsOf(key)`.

Registry rules enforced by tests: every key is unique and lower snake case; every dependency exists; no cycles; every `always_on` key is absent from the feature list; every feature is referenced by at least one route guard or UI guard, or is marked `uiOnly` / `notYetBuilt`.

## 2. Resolution order

A feature is on for an outlet only if all four layers agree. `explain()` returns the first layer that says no.

| # | Layer | Source | No means |
|---|---|---|---|
| 1 | Platform kill switch | `feature_kill_switches` (super admin, with reason) | `kill_switch` |
| 2 | Entitlement | plan features for the restaurant's level, plus paid packs and add-ons, plus admin override with expiry and reason | `not_entitled` |
| 3 | Restaurant and outlet switch | `feature_settings` (set by TableOS staff; the owner can only request) | `switched_off` |
| 4 | Dependencies | other features that must be on | `needs:<key>` |

Role permissions (`src/core/permissions.ts`) then decide which staff can use it. Plan state `read_only` still wins over everything for new orders, bills and QR accepts (existing behaviour).

## 3. Database (PostgreSQL migrations in `src/db/migrations/pg/`, SQLite twins for what the hub needs)

Use the next free migration numbers after the highest present (currently `050_kds.sql`), one migration per concern. Every table below has `restaurant_id`, row-level security the same way as the other tenant tables (copy the policy pattern from `020_multi_outlet.sql`), and is covered by the existing RLS test that lists tenant tables.

- Level plans (no new table): the five levels (Basic, Counter, Dine-in, Smart, Automated) as plans. Do **not** drop `plans` (Starter, Growth, Chain). Add `plans.level` (1 to 5, nullable) and `plans.kind` (`legacy` | `level`). Level plans are seeded with price 0 until the owner sets prices (open decision 1 in the roadmap). Limits (outlets, staff, tills) stay on `plans`; section 6 turns them into numeric entitlements.
- `plan_features(plan_id, feature_key, enabled, limit_value null)`: what a plan includes. Seeded from the registry (`min_level`).
- `restaurant_addons(restaurant_id, addon_key, started_at, ends_at null, monthly_paise null, usage_rate_paise null, usage_cap null, approved_by, approved_at)`: paid packs (`cafe`, `outlet`, `bar`) and usage add-ons.
- `feature_overrides(restaurant_id, outlet_id null, feature_key, enabled, expires_at null, reason not null, created_by, created_at)`.
- `feature_settings(restaurant_id, outlet_id null, feature_key, enabled, changed_by, changed_at, source)`: the restaurant and outlet switch. Unique on (restaurant, outlet, feature).
- `feature_requests(id, restaurant_id, outlet_id null, feature_key, status open|quoted|accepted|declined|done, requested_by, quote_monthly_paise null, quote_usage_paise null, note, owner_approved_at null, ...)`.
- `feature_kill_switches(feature_key primary key, killed bool, reason, changed_by, changed_at)`: not tenant data; admin only.
- `feature_snapshots(restaurant_id, outlet_id, version, payload jsonb, signature, issued_at, expires_at)`: what the hub receives (section 5).
- `restaurants.business_type` and `restaurants.level_id` (set at onboarding; both editable by admin with an audit entry).

All changes go through one service, `src/services/features.ts`, which writes the admin audit entry (`feature.*` actions) and bumps the snapshot version. Nothing else writes these tables.

## 4. One check, everywhere

- **API.** `requireFeature('key')` on every route that belongs to a feature, placed before the handler and after sign-in. Refusals: `403 feature_off` (layers 1, 3, 4) or `403 plan_feature` (layer 2), with the message from `explain()`, for example `Tokens are not switched on for this outlet. Ask TableOS support to turn them on.` Hiding in the UI is never the only guard; a test per feature calls the route directly with the switch off and expects 403.
- **Web.** `GET /api/features` returns the resolved list for the signed-in outlet (`{ key, on, reason }[]`). A `useFeature(key)` hook and `<Feature name>` wrapper hide menu items, buttons, keyboard shortcuts and routes (a hidden route shows the same plain "not switched on" page, not a blank screen). The list refreshes on the live-update channel and on sign-in.
- **Hub.** The same `isOn` runs against the snapshot (section 5).
- **Where it hurts if missed:** printing, reports, exports, QR public routes (use the restaurant of the table code), KDS, sync endpoints. Each has a guard test.

Never-block rules (all with tests):
- A downgrade, expiry or switch-off never stops staff closing, paying, printing or voiding something that is already open. `neverBlockClose` features keep their *completion* actions working while their *start* actions are refused.
- A bill or order the hub accepted offline is never rejected at sync because a switch changed meanwhile. The cloud applies it and flags it in the activity log (`feature.applied_after_off`).
- Switching a feature off is refused (409 `feature_in_use`, with what to do) while it has open work: unsettled credit accounts, pending QR orders, open held orders, unredeemed prepaid balance, open tokens.

## 5. Offline hub

- The cloud issues a **signed entitlement snapshot** per outlet: all resolved features, limits, the plan state, an issue time and an expiry (`FEATURE_SNAPSHOT_DAYS`, default 14). Sign with an HMAC key from env (`FEATURE_SIGNING_KEY`, documented in `docs/DEPLOY.md`, generated by go-live like the other secrets, never in the repo).
- It travels with every sync and on connect/restore. The hub stores it in SQLite, verifies the signature, and keeps honouring it until it expires. After expiry the hub falls back to the **Basic** level and shows a banner (`Reconnect to the internet to renew your features`); open bills can still be closed.
- Clock safety: expiry uses the cloud's issue time plus a monotonic check against the hub's last sync time, so setting the PC clock back does not extend it (add a test with a skewed clock).
- Features marked `needs_internet` (guest QR, WhatsApp, payment auto-confirm, aggregators) are not available in the hub regardless of the snapshot; the UI says so.

## 6. Limits join the same system

Outlets, staff and tills become numeric entitlements (`plan_features.limit_value`, `restaurant_addons`, overrides). `src/services/plans.ts` keeps its public functions and error (`plan_limit`) but reads limits through `features.ts`. A restaurant with the Chain plan today gets the same limits after migration (test with the three legacy plans). Admin edits a plan's features and limits on `/admin/plans` (existing screen, extended).

## 7. Screens

- **Admin restaurant page, Features tab** (`/admin/restaurants/:id`): features grouped by module, each row shows the switch, which layer decides it (plan, add-on, override, switch), dependencies, and a lock icon plus reason for anything blocked. Level and business-type selectors with a preview of what changes before saving. Add-on and override forms (override needs a reason and an optional end date). Kill switch lives on a separate super-admin page (`/admin/features`) with the list of requests inbox.
- **Request inbox** (`/admin/feature-requests`): open requests with restaurant, feature and note; actions: quote monthly price or usage rate, record the owner's approval (who, how, when), switch on, decline. Prorated charge for additions, removals from the next cycle (record in the invoice lines; no gateway yet).
- **Owner Features page** (`/features`, read-only): what is on, what else exists with a short plain sentence and a **Request** button (opens a small note box). No switches for the owner.
- **Onboarding**: step 1 of the guided flow picks business type and level; the wizard (`/setup`) and the checklist only show steps for features that are on. The five templates in `src/services/templates-data.ts` gain `featurePreset` (level plus extra keys from `business_type_adds`). Welcome kit lists the features that are on.

Presets as in the roadmap: Basic, Counter, Dine-in, Smart, Automated; each level includes the one before. Business type adds its extras (`business_type_adds` in the registry).

## 8. Basic level must work with everything else off

First thing to build and test after the switches exist: an outlet at level 1 with tables, KDS, shifts, printer and QR all switched off can take an order from a single screen, send it to the kitchen as a printed slip or on screen, take cash or UPI, mark it paid by hand, show a simple bill and see the daily sales. Today the app is shaped around tables and tickets, so this needs a **no-table order** path: the order is identified by a number (or a token once tokens are on), the order screen has no table picker, reports and bills work without a table, and the hub does the same offline. Acceptance test: full day at level 1 through the browser POS and the hub; every guarded route refuses with the right code; the Features tab shows the right reasons.

## 9. Tests (required for the track, not optional)

- Unit: resolution order and `explain` for all four layers; dependency on/off; snapshot signing, expiry, tampering and clock skew; registry/JSON agreement; no cycles.
- API: for every feature with a route, switch off gives 403 with the code and message; switch on works; grandfathered restaurant still passes every existing test unchanged (the whole existing suite must pass without edits except where a message is deliberately new).
- RLS: the new tables in the tenant-table RLS test; owner cannot write `feature_settings` or `feature_overrides`; an owner cannot read another restaurant's requests.
- Browser (desktop and 360 px): Features tab, request flow, hidden menu items, plain "not switched on" page, level change preview; axe checks on the new screens.
- Hub: snapshot applied offline, expiry fallback to Basic, accepted-offline bill still syncs after the feature was switched off, Windows job runs the hub snapshot tests.
- Migration: existing demo data upgraded in a test, Grandfathered covers every built feature, three legacy plans keep their limits.

## 10. Done means (every feature in this track)

A registry entry; a plan/level assignment; role permissions; tests with the switch on and off; defined behaviour offline, on downgrade and with old data; DPDP handling for anything that stores guest data (consent for marketing, a way to delete; see `docs/data-protection.md`); user and admin guide updated; `docs/features/feature-registry.json` and the TypeScript registry in sync.
