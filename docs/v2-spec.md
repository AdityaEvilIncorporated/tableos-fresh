# TableOS v2 (phase 2) specification

Status: approved for build, 13 Dec 2026. Builds on v1 (main). Nothing here replaces a v1 rule unless it says so.

Source of truth for look and feel stays `build-kit/design/DESIGN.md`, `design-tokens.css` and `tableos-base.css`. Every new screen uses the existing classes (`.card`, `.btn`, `.btn.primary`, `.btn.danger`, `.chip.free/.busy/.billed`, `.tbl`, `.field`, `Banner`, `Loading`, empty states) and the tokens (`--primary`, `--accent`, `--ok`, `--warn`, `--danger`, spacing `--s1..--s7`, radius `--r-*`, `--tap` 44 px targets). No new colours or fonts. Status is never colour alone: icon + word + tint.

## Contents
1. Control center v2 (admin panel)
2. Multi-restaurant and multi-outlet
3. Onboarding v2 (built together with the onboarding track, Part B)
4. Plans and subscriptions (built together with the onboarding track, Part B)
5. Kitchen display screen (KDS)
6. Support and usage health
7. Extra POS features

Each item ships on its own `feat/v2-<name>` branch, merged to `main` only when typecheck, unit, acceptance, e2e (desktop 1366 px and phone 360 px, axe WCAG AA), hub tests where offline applies, and CI are green. PROGRESS.md gets one row per item.

## Rules for every item
- **Tenancy.** Every new table that holds restaurant data has `restaurant_id`, row-level security forced, a `tenant_isolation` policy and an `owner_all` policy (the existing `security.test.ts` checks this from the catalog). Tables without restaurant data are not readable by `tableos_app`.
- **Roles.** Every new endpoint checks the caller: TableOS admin role (see 1.6) for `/api/admin/*`, staff permission (`src/core/permissions.ts`) for POS routes, owner session for owner-only routes. Each route has a test that a wrong role gets 403 with a plain message.
- **Audit.** Every admin change writes an `admin_audit_log` entry. Every POS change that touches money, stock, staff, menu or settings writes the restaurant `audit_log` (existing `AUDIT_RULES`).
- **Limits.** Admin changes: 60 per minute per admin. New public or POS write endpoints get a limit in the same style as v1 hardening.
- **Secrets.** None in the repo; new settings are environment variables documented in DEPLOY.md.
- **Messages.** Errors say what failed and what to do next.
- **Time.** Business dates are IST (`businessDate()`); times are shown in IST.
- **Windows installer.** Any item that changes the hub or desktop app adds its tests to `.github/workflows/windows.yml`.

---

## 1. Control center v2 (admin panel)

Branch `feat/v2-control-center`. Screens extend the existing `/restaurants` and `/restaurants/:id` (mockups `control-restaurants.html`, `control-add-restaurant.html`).

### 1.1 Dashboard (`/restaurants`)
- Header: title "Restaurants", signed-in admin email with role chip, links **Admins** and **Audit log** (super admin only), **Sign out**, **Add restaurant** (super admin only).
- Summary row (cards): Restaurants, Live now (heartbeat in last 15 min), Orders today, Sales today (₹, Indian grouping), Need attention.
- Table, one row per restaurant: select box, Restaurant (link) with outlet codes, Status chip (Active / Suspended), Health chip, Last heartbeat ("3 min ago", "Never"), Orders today, Sales today, Printer (OK / Failed / Not tested), Errors (24 h), Onboarding (`3 of 5 done`). At 360 px only the select box, Restaurant and Health columns show; outlet codes, last heartbeat and sales today are under the name.
- **Health** (computed per restaurant):
  - `Suspended` (status suspended)
  - `Not live` (no till has ever sent a heartbeat)
  - `Offline` (last heartbeat older than 15 minutes)
  - `Attention` (failed print jobs not later printed, or errors in last 24 h)
  - `Healthy` otherwise.
  Chips: Healthy `check_circle` free tint; Attention `warning` billed tint; Offline `cloud_off` busy tint; Not live `schedule` neutral; Suspended `block` busy tint.
- **Heartbeat** = latest of `terminals.last_seen_at` and `outlets.last_seen_at` (browser tills send `/api/pos/heartbeat`, hubs sync).
- **Orders today** = orders with today's IST business date. **Sales today** = total of non-void bills with today's business date.
- **Printer** = per restaurant: `Failed` if any outlet's latest print job failed, `OK` if a print job printed or a test print passed, else `Not tested`.
- **Errors (24 h)** = failed print jobs + PIN lockouts in the last 24 hours.
- **Search** (name, outlet code, GSTIN, owner email; case-insensitive), **filters** (status: all/active/suspended; health: any of the five), **sort** (name, last heartbeat, orders today, sales today, errors, created; ascending/descending). State lives in the URL query (`?q=&status=&health=&sort=&dir=`) so links can be shared. Server does the filtering (`GET /api/admin/restaurants?...`), the page refreshes every 30 s.
- **Bulk suspend / reactivate** (super admin): select rows, choose the action, type a reason (required, 3–200 chars), confirm. One audit entry per restaurant changed; restaurants already in that state are skipped and reported ("2 suspended, 1 already suspended").

### 1.2 Restaurant detail (`/restaurants/:id`)
Sections (cards, single column at 360 px):
- Header: name, address, status chip, health chip; actions Suspend/Reactivate (super admin; reason optional here so the v1 one-click flow keeps working, required for bulk), **View as owner**.
- Health: last heartbeat, orders and sales today, printer, errors (24 h).
- Setup checklist (v1, unchanged).
- Outlets: code, name, tills (active terminals), last heartbeat, printer mode and state, Windows hub connected yes/no.
- Staff: counts by role (owner, manager, cashier, waiter) and active/inactive per outlet. Names only, no PINs.
- Invites: every owner invite with email, created, expires, state (Accepted / Pending / Expired). **New invite link** (v1) stays.
- Notes: internal admin notes (who, when, text up to 1000 chars), newest first, add a note. Owners never see notes.
- Activity: last 50 entries from the restaurant's activity log merged with admin actions about it, newest first, with actor.

### 1.3 View as owner (read only, no impersonation)
- **View as owner** asks for a reason (required) and records `restaurant.viewed_as_owner` in the admin audit log and an entry in the restaurant's own activity log ("TableOS support viewed your data (read only): <reason>"), so the owner can see it.
- It opens `/restaurants/:id/view` with a fixed banner: "Viewing <name> as owner. Read only. This visit is logged." No owner session or cookie is created; the data comes from admin read endpoints.
- Shows what the owner sees on the POS, read only: tables with status, menu (categories, items, prices, stock), staff list (no PINs), today's sales report and day summary, recent activity.
- The read endpoints answer only within 30 minutes of a logged start by the same admin for the same restaurant; otherwise 403 "Start View as owner again. Each visit is logged."
- No write buttons are rendered; there are no admin write endpoints for restaurant POS data.

### 1.4 Admin audit log (`/admin/audit`, super admin)
- Every admin action: sign-in is covered by Better Auth; logged here: restaurant created, suspended, reactivated (with reason, bulk or single), invite link created, note added, viewed as owner, admin created, role changed, admin disabled/enabled, setup link reissued.
- Columns: when (IST), admin email, action, restaurant, summary. Filters: admin, action, restaurant, date range. Newest first, 100 per page with "Load more".
- Entries cannot be changed or deleted by the app (no UPDATE/DELETE route; the table has no app-role grants).

### 1.5 Multiple admin accounts and roles
- Roles: **super admin** (everything) and **support** (read the dashboard and details, add notes, create invite links, view as owner). Support cannot create restaurants, suspend/reactivate, see the admin audit log or manage admins.
- `/admin/admins` (super admin): list (email, name, role, 2-step set up yes/no, last sign-in, state). **Add admin** with email and role creates the account and a one-time setup link (24 h, same flow as `npm run admin:create`). Change role, disable, enable, new setup link.
- Guards: you cannot disable or demote yourself; the last active super admin cannot be disabled or demoted. Disabling signs the admin out everywhere at once.
- Existing admins become super admins. `npm run admin:create -- --email x --role support` sets a role (default super admin).

### 1.6 API (all under `/api/admin`, admin session with 2-step sign-in)
| Method and path | Role | Notes |
|---|---|---|
| `GET /me` | any admin | email, role |
| `GET /restaurants?q&status&health&sort&dir` | any | list with health and summary totals |
| `POST /restaurants` | super | v1 create |
| `GET /restaurants/:id` | any | v1 detail + health |
| `GET /restaurants/:id/overview` | any | outlets, staff counts, invites, notes, activity |
| `POST /restaurants/:id/notes` | any | `{ body }` |
| `POST /restaurants/:id/invites` | any | v1 |
| `POST /restaurants/:id/suspend` / `reactivate` | super | `{ reason? }` (3–200 chars when given) |
| `POST /restaurants/bulk` | super | `{ ids[], action: suspend/reactivate, reason }`, at most 100 ids |
| `POST /restaurants/:id/view-as` | any | `{ reason }`, logs, starts 30 min window |
| `GET /restaurants/:id/view/*` | any, within window | tables, menu, staff, report |
| `GET /audit?admin&action&restaurant&from&to&before` | super | |
| `GET/POST /admins`, `PATCH /admins/:id`, `POST /admins/:id/setup-link` | super | |

Changes are limited to 60 per minute per admin (429 "Too many changes in a minute. Wait a moment, then try again.").

### 1.7 Data
Migration `010_control_center_v2.sql`:
- `admin_accounts(user_id PK → user, role super_admin|support, disabled_at, created_by, created_at)`; existing admin users inserted as `super_admin`.
- `admin_audit_log(id, created_at, actor_user_id, actor_email, action, target_restaurant_id, target, summary, details jsonb)`; no app-role grants; index on created_at and target_restaurant_id.
- `admin_notes(id, restaurant_id, author_user_id, author_email, body, created_at)`; RLS with `tenant_isolation` and `owner_all`, no grants to the app role (owners never read notes).
- Indexes for the dashboard: `orders(restaurant_id, business_date)`, `bills(restaurant_id, business_date)`, `print_jobs(restaurant_id, created_at)`, `terminals(restaurant_id, last_seen_at)`.

### 1.8 Tests
- Unit/API (`src/api/admin-v2.test.ts`): health rules; search/filter/sort; bulk with skips and audit entries; reason required; support refused on super-admin routes (403 text); view-as window and its two audit entries; notes not visible to owners; admin roles guards (self, last super admin), disabled admin signed out; rate limit.
- Acceptance (`tests/acceptance/control-center-v2/`): API contract above against the running server.
- Browser (`tests/e2e/control-center-v2.spec.ts`): dashboard search, filter, sort and bulk at 1366 px and 360 px; detail sections; view as owner banner and read-only; admins page; audit log; axe on each new screen.

---

## 2. Multi-restaurant and multi-outlet
Branch `feat/v2-multi-outlet`.
- **Model.** A restaurant (legal entity, GSTIN) has one or more outlets. An owner account can be a member of several restaurants (`restaurant_members` already allows it). Outlet-level: tables, staff PINs (staff belong to an outlet; one person at two outlets has two staff records), printer, shifts, invoice series, KOT numbering, menu availability and prices.
- **Menu.** Chain menu per restaurant (`menu_categories`, `menu_items` with `outlet_id NULL` = chain-wide) plus `menu_item_overrides(outlet_id, item_id, price_paise, available, gst_rate)`. The POS shows chain items with the outlet's overrides. **Copy menu** from outlet A to outlet B (all-or-nothing, items with the same name in the same category are skipped and reported).
- **Outlet switcher.** In the POS top bar for owners and managers who belong to more than one outlet (and in the owner sign-in when there are several). Switching changes the till's outlet only after a PIN at the new outlet; a till belongs to one outlet at a time.
- **Owner dashboard** `/owner` (owner only): cards per outlet with today's sales, bills, open tables, last heartbeat and printer; totals across outlets.
- **Reports** across outlets: sales, tax (per GST rate, per outlet, per restaurant GSTIN), top items, payment mix, **compare outlets** (side-by-side for a date range). CSV export (item 7) applies.
- **Admin.** Control center shows outlets per restaurant (1.2) and gets **Add outlet** (super admin).
- Tests: RLS across two restaurants with the same owner; per-outlet staff PIN isolation; override pricing on bills; copy menu; compare-outlet report figures; 360 px owner dashboard; hub offline with a second outlet.

### 2.1 Rules decided while building (13 Dec 2026)
- **Where a menu row belongs.** A category is either the outlet's own or the chain's (scope `outlet` or `chain` when it is created; owners choose only when the restaurant has more than one outlet). An item belongs where its category does, so chain items live in chain categories and an outlet's own items in its own categories. No outlet ever shows two categories with the same name: a chain category name may not match any outlet category in the restaurant, and an outlet category may not match a chain one (409 `A category named … already exists…`).
- **Overrides.** `menu_item_overrides(restaurant_id, outlet_id, item_id, price_paise NULL = chain price, gst_rate NULL = chain rate, available, out_of_stock)`, unique per outlet and item. Stock of a chain item is per outlet and lives in the override. Variant prices stay chain-wide: an outlet price on an item with variants is refused with a field message. "Use chain price" clears price, rate and availability (the stock flag stays).
- **Who.** Chain categories, chain items and outlet prices are owner changes (`menu.manage`, owner only in v1). The owner dashboard, reports across outlets, copy menu and share menu need staff role owner. Switching a till's outlet needs an owner or manager at the till and an owner or manager PIN at the new outlet; wrong PINs count towards the till's lockout. Browser tills only; the Windows app always serves its own outlet.
- **Owner PIN at new outlets.** An outlet added in the control center shares the first outlet's PIN key and gets an owner staff record for every owner account of the restaurant with the same PIN, so the owner can open a till there at once. An owner switching to an outlet where they have no record yet gets one on the first switch after their PIN is checked.
- **Several restaurants.** The control center may give an existing owner account another restaurant only when "Owner already uses TableOS" is ticked (`existingOwner: true`); otherwise the v1 refusal stands. That owner's invite asks for their current password and a PIN; it adds membership and an owner record at every outlet of the new restaurant. Sign-in is blocked only when all of the owner's restaurants are suspended.
- **Windows app.** The hub receives its outlet's menu with chain rows rewritten as the outlet's own, overrides applied, and chain items the outlet does not sell sent as deleted, so the hub schema and services are unchanged (SQLite has an empty `menu_item_overrides` so shared SQL runs). A stock change made on the hub for a chain item is saved to that outlet's override in the cloud. Connect/Restore asks for the outlet code when the owner runs several outlets.

### 2.2 API
| Method and path | Who | What |
|---|---|---|
| `POST /api/categories` `{ name, displayOrder?, scope?: 'outlet' \| 'chain' }` | owner | Chain or outlet category |
| `PUT /api/menu/items/:id/override` `{ pricePaise?, gstRate?, available? }` | owner | This outlet's price, GST rate, availability for a chain item |
| `DELETE /api/menu/items/:id/override` | owner | Back to chain price |
| `GET /api/menu?all=1` | anyone with a PIN | Also lists chain items this outlet does not sell |
| `POST /api/menu/import?scope=chain` | owner | New categories from the CSV become chain categories |
| `GET /api/pos/outlets` | any staff | Outlets this till can move to (empty for cashiers and waiters) |
| `POST /api/pos/switch-outlet` `{ outletId, pin }` | owner, manager | Move the till; audit `till.moved_out` / `till.moved_in` |
| `GET /api/pos/owner-outlets` | owner session | Outlets to choose from after sign-in |
| `POST /api/pos/terminals` `{ name, outletId? }` | owner session | Till at the chosen outlet |
| `GET /api/owner/overview` | owner | Cards per outlet: sales and bills today, open tables, last heartbeat, printer; totals |
| `GET /api/owner/reports?from&to&outlets=all\|id,id` | owner | Sales, tax per rate, tax per outlet, top items, payment mix; restaurant GSTIN |
| `GET /api/owner/reports/compare?from&to` | owner | Outlets side by side: bills, net, average bill, discounts, tax, refunds, payment mix, top item |
| `POST /api/owner/menu/copy` `{ fromOutletId, toOutletId }` | owner | All-or-nothing copy of A's own menu and outlet prices; skipped items listed; audit `menu.copied` |
| `POST /api/owner/menu/share` `{ outletId }` | owner | Make that outlet's own menu the chain menu; refused when another outlet has a category with the same name; audit `menu.shared` |
| `POST /api/admin/restaurants/:id/outlets` `{ name, code }` | super admin | Add outlet; admin audit `outlet.added` |

Limits: copy and share, 10 a minute per restaurant (429 `Too many menu copies in a minute…`); admin changes keep the 60 a minute per admin limit; PIN tries keep the till lockout.

### 2.3 Screens
- POS status bar: **Switch outlet** next to Switch user (owners and managers with more than one outlet); dialog with the outlets as radio buttons and a PIN field.
- POS nav **Outlets** (owner, cloud, more than one outlet): tabs Today (`/owner`), Reports (`/owner/reports`), Compare (`/owner/compare`), Menus (`/owner/menu`: copy menu and share a menu).
- Menu screen: "All outlets" chip on chain categories, **Outlet price** form on chain items (price, GST rate, "Sell … at this outlet"), "Not sold here" in place of the stock button, scope choice on Add category and Import CSV.
- Owner sign-in: **Choose outlet** when the account has more than one.
- Control center restaurant page: **Add outlet** (super admin). Add restaurant: "Owner already uses TableOS".
- Windows app first run: optional **Outlet code**.

### 2.4 Data
Migration `020_multi_outlet.sql` (numbers 020–029 are this item's): `outlet_id` nullable on menu categories, items, variants and add-ons; chain category names unique per restaurant; `menu_item_overrides` with RLS (`tenant_isolation`, `owner_all`); indexes `bills(restaurant_id, business_date)` and `payments(restaurant_id, business_date)`. SQLite `005_menu_overrides.sql`.


## 3. Onboarding v2 (build with onboarding track Part B)
**Not built separately.** This item is delivered by the fast-onboarding track (docs/onboarding-plan.md, Part B items 1, 2, 5, 6 and 8), which covers the owner wizard, live checklist in the control center, resend/regenerate invites, templates (cafe, dhaba, fine dining, QSR, bar) with sample menus, and the welcome email when `SMTP_URL` is set. The requirements below are acceptance criteria that Part B must also meet:
- Wizard steps: restaurant details with GSTIN check, outlet, tax settings (GST rates, service charge), menu import, tables, printer test, staff PINs, first test order and bill. Progress saves per step and resumes on any device.
- Control center checklist shows the wizard's steps live (extends the v1 5-row checklist).
- Invites: resend (same link, new email) and regenerate (old link stops working).
- Welcome email queued through `email_outbox` only when `SMTP_URL` is set; otherwise the screen shows the copy-link note (v1 wording).

## 4. Plans and subscriptions (build with onboarding track Part B)
**Built together with Part B** (plan is chosen at restaurant creation), on `feat/v2-plans`, after Part B item 1 is merged.
- `plans(id, name, max_outlets, max_staff, max_tills, price_paise_month, active)`; seeded Starter (1/10/2), Growth (3/40/8), Chain (unlimited).
- `subscriptions(restaurant_id, plan_id, status trial|active|grace|read_only|cancelled, trial_ends_at, current_period_end, grace_days default 7)`.
- Banners on the POS: trial ends in ≤ 7 days, expired (grace, "X days left"), read only. In read-only mode the POS can view, print reprints and close shifts but not create orders or bills (403 with plan message). Hub honours the state at its next sync.
- Usage metering: daily snapshot of outlets, active staff, active tills, bills; limits enforced on create (outlet, staff, till) with a clear message.
- Admin: plan list and editing (super admin), change plan per restaurant, extend trial, invoices list per restaurant (`invoices` with number, period, amount, status due/paid) and **Mark paid** recording a `payment_records` row (method, reference, recorded_by). Payment recording is a separate table and service so a gateway can write to it later.
- Tests: limits, state transitions over time with the test clock, banners at 360 px, read-only refusals, audit entries.

## 5. Kitchen display screen (KDS)
Branch `feat/v2-kds`. Migration `050_kds.sql` (PostgreSQL) and `050_kds.sql` (hub SQLite); KDS owns numbers 050–059.

### 5.1 Rules
- **Stations per outlet** in `kitchen_stations` (code `[a-z][a-z0-9_]{1,11}`, name, late target 1–120 minutes, position). An outlet with no rows uses **Kitchen** (`kitchen`, 15 min) and **Bar** (`bar`, 15 min). The owner changes stations online (not in the Windows app), like the menu.
- **Category → station**: `menu_categories.station` (default `kitchen`). A chain category's station applies at every outlet. A code the outlet does not have falls back to `kitchen`.
- **Split on send**: Send to kitchen groups the unsent lines by their category's station and makes one KOT per station, numbered in sequence in station order. Each KOT prints with the station name when the outlet has more than one station. The response keeps `ticket` (the first) and adds `tickets` (all). A cancel ticket goes to the station of the KOT the item was on.
- **Ticket states** on `kitchen_tickets.kds_status`: `new → preparing → ready → served`, with `preparing_at`, `ready_at`, `served_at`. Each tap moves one step forward and names the state it expects (`from`); a stale tap gets 409 `Someone already moved KOT 12. The board is up to date.` **Undo** moves back one step from Preparing or Ready. A cancel ticket shows on the board until the cook taps **Got it** (served).
- **Late**: a New or Preparing ticket is late once its age reaches the station's target. Ages use the server clock (so the test clock moves them).
- **Roles**: new staff role `kitchen` with the single permission `kds.use` (the board only). Managers and owners also have `kds.use`. Cashiers and waiters get 403 `Cashiers cannot use the kitchen display. Ask a manager or owner.` Station settings need `menu.manage` (owner).
- **Waiters see Ready**: each sent line on the order screen shows its KOT state (Preparing, Ready, Served) as icon + word.
- **Audit**: station and category-station changes write `kds.stations_changed` and `menu.category_station` to the activity log. Ticket taps are not audited (like sends).
- **Limits**: 120 ticket taps a minute per staff member; at most 20 open live connections per outlet.

### 5.2 API (all under `/api`, POS cookies)
| Method and path | Who | What |
|---|---|---|
| `GET /kds/board?station=kitchen` | `kds.use` | `{ station, stations, now, tickets[] }`; a ticket has `id, kind, number, table, staff, createdAt, status, ageSeconds, late, lateMinutes, lines[{qty,name,variant,addons,note,cancelled}]` |
| `GET /kds/stream?station=kitchen` | `kds.use` | Server-Sent Events: `board` event with the same body at once and whenever it changes (checked every second), comment ping every 15 s |
| `POST /kds/tickets/:id/advance` `{from}` | `kds.use` | one step forward; works on the hub offline |
| `POST /kds/tickets/:id/undo` `{from}` | `kds.use` | one step back |
| `GET /kds/stations` | any PIN | stations and categories with their station |
| `PUT /kds/stations` `{stations:[{code,name,lateMinutes}]}` | `menu.manage`, online | replace the outlet's stations (kitchen is always kept) |
| `PUT /kds/categories/:id/station` `{station}` | `menu.manage`, online | set a category's station |

### 5.3 Screens
- `/kds` (and `/kds?station=bar`): full-screen board outside the POS shell, with a top bar (station tabs, clock, live state, **Turn on sound** / **Mute**, **Stations** for owners, **Switch user**). Desktop: three columns New, Preparing, Ready. 360 px: one column with a New / Preparing / Ready segmented switch showing counts. Cards: KOT number, table, time sent, waiter, live mm:ss timer, lines with notes; cancelled lines struck through; a cancel ticket is a `--danger` tinted card with "Cancel". Late cards get an `--accent` border and a **Late** chip with an icon. The whole card is the tap target (≥ 44 px), labelled "Start KOT 12", "Mark KOT 12 ready", "Mark KOT 12 served".
- Sound: a short tone made in the browser (no audio file) on each new KOT, after one tap on **Turn on sound**; the choice is kept on the device.
- Live state: "Live" while the event stream is open; "Reconnecting…" (and a 5-second refresh) when it drops.
- `/kds/stations` (owner, online): stations list (name, late target) and categories with a station select.
- Kitchen staff land on `/kds` after their PIN; the POS nav shows **Kitchen** to roles with `kds.use`.

### 5.4 Hub and sync
- The hub serves `/kds` and the same API and event stream from SQLite; a phone or kitchen tablet pairs with the code as waiters do. Status changes are written to `kitchen_tickets` and reach the cloud with the next push; stations and category stations come down with the catalog.
- The SQLite migration drops the `kitchen_tickets` sync triggers so they are rebuilt with the new columns.

### 5.5 Tests
Unit/API (`src/api/kds.test.ts`): split per station and numbering, cancel ticket station, status flow and stale taps, undo, late with the test clock, SSE first event and update after a tap, roles (waiter/cashier 403, kitchen 403 on orders), station settings and audit, RLS across restaurants, rate limit. Hub (`src/hub/kds-hub.test.ts`, also in the Windows job): offline send → board → advance → served, then sync to the cloud. Browser (`tests/e2e/kds.spec.ts`): kitchen PIN lands on the board, new KOT appears live, tap through to served, late chip with the test clock, waiter sees Ready, 1366 px and 360 px with axe.

## 6. Support and usage health
Branch `feat/v2-support`.
- **Help** button in the POS status bar: subject, message, optional screenshot (captured client-side, PNG ≤ 2 MB) and the last 200 client log lines attached automatically (no PINs or tokens). Creates `support_tickets` (restaurant, outlet, staff, status open|waiting|closed) and `support_messages`.
- **Admin inbox** `/admin/support`: list with status, restaurant, age; detail with thread, attachments, reply (emailed to owner when `SMTP_URL` is set), change status. Owner sees replies under Help.
- **Usage health score** 0–100 per restaurant, daily: activity (bills vs its 14-day average), errors (print failures, sync errors), offline time (heartbeat gaps in trading hours). Shown on the dashboard and detail.
- **Quiet alerts**: restaurants with no bill for 2 trading days or score < 50 appear in "Need attention" and in a daily admin email when `SMTP_URL` is set.
- Tests: ticket flow with attachments and size limits, RLS, score maths, alert rules with the test clock.

## 7. Extra POS features
Branch `feat/v2-pos-extras` (may split into two branches).
- Customer profiles (phone, name, visits, spend) attached at order or bill; visit history.
- Loyalty points: earn per ₹100 (configurable), redeem as a discount with approval rules as v1 discounts.
- Coupons (code, % or ₹, min bill, validity, uses) and happy-hour discounts (days, time window, categories).
- Tips and service charge (percent, optional, shown on the bill; service charge taxed per GST rules as a separate line).
- Split bill by item into several bills with their own invoice numbers.
- 58 mm printer profile (32 columns) next to 80 mm.
- Daily closing report PDF (server-rendered) and CSV export for every report.
- Inventory: stock items with units and counts, simple recipes (item → ingredients), deduction on bill, low-stock alert list.
- Tests per feature (unit maths, API, browser at 1366 and 360 px, hub offline for bills with these features, Windows job).

---

## Release (after all 7)
Full suite on main; update USER_GUIDE, ADMIN_GUIDE, DEPLOY; `docs/DEMO.md` with two restaurants; installer build; release v1.1.0; `docs/LAUNCH_SUMMARY.md`. No deploy.
