# Build plan: waves, order and what changes from the earlier plan

Based on `docs/features/product-roadmap.md` and the state of `main` (PROGRESS.md). The roadmap's waves are kept; this file turns them into build tasks, says how they fit what is already built, and lists what is still open.

## What is already built (do not rebuild)

v1.0.0 (all 14 tasks, hardening, testing, demo data, guides, release); control center v2; multi-outlet; plans and subscriptions (Starter, Growth, Chain, trial, grace, read-only, manual invoices); KDS; fast onboarding (templates, bulk setup, owner wizard, go-live gate, readiness page, onboarding board, welcome kit, first-week care); database management (backups, restore, tenant export, health, sync management); photo menu import; email day summary; QR ordering with staff accept. See the "Built" rows in `feature-registry.json`.

## Changes to the earlier plan

1. **Superseded.** Phase 2 item 6 (support and usage health) and item 7 (extra POS features) in `docs/v2-spec.md` are replaced by the waves below. Mark them `superseded by docs/features/roadmap-waves.md` in PROGRESS.md. Do not build them as written.
2. **Plans.** The existing plans (Starter, Growth, Chain) stay for limits and invoices. The five levels (Basic to Automated) are added as level plans. Existing restaurants are Grandfathered (see the spec). Prices stay 0 until decided.
3. **Two-way sync is not in the roadmap waves but is needed by them.** Today an outlet that uses the Windows app gets a view-only browser POS. Counter mode, tokens, parcel, petty cash and the Cafe pack all touch orders and bills on both sides. Wave 0 therefore includes the sync design (document first, no build), and the sync build runs as its own track right after Wave 0 and before Wave 1 touches orders on the hub. See "Sync track" below.
4. **Deploy is still the owner's step.** Nothing in this plan deploys; the live setup is in `docs/LAUNCH_SUMMARY.md` and `docs/DEPLOY.md`.

## Open items to close before Wave 0 starts

- Merge or close the open PRs on `tableos-fresh` (PROGRESS.md bookkeeping PR #10 and any feature PR still open, such as KDS #15 if not merged). Main must be green.
- PROGRESS.md: set the rows for support (6) and extras (7) to `superseded`.
- Decide the two roadmap questions only the owner can answer. Until answered, build with price 0 and make everything editable in the admin screens: (1) the monthly price of each level and pack, (2) which level the first five customers need (affects what to test first).

## Waves

Every task: branch `feat/<name>`, spec in `docs/features/` where noted, registry entry and tests with the switch on and off, merge to main when unit, acceptance, e2e, hub and Windows CI are green, PROGRESS.md updated. Max 3 threads at once, and never two threads on the same files (list below).

### Wave 0: foundation (safe to extend)

| # | Task | Notes |
|---|---|---|
| 0.1 | Feature registry and entitlements | `feature-switches-spec.md` sections 1 to 6, 9, 10. Includes the Grandfathered migration and the legacy-plan limit test. |
| 0.2 | Features screens | Spec section 7: admin Features tab, request inbox, kill switch page, owner Features page, level and business-type selectors, onboarding presets. Depends on 0.1. |
| 0.3 | Hub entitlement snapshot | Spec section 5. Depends on 0.1. |
| 0.4 | Basic level without tables | Spec section 8: no-table order path, level 1 full-day test. Depends on 0.1. |
| 0.5 | Tax-class model | One model for GST, VAT, exempt, inclusive or exclusive, plus composition and unregistered billing as settings. Existing GST maths and invoice numbering must produce identical results for existing data (golden tests from the current bill tests). Alcohol VAT and tax-inclusive prices later reuse it. |
| 0.6 | Signed hub auto-updater | electron-updater against GitHub Releases, signature check, staged rollout flag in the feature system, never updates during an open shift or while the outlet has unsent print jobs, rollback if the new version fails to start, release notes screen. Tested in the Windows job against a local update server. |
| 0.7 | Sync plan (document only) | `docs/sync-plan.md` as described in the sync track. |

Files touched: 0.1 owns `src/shared/features.ts`, `src/services/features.ts`, `src/services/plans.ts`, migrations; 0.2 owns web admin screens; 0.3 owns `src/hub/` snapshot code; 0.4 owns order and report screens and services; 0.5 owns `src/core/gst.ts` and billing. Start 0.1 alone, then 0.2, 0.3, 0.5 together, then 0.4, 0.6.

### Sync track (after Wave 0, before Wave 1 touches the hub)

Build the two-way sync and full online POS parity from `docs/sync-plan.md` (the design in the sync prompt): sync model and conflict rules, reserved invoice and KOT number blocks per device, live updates, conflict centre, the failure drills and the random multi-device simulation, `docs/parity.md`, `docs/SYNC_GUIDE.md`. This replaces the view-only rule for outlets with the Windows app. One thread, heavy testing.

### Wave 1: first paid outlets (run a real counter)

| # | Task | Registry keys |
|---|---|---|
| 1.1 | Counter mode: tokens, pay first then kitchen, parcel and packing charge, hold order | `token_numbers`, `pay_first_then_kitchen`, `parcel_and_packing_charge`, `hold_order` |
| 1.2 | Cash handling: petty cash, blind shift close, bill-specific UPI QR (merchant VPA required, tested on the main UPI apps), complimentary and staff meals | `petty_cash`, `blind_shift_close`, `bill_specific_upi_qr`, `complimentary_and_staff_meals` |
| 1.3 | Printers: USB and Bluetooth, 58 mm, cash drawer kick, regional-language tickets printed as images (test on cheap printers) | `usb_or_bluetooth_printer`, `58_mm_paper`, `cash_drawer_kick`, `regional_language_tickets` |
| 1.4 | GSTR-1 Excel and Tally export | `gstr_1_and_tally_export` (uses `src/core/xlsx.ts`) |
| 1.5 | SaaS billing: automated monthly subscription invoices, pro rata additions, removals next cycle, usage add-on metering with live count, monthly cap and alert before the cap; payment recording stays manual behind the same function a gateway will call | extends plans and invoices |
| 1.6 | In-app help and support inbox | Help button with screenshot and last 200 log lines (no PINs or tokens), admin inbox with status and replies, usage health score and quiet-restaurant alerts. Replaces v2 item 6. |

Files: 1.1 and 1.2 both touch orders, bills and shifts, so run one after the other; 1.3, 1.4 and 1.6 can run beside them.

### Wave 2: reasons to choose you

| # | Task | Registry keys |
|---|---|---|
| 2.1 | Cafe Experience, first items: themed QR menu (logo, colours, fonts, photos, ready themes), call waiter, water, bill, live order tracker, designed table cards (print-ready PDF), digital stamp card on the web (phone number is the card, OTP before redeeming, staff cannot stamp their own number, owner picks design, stamps and reward) | `themed_menu`, `call_waiter_water_bill`, `live_order_tracker`, `digital_stamp_card` (needs `customer_profiles`) |
| 2.2 | Customer profiles with consent and delete (DPDP) | `customer_profiles` |
| 2.3 | Diet filters and badges, ratings and feedback (show every guest both the Google link and a private feedback box; no filtering by stars) | `diet_filters_and_badges`, `ratings_and_feedback` |
| 2.4 | Owner money: expenses and vendor dues (AI expense capture goes through the existing review screen, nothing saves unchecked), profit and loss with fixed costs spread by day and labelled as an estimate | `expenses_and_vendor_dues`, `profit_and_loss` |
| 2.5 | Staff: attendance and salary record (record and export only, no payroll rules), staff performance | `attendance_and_salary_record`, `staff_performance` |

Show the Cafe pack (2.1) to a few cafe owners before building the "Next" and "Later" items of the pack.

### Wave 3: retention

Points, tiers and prepaid credit (earn offline, redeem prepaid credit only online); coupons and happy hour; tips; voluntary service charge; WhatsApp add-on (manual `wa.me` links first, automatic sending with approved templates as the usage add-on with live count and cap). Keys: `points_tiers_prepaid_credit`, `coupons_and_happy_hour`, `tips`, `service_charge_voluntary`, `whatsapp_messages`.

### Wave 4: scale

Alcohol billing (VAT through the tax-class model), stock quantities and wastage, recipes and auto-deduct, aggregators (settlement-file reconciliation first; apply for partner access early), payment auto-confirm via an aggregator QR with webhook (needs internet; not in the hub), card machine link when a paying customer asks, e-invoicing, more languages.

Not listed in the roadmap (floor sections, combos, delivery and phone orders, split bill by item, waitlist, guest count, credit accounts, business customer GSTIN, time-based menus, tax-inclusive prices): schedule into the wave where the first customers ask for them.

## Priorities when usage runs short

1. Wave 0 (0.1 to 0.4) and the sync track: everything else depends on them.
2. Wave 1.1, 1.2, 1.5: a counter that can bill and be billed.
3. Wave 1.6 and Wave 2.1 to 2.4.
4. The rest.

## Decisions already made (do not reopen without the owner)

Switches are controlled by TableOS staff; owners can only request. Prices are per pack, not per small switch; no setup fee. Usage add-ons are billed by use with a visible cap. Web wallet, web push and a Google review gate are not built. Salary management is attendance plus export only. Guest payment from QR comes after a gateway exists.
