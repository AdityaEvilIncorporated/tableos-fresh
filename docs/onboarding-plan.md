# Onboarding plan: from "yes" to the first real bill in 20 minutes

Status: plan, 13 Dec 2026. This is the single plan for onboarding. It covers the "fast onboarding" track (Part B) and the
phase 2 items that overlap it: onboarding v2 (item 3) and plans and subscriptions (item 4, only where onboarding touches it).
`docs/v2-spec.md` holds the other phase 2 items and lists item 3 and item 4 requirements as acceptance criteria for Part B;
this plan meets them (wizard steps, live checklist, resend and regenerate invites, welcome email, plan chosen at create).
Companion plan for data: `docs/database-plan.md`.

## 1. What exists today (v1, on main)

We build on these; none of them is rebuilt.

| Piece | Where | What it does now |
|---|---|---|
| Control center | `src/web/admin/Restaurants.tsx`, `src/api/routes/admin.ts`, `src/services/restaurants.ts` | Admin (TOTP) lists restaurants, creates one with name, address, GSTIN, FSSAI, owner email and outlet code, suspends and reactivates. |
| Owner invite | `issueInvite()`, `src/api/routes/onboarding.ts` | 7-day link, stored as SHA-256 of the token, emailed only when `SMTP_URL` is set; "New invite link" voids the old one. Owner sets password and 4-digit PIN. |
| Setup checklist | `CHECKS` in `src/services/restaurants.ts` | Five live rows: Menu, Tables, Staff, Printer (test print succeeded), First bill. Computed on read, no history. |
| CSV menu import | `src/services/menu-import.ts` | Header `category,item,variant,price,gst_rate,addons`, up to 1,000 rows / 1 MB, GST 0/5/12/18, all-or-nothing. |
| Tables, staff, printer | `src/services/tables.ts`, `staff.ts`, `printing.ts` | One at a time; fixed table codes `<OUTLET>-<name>`; QR SVG/PNG downloads; virtual or network printer and test print. |
| Windows app and hub | `src/desktop/main.ts`, `src/hub/*` | Connect this PC / Restore this outlet, offline billing, phone pairing, 14 local backups. |
| Seed contract | `docs/seed.md` | Demo Dhaba, Second Cafe, Fresh Bowl (not yet onboarded) and two invites; tests depend on it. |
| Email outbox | `src/server/mailer.ts` | Sends when `SMTP_URL` is set, 3 tries 5 minutes apart. |

## 2. The target and how we measure it

- **Target: 20 minutes or less of on-the-day time**, from the agent pressing `Create restaurant` to the first real (non-test)
  bill being paid. Data collection before the visit (section 5) is not on the clock, and that is deliberate: the fastest
  onboarding is one where nothing is typed on the day.
- **Measured, not estimated.** Each stage stores its start and finish time (section 10). The onboarding board shows time per
  stage and the average "created to first real bill" for the last 30 restaurants. A stage that blows its budget turns amber.
- **Stretch:** 12 minutes when the restaurant uses a template with no menu changes and a browser (virtual) printer.

## 3. Roles

| Role | Who | Can | Cannot |
|---|---|---|---|
| Super admin | TableOS staff (founders) | Everything below, plus manage admin accounts, plans and templates, permanently delete data. | Read owner passwords or PINs (they are hashed). |
| Support admin | TableOS support | Everything an agent can, plus suspend/reactivate, change plans, read-only "view as owner" on any restaurant. | Delete data, manage admins. |
| Onboarding agent | Field or phone agent (new admin role `agent`) | Create restaurants, use templates, import menus, bulk-create tables and staff, resend/reset invites, read-only view of restaurants they are assigned to, mark first-week checks. | Suspend, change plans after go-live, export or delete data, see other agents' restaurants except read-only on the board. |
| Owner | Restaurant owner | Their wizard, all setup screens, "Go live". | Anything in the control center. |

Agents are admin accounts with TOTP like today's admin. Roles live in the `admin_accounts` table from phase 2 item 1
(`super_admin`, `support`); this plan adds `agent` to that role list. Every admin action writes the admin audit log (phase 2 item 1).

## 4. The journey at a glance

```
Before the visit (remote, any day)            On the day (the 20-minute clock)                        After
-------------------------------------------   ------------------------------------------------------  ---------------------
Yes -> collect data on WhatsApp -> prepare     Create -> owner joins -> review menu/tables/staff ->     Day 1, 3, 7 checks
draft restaurant (menu, tables, staff ready)   printer test -> test order and bill -> Go live ->        -> "Go-live confirmed"
                                               first real bill
```

Stages stored per restaurant (in this order): `draft` → `created` → `owner_joined` → `setup` → `test_bill_done` → `live` →
`confirmed`. `blocked` is a flag on any stage, with a reason, not a stage of its own.

## 5. What we collect and the fastest way to get each

Collected **before the visit** over WhatsApp or a call, using a one-page "What we need" message the agent sends from the
board (copy button, plain text, works without email).

| Data | Needed for | Fastest way | Fallback | When |
|---|---|---|---|---|
| Restaurant name, city, address | Bills, create form | Owner's Google Maps link or visiting card photo; agent types it | Ask on the day | Before |
| Owner name, phone, email | Invite | WhatsApp contact card | Phone-only owner: email optional, invite by WhatsApp link (section 7.1) | Before |
| GSTIN | Tax invoice header, state code for CGST/SGST | Photo of GST certificate or bill; we validate the 15-character format and that the first two digits match the address's state | Optional at create; required before "Go live" unless the owner ticks "Not registered for GST" | Before |
| FSSAI number | Bill footer (legal requirement for food businesses) | Photo of FSSAI licence on the wall | Optional at create, required before "Go live" | Before |
| Menu | Ordering and billing | In order of speed: (1) their existing POS or spreadsheet export (CSV/Excel), (2) a Swiggy/Zomato-style list the owner copies from their own partner app or menu card text and pastes, (3) photo or PDF of the printed menu, extracted for review, (4) template sample menu edited on the day | Type it in Menu | Before (import and review remotely) |
| GST rate per item | Bills | Template default by category (food 5 %, packaged/aerated 18 %, etc.), owner confirms only the exceptions | — | Before |
| Tables | Floor, QR codes | "How many tables and what do you call them?" → `T1-T20`, `F1-F6` ranges | Add on the day | Before |
| Kitchen stations | KOT routing (and KDS, phase 2 item 5) | Template default (kitchen, bar) | Single "Kitchen" | Before |
| Staff names and roles | PINs | WhatsApp list "Name - role" pasted into bulk staff | Owner adds later; only the owner is needed to go live | Before |
| Printer model and connection | Printer profile (80 mm or 58 mm, USB/network) | Photo of the printer label; we map model to profile from a known-model list | Virtual printer for go-live, real printer within day 1 | Before |
| Billing PC / Wi-Fi | Windows app, hub, phone ordering | Photo of the router label (Wi-Fi name only, never the password in our system); "Is the billing PC on the same Wi-Fi?" | Browser POS on any device | Before / on the day |
| Payment modes taken | Payment buttons | Ask: cash, card, UPI | All three on | Before |
| Service charge, packaging charge | Bill settings | Ask yes/no and % | Off | Before |
| Plan | Limits and trial | Agent picks from the plan table (phase 2 item 4) | Default trial plan | At create |

What we never collect: owner passwords, card or bank details, Wi-Fi passwords, Aadhaar or PAN images. Photos of GST/FSSAI
certificates are used for typing and not stored.

## 6. Time budget on the day

Assumes the pre-visit data is in a **draft** (section 7.1). Times are wall-clock with owner and agent together (or on a
video call).

| # | Step | Who | Budget | Running total | How it stays fast |
|---|---|---|---|---|---|
| 1 | Open the draft and press `Create restaurant` | Agent | 1 min | 1 | Everything pre-filled; one click creates restaurant, outlet, tax settings, tables, menu, staff, invite. |
| 2 | Owner opens invite (QR scan or WhatsApp link), sets password and PIN | Owner | 2 min | 3 | QR on the agent's screen; password rule is "10 characters", nothing else. |
| 3 | Wizard: confirm details, GST, service charge | Owner | 2 min | 5 | Pre-filled; owner only confirms. |
| 4 | Wizard: review menu | Owner | 5 min | 10 | Only flagged rows need attention (price looks wrong, GST missing, duplicate). |
| 5 | Wizard: review tables, print QR sheet | Owner | 1 min | 11 | Already created from the range; one PDF. |
| 6 | Wizard: staff and PINs | Owner | 2 min | 13 | Already created; PINs generated and shown once on a printable slip. |
| 7 | Printer test (or choose virtual) | Agent + owner | 3 min | 16 | Readiness page (Part B 7) with fix tips; virtual is always a valid choice to go live. |
| 8 | Test order and test bill (training mode) | Owner or cashier | 2 min | 18 | Pre-picked item; does not use a real invoice number (section 8). |
| 9 | `Go live` | Owner | 0.5 min | 18.5 | Go-live checklist is green or shows exactly what is missing. |
| 10 | First real bill | Cashier | 1.5 min | 20 | Next real customer. |

If the menu was not prepared before the visit, step 4 becomes "pick template and import" and the budget is 30 minutes;
the board marks the restaurant "unprepared" so the averages stay honest.

## 7. Before the visit

### 7.1 Draft restaurant (new)
- The one-click create form (Part B 1) can be **saved as a draft** without the owner present. A draft is a real restaurant row
  in status `draft`: no invite is sent and it cannot sign in. All setup (menu import, tables, staff, printer profile) can be
  done on a draft by the agent, through the same services the owner uses.
- Create form fields: restaurant name, owner name, owner phone, owner email (optional when phone is given), city, address,
  GSTIN (optional), FSSAI (optional), outlet name, outlet code (suggested, as today), plan, template.
- `Create restaurant` on a draft moves it to `created`, issues the invite and shows: the link, a QR code of the link, and a
  WhatsApp share link (`https://wa.me/<phone>?text=<message with link>`). Email goes too when `SMTP_URL` is set.
- Today's form requires GSTIN and FSSAI; v2 makes both optional at create and moves the check to the go-live gate. The v1
  acceptance tests for the create form stay as they are (they send both fields); new tests cover the optional case.

### 7.2 Templates
Five built-in templates, editable and extendable by super admins (stored as JSON in a `onboarding_templates` table, versioned;
a restaurant records which template version it came from):

| Template | Sample menu | Tables | Stations | Printer profile | Staff roles |
|---|---|---|---|---|---|
| Cafe | ~25 items: coffee, tea, shakes (5 %), sandwiches, desserts; packaged water 18 % | T1-T10 | Kitchen, Bar | 80 mm | Owner, cashier, 2 waiters |
| Dhaba | ~40 items: tandoor, curries half/full variants, breads with add-ons, lassi | T1-T20 | Kitchen, Tandoor | 80 mm | Owner, cashier, manager, 3 waiters |
| Fine dining | ~50 items with variants and add-ons, mocktails | T1-T15, P1-P4 | Kitchen, Bar | 80 mm | Owner, manager, cashier, 4 waiters |
| QSR / counter | ~20 items, combos | C1-C4 (counter tokens) | Kitchen | 58 mm | Owner, 2 cashiers |
| Bar | ~40 items: food 5 %, mocktails and soft drinks 18 %; alcohol items marked "outside GST" (state VAT) and flagged for owner review | T1-T12, B1-B6 | Kitchen, Bar | 80 mm | Owner, manager, cashier, 3 waiters |

GST rates in samples are defaults for review, not tax advice; the menu review step shows rate per item. Alcohol is outside
GST; v1 has no VAT handling, so the Bar template marks those items and the go-live gate warns until state VAT support exists
(listed as a known limit, not built in this track).

### 7.3 Menu import paths
All paths end in the **same review screen** and the existing all-or-nothing save (`planImport` grows; it is not replaced):
1. **CSV or Excel** upload (first sheet of .xlsx). Column mapping screen guesses from header names (`Item Name`, `Rate`,
   `Price (Rs)`, `Tax %` …) and remembers the mapping per agent.
2. **Paste from a spreadsheet** (tab-separated text from Excel/Google Sheets).
3. **Paste a list** in "Swiggy/Zomato style": lines like `Paneer Butter Masala ₹280`, category headings on their own line,
   `Half/Full` variants in brackets. Parsed by rules, no AI needed. We do not scrape aggregator sites; the owner copies text
   they already have.
4. **Photo or PDF** of a menu: sent to an extraction step that returns rows in the same shape. The review screen shows a fixed
   banner: "These items were read from a photo. Check every name and price before saving." Save stays disabled until the
   reviewer ticks "I checked every row". Extraction runs only when an extraction key is configured on the server; without it
   the option shows "Photo import is not set up on this server. Paste or upload a file instead." No keys in the repo.

Review screen checks: duplicate names in a category, price zero or above ₹1,00,000, price that is 10× the category median
(likely a typo), missing GST rate (filled from category default, shown in amber), variant without a price, unknown GST rate.
Each row can be fixed inline. A downloadable sample CSV and sample Excel file sit next to the upload button.

### 7.4 Bulk setup
- Tables: ranges `T1-T20`, lists `F1, F2, P1-P4`, seats per range. Plan limits (phase 2 item 4) are not applied to tables.
- QR sheet: one A4 PDF, 12 per page, each with table name, the restaurant name and "Scan to order"; table codes stay as today.
- Staff: paste "Name - role" lines; PINs generated (unique per outlet, not sequential, not 0000/1234 style) and shown once on a
  printable slip. Plan staff limits apply.
- Copy setup from another restaurant or outlet: menu, tables layout, stations, printer profile, staff roles (not staff people
  or PINs). Copying across restaurants is an admin action and is audited; within a restaurant it is the owner's
  "copy menu to outlet" from phase 2 item 2.

## 8. On the day: the owner wizard

Mobile first (360 px), same design tokens as the POS. Steps:
1. Confirm details (name, address, GSTIN or "Not registered for GST", FSSAI).
2. Tax and charges: prices include GST or not, service charge on/off and %, packaging charge.
3. Review menu (flagged rows first).
4. Review tables, download QR sheet.
5. Staff: add or edit, print PIN slip.
6. Printer: test print, or "Use virtual printer for now".
7. Test order and bill.
8. Go live.

- Every step has one line of plain help text ("This is the name printed on every bill.").
- Progress is saved on the server after each step, so the owner can stop and resume on any device after signing in.
- Agents and support can open the wizard read-only ("view as owner", audited, phase 2 item 1).
- **Training mode for the test order:** the test order and bill are flagged `is_test`, numbered from a separate `TEST-` series,
  print "TEST - NOT A TAX INVOICE", are left out of reports, tax totals, shifts and sync counters, and are removed at
  `Go live`. Real invoice numbers start at 1 for the first real bill. This keeps the "invoice numbers are never reused" rule.

## 9. Go-live checklist and gate

`Go live` is enabled only when every required row is green; optional rows show as warnings.

| Check | Required | Source |
|---|---|---|
| Restaurant details complete (address, FSSAI) | Yes | restaurant row |
| GSTIN valid, or "Not registered for GST" ticked | Yes | restaurant row |
| At least one menu item with a price and GST rate | Yes | existing `menu` check |
| At least one table (or counter token) | Yes | existing `tables` check |
| Owner PIN set | Yes | staff row |
| Printer: test print succeeded or virtual chosen | Yes | existing `printer` check, extended |
| Test bill done | Yes | `is_test` bill exists |
| At least one non-owner staff member | No (warning) | existing `staff` check |
| Windows app connected (if the outlet will bill offline) | No (warning) | `outlets.hub_terminal_id` |
| Alcohol items without VAT support | No (warning) | Bar template flag |

The existing five-row checklist in the control center stays and gains these rows; "First bill" now means first real bill.

## 10. Onboarding board (admin and agents)

- One row per restaurant in `draft` to `live` (and `confirmed` within the last 7 days): name, agent, stage, time in stage,
  total time, blocked step with reason, last activity.
- One-click actions: resend invite (same link), reset owner link (new link, old one stops), copy WhatsApp message, open the
  wizard read-only (audited), mark blocked/unblocked with a reason.
- Stuck alerts: no stage change for 24 hours while not `live` → amber on the board and an email to the assigned agent when
  `SMTP_URL` is set.
- Summary tiles: restaurants in onboarding, average and median time from create to first real bill (last 30), share within
  20 minutes, most common blocked step.
- Data: a new `onboarding` table per restaurant (stage, assigned agent, `stage_started_at`, per-step finished timestamps,
  blocked reason, template id and version). Stage changes are written by the services that already do the work (e.g. first
  real bill sets `live` → board shows "First real bill at 14:32").

## 11. Hardware and network readiness page

Public to the signed-in owner and agent, linked from wizard step 6:
- Printer test (existing test print) with tips per failure: "Printer not found at 192.168.1.50: check it is on and on the same
  Wi-Fi, print its self-test page to see its address."
- Phone to hub check: phone opens the page from the hub's address; shows "Connected to billing PC" or tips.
- QR scan test: shows a test QR; scanning it opens a "QR works" page.
- Browser check (supported browser, screen size) and Windows installer download link with the server address to type.

## 12. Welcome kit and first-week care

- Welcome kit PDF, generated at `Create restaurant` and again at `Go live`: owner sign-in steps (address, their email, "use
  the password you chose", never a password), the table QR sheet, a one-page staff quick guide (PIN switch, send to kitchen,
  bill, payment), support phone and email. Emailed when `SMTP_URL` is set; always downloadable from the board.
- First-week care list on the board for each live restaurant:
  - Day 1: first real bill done? printer working (real, not virtual)? any errors?
  - Day 3: bills on at least 2 days? menu edits since go-live (signals missing items)? staff using their own PINs?
  - Day 7: shift closed every day? owner opened Reports? any support tickets open?
  Each check is computed where possible and ticked by the agent otherwise. All done → `Go-live confirmed`.

## 13. Plans and trial during onboarding (overlap with phase 2 item 4)

- The plan is chosen at create; the default is the trial plan.
- Trial clock starts at `Go live`, not at create, so slow onboarding does not eat the trial; a draft older than 30 days is
  flagged on the board.
- Plan limits (outlets, staff, tills) are checked by bulk setup and the wizard with a plain message and a "Ask TableOS to
  change your plan" link; tables are not limited.

## 14. Rollback plan

| Problem on the day | What we do | Data effect |
|---|---|---|
| Printer will not work | Go live on the virtual printer and handwritten KOT; fix printer on day 1 | None |
| Billing PC / Windows app will not install | Browser POS on any device; install later | None |
| Internet is down | Windows app works offline if already connected; otherwise postpone or bill on paper and enter later | None |
| Menu is badly wrong after import | Before first real bill: `Start over` on the menu (owner or agent, audited) deletes catalog rows and re-imports | Catalog only |
| Owner changes mind before first real bill | `Back to setup` (stage returns to `setup`); restaurant can be archived from the control center | None |
| Owner changes mind after real bills | No rollback of bills (tax records). Suspend, then archive with export (see database-plan.md, tenant data tools) | Kept for the legal retention period |
| A release breaks onboarding | Previous Cloud Run revision (`gcloud run services update-traffic --to-revisions`), migrations are backward compatible (database-plan.md) | None |

Go-live is reversible only until the first real bill; after that we fix forward.

## 15. Build order this plan implies (Part B)

1. One-click create with drafts, invite QR and WhatsApp link (B1).
2. Templates table and five templates (B2).
3. Menu import paths and review screen (B3).
4. Bulk tables, QR sheet PDF, bulk staff with PIN slip, copy setup (B4).
5. Owner wizard with training mode and go-live gate (B5).
6. Onboarding table, board, stuck alerts, timing summary (B6).
7. Readiness page (B7).
8. Welcome kit PDF (B8).
9. First-week care and `confirmed` (B9).

Each ships with unit, API and browser tests at desktop and 360 px, keeps the v1 acceptance tests unchanged, adds role checks
and audit entries for every new admin endpoint, and rate-limits public endpoints (invite QR, readiness checks).

## 16. Decisions made in this plan

- 20-minute clock = create to first real bill; pre-visit data collection is outside it and measured separately.
- Drafts are real `restaurants` rows with status `draft` so all setup services work unchanged.
- GSTIN and FSSAI move from create-time to the go-live gate; "Not registered for GST" is an explicit choice.
- Test bills use training mode (`is_test`, `TEST-` series) so real invoice numbering starts clean.
- Onboarding agent is a new admin role, narrower than support.
- Photo/PDF extraction is optional, off without a server key, and always needs a human tick before saving.
- No aggregator scraping; pasted text only.
- Trial starts at go-live.
