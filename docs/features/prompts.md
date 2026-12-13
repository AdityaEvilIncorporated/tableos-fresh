# Prompts for the next phase

Send these to the HQ chat one at a time, in order. Each one says what it waits for. Every prompt assumes the files in `docs/features/` are on main.

Common rules (already in each prompt below, listed once here): autonomous, cloud only, no questions to the owner, feat/ branches, merge to main only when unit, acceptance, e2e, hub and Windows CI are green, PROGRESS.md updated, max 3 threads and never two threads on the same files, no deploy, never ask for keys, restart from PROGRESS.md after a usage limit, anything blocked goes under "Blocked".

## 0. Tidy first (send now)

```
Before anything new: make sure main is green. Merge or close every open PR on tableos-fresh (list them, say what each is, merge the ones with green CI that are finished, report the rest). In PROGRESS.md mark Phase 2 items 6 and 7 as "superseded by docs/features/roadmap-waves.md". Read docs/features/product-roadmap.md, feature-switches-spec.md, feature-registry.json and roadmap-waves.md; if anything in them contradicts the current code, list it under "Questions" in PROGRESS.md and carry on with the safest reading. Tell me when main is clean.
```

## 1. Wave 0a: feature registry and entitlements (alone)

Send when prompt 0 is done.

```
Start Wave 0, task 0.1 only, autonomous, cloud, no questions. Follow docs/features/feature-switches-spec.md sections 1 to 6, 9 and 10 and docs/features/feature-registry.json. Build the registry (src/shared/features.ts, with a test that fails if it disagrees with the JSON), the migrations and RLS for the new tables, src/services/features.ts, requireFeature middleware, GET /api/features, the Grandfathered migration (every existing restaurant keeps every feature marked built), the level plans next to the existing Starter, Growth and Chain plans (do not drop them), and limits read through the feature system with identical behaviour for the three legacy plans. Put guards on the routes of every feature marked built where a switch makes sense, and write the route-level switch-off tests. The whole existing test suite must pass unchanged. Branch feat/features-core, merge to main when all CI is green, update PROGRESS.md. No deploy, never ask me for keys.
```

## 2. Wave 0b: screens, hub snapshot, tax-class model (three threads)

Send when 0.1 is merged.

```
0.1 is merged. Start three parallel cloud threads, no questions, same rules as before:
A) 0.2 Features screens: spec section 7 (admin Features tab, feature request inbox, kill switch page, owner read-only Features page with Request, level and business-type selectors with a preview, onboarding presets on the five templates and the wizard showing only steps for features that are on). Test with the switch on and off, desktop and 360 px, axe.
B) 0.3 Hub entitlement snapshot: spec section 5 (signed snapshot per outlet, sync and connect/restore carry it, hub verifies and honours it for 14 days, falls back to Basic after expiry with a banner, open bills can still be closed, clock-skew test, accepted-offline bills still sync after a switch-off). Needs FEATURE_SIGNING_KEY: add it to go-live's generated secrets and docs/DEPLOY.md.
C) 0.5 Tax-class model: one model for GST, VAT, exempt, inclusive or exclusive, plus composition and unregistered billing as settings. Existing GST results, invoice numbers and reports must stay byte-for-byte identical for existing data (golden tests from today's bill tests). Do not build alcohol VAT or tax-inclusive prices yet, only make them possible.
Branches feat/features-screens, feat/hub-entitlements, feat/tax-classes. Merge each to main when CI is green. Update PROGRESS.md.
```

## 3. Wave 0c: Basic level and the hub auto-updater

Send when A, B and C are merged.

```
Start two parallel cloud threads, same rules:
A) 0.4 Basic level without tables: spec section 8. A no-table order path (order number, then token once tokens exist), order screen without a table picker, bills and reports without a table, the same on the hub offline. Acceptance test: a full day at level 1 with tables, KDS, shifts, printer and QR all switched off, in the browser POS and in the hub, plus the Features tab showing the right reasons.
B) 0.6 Signed hub auto-updater: electron-updater against GitHub Releases with signature check, staged rollout flag in the feature system, never updates during an open shift or with unsent print jobs, rollback if the new version fails to start, release notes screen. Test in the Windows job against a local update server.
Branches feat/basic-level and feat/hub-updater. Merge when CI is green. Update PROGRESS.md and docs/USER_GUIDE.md, ADMIN_GUIDE.md.
```

## 4. Sync track: plan, then build

Send the plan part when Wave 0 is merged (it only writes a document, so it can start while 0c runs). Send the build part only after the plan is merged and 0c is done.

Plan:
```
Task 0.7, documents only: write docs/sync-plan.md. Today an outlet with the Windows app gets a view-only browser POS; the owner wants the online POS fully working with everything the offline hub has, with safe two-way sync. Decide and document: source of truth per record type, merge rules, ordering and idempotency, clocks and tombstones, reserved invoice and KOT number blocks per device (GST invoice numbers must have no duplicates or gaps), and rules for these cases: same table ordered on from hub and browser at once; same bill paid on one side and edited on the other; shift opened or closed from two places; menu, stock, price, staff and PIN edits while the hub is offline; a bill voided or refunded after printing on the other side; a hub offline for days then reconnecting with a large backlog; PC replacement, backup restore, and the cloud restored to an older point. Define target behaviour (live within 2 seconds when online, full function offline, automatic merge, unresolvable conflicts go to a Needs attention list with Keep hub, Keep online, Merge). Include how every feature in the registry behaves under sync (use feature-registry.json, offline field). Branch docs/sync-plan, merge when CI is green.
```

Build:
```
sync-plan.md is merged. Build the two-way sync and full online POS parity as one cloud thread, heavy testing, no questions. Remove the view-only restriction for hub outlets (update the spec text, error texts, brief references and tests on purpose); route printing for hub outlets through the hub queue; live updates to browsers and phones with a live/reconnecting/offline indicator; a real change-log sync engine with sequence numbers per device, idempotent apply, batching, resumable transfers and backoff; reserved invoice and KOT number blocks per device; a Sync screen (conflict centre) for owner and manager, audited; sync health per outlet in the control center; failure drills as tests (network drop mid-sync, server restart, duplicate and out-of-order delivery, hub clock hours wrong, power cut during write, hub back after 7 days, two hubs registered to one outlet, backup restore); a randomised simulation (hub, two browsers, three phones, random offline periods and actions) asserting identical final state, correct totals, taxes, invoice and KOT numbers; docs/parity.md (every screen and action exists and is tested on browser and Windows app), docs/SYNC_GUIDE.md, docs/sync-performance.md (normal traffic under 2 s; a backlog of 10,000 changes under 2 minutes). Branch feat/sync-parity. Merge when all CI is green, Windows job included.
```

## 5. Wave 1: first paid outlets

Send 1A and 1B-chain after the sync build is merged.

```
Start Wave 1 (docs/features/roadmap-waves.md). Three parallel cloud threads, same rules; each task has a registry entry, plan assignment, role permissions, tests with the switch on and off, defined offline and downgrade behaviour, user and admin guides updated:
A) 1.1 then 1.2 in this order, one thread (both touch orders, bills and shifts): token numbers, pay first then kitchen, parcel and packing charge, hold order; then petty cash, blind shift close, bill-specific UPI QR (require a merchant VPA), complimentary and staff meals. The level 2 (Counter) acceptance day: pay first, token on the printed kitchen ticket, parcel, petty cash, blind close.
B) 1.3 printers: USB and Bluetooth, 58 mm, cash drawer kick, regional-language lines printed as images (add test fixtures; document which cheap printers were simulated), then 1.4 GSTR-1 Excel and Tally export.
C) 1.5 SaaS billing: automated monthly subscription invoices, pro rata for additions, removals from next cycle, usage add-on metering with live count, monthly cap and an alert before the cap; payments stay manual behind the function a gateway will call later; then 1.6 in-app Help with screenshot and last 200 log lines (no PINs or tokens), admin support inbox with status and replies, usage health score and quiet-restaurant alerts.
Branches feat/counter-mode, feat/printers-exports, feat/saas-billing-support. Merge when CI is green. After all three, update docs/ADMIN_GUIDE.md, USER_GUIDE.md, DEPLOY.md and build and release v1.1.0 (installer included) from main on the existing release workflow. Do not deploy.
```

## 6. Wave 2: reasons to choose you

Send when Wave 1 is merged. Show the Cafe pack to a few cafe owners before sending prompt 7.

```
Start Wave 2 (docs/features/roadmap-waves.md), up to three parallel cloud threads, same rules:
A) 2.1 Cafe Experience, first items only: themed QR menu (logo, colours, fonts, compressed lazy-loaded photos, a few ready themes), call waiter / water / bill, live order tracker, print-ready designed table cards PDF, digital stamp card as a web page (phone number is the card; OTP before redeeming; staff cannot stamp their own number; owner picks design, number of stamps, reward). QR page stays under 150 KB gzipped JavaScript and works at 360 px. Needs 2.2 customer profiles with consent and a delete function (DPDP; see docs/data-protection.md); build 2.2 first inside this thread.
B) 2.3 diet filters and badges, and ratings and feedback (show every guest both the Google review link and a private feedback box; never filter by stars), then 2.5 attendance and salary record (record and export only) and staff performance.
C) 2.4 expenses and vendor dues (AI capture of bills uses the existing review screen; nothing saves unchecked), and profit and loss with fixed costs spread by day and labelled as an estimate.
Branches feat/cafe-pack, feat/feedback-staff, feat/expenses-pnl. Merge when CI is green. Update the onboarding templates so cafe gets the Cafe pack on by default, update the demo restaurant, and write a one-page demo script for cafe owners in docs/DEMO.md. Release v1.2.0.
```

## 7. Waves 3 and 4

Send only when the owner has real customers asking for them.

```
Start Wave 3 (docs/features/roadmap-waves.md): points, tiers and prepaid credit (earn stamps and points offline; redeem prepaid credit only online), coupons and happy hour, tips, voluntary service charge, WhatsApp add-on (manual wa.me links first; automatic sending as a usage add-on with live count, monthly cap and alert, approved templates, opt-in). Same rules as before, up to three parallel threads on separate files. Release v1.3.0.
```
```
Start Wave 4 (docs/features/roadmap-waves.md): alcohol billing on the tax-class model, stock quantities and wastage, recipes and auto-deduct, aggregator settlement-file reconciliation, payment auto-confirm via an aggregator QR with webhook (internet only), then card machine link, e-invoicing and more languages only if a paying customer asked. Same rules. Release v1.4.0.
```

## Useful one-liners

- `status`: what is merged, running, blocked.
- `continue from PROGRESS.md`: after a usage limit.
- `show the open Questions and Blocked lists`: what needs me.
- `if usage is short: finish Wave 0 and the sync track, then 1.1, 1.2 and 1.5, and skip the rest`.
