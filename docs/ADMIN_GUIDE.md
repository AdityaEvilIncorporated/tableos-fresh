# TableOS admin guide

For the people who run TableOS itself (the **control center admin**): onboarding restaurants, helping owners, suspending
accounts and looking after the server. Setting up the server for the first time is in docs/DEPLOY.md.

## 1. Your admin account
- The first admin is created by `go-live` (`--admin-email you@example.com`), which prints
  `Admin setup link: https://…/admin/setup/<token> (valid 24 hours)`.
- Open the link → **Set up admin account**: choose a password, scan the QR code with an authenticator app (Google Authenticator,
  Microsoft Authenticator, 1Password and so on), enter the 6-digit code → `Set up account`.
- Sign in at `/admin/login` (**Admin sign in**): email and password, then the code from the app. After 10 wrong codes from one
  address in 15 minutes, sign-in is refused for a while.
- **Another admin, or a lost authenticator**: run the migration job once with the admin's email and a new random token. In Cloud Shell:
  ```sh
  TOKEN=$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=')
  gcloud run jobs execute tableos-migrate --region asia-south1 --project <project> --wait \
    --update-env-vars ADMIN_EMAIL=other.admin@example.com,ADMIN_SETUP_TOKEN=$TOKEN
  echo "https://<your TableOS address>/admin/setup/$TOKEN"
  ```
  The link is valid 24 hours. For an existing admin it sets a new password and authenticator. The email must not belong to an owner.
- Locally (a test database) the same is `npm run admin:create -- --email you@example.com` (add `--role support` for a support admin).
- Easier for every admin after the first: **Admins** → `Add admin` (super admins only), see section 8.

## 2. Onboarding a restaurant
1. **Restaurants** → `Add restaurant`. Fill in Name, Address, GSTIN (15 characters), FSSAI number (14 digits), Owner email and
   Outlet code (1–4 capital letters or digits, suggested from the name; it starts every table code and invoice number, so it
   cannot be changed later).
2. `Create` shows `Restaurant created` and the owner's invite link (valid 7 days) with `Copy invite link`.
   - If email is set up (`SMTP_URL`, see docs/DEPLOY.md) the link is also emailed to the owner.
   - If not, the page says `Email is not set up`: send the link to the owner yourself (WhatsApp, email).
3. The owner opens the link, sets a password and PIN, and follows the user guide (docs/USER_GUIDE.md, section 1).
4. Follow progress on the restaurant's page. The **Setup checklist** shows `Menu`, `Tables`, `Staff`, `Printer` and `First bill`
   as `Pending` or `Done`, worked out live each time you open it.
   - Printer is Done once the owner ran `Test print` on **Printer** settings and it succeeded.
   - Until the restaurant is live, **Go-live checks** list the owner's setup wizard checks (details, GSTIN or not registered, a
     priced item, a table, owner PIN, printer, test bill, plus optional staff and Windows app) as `Done`, `Needed` or `Optional`.
     The owner presses `Go live` in their wizard (`/setup`); that starts the trial and moves onboarding to `Live`.
5. Link expired or lost? Open the restaurant → `New invite link`. Older links stop working.
6. **Copy setup** (restaurant page): type another restaurant's outlet code under `Copy from`, tick what to copy (Menu, Table
   layout, Kitchen stations, Printer settings) → `Copy setup`. Tables get this outlet's own codes; staff and PINs are never
   copied. Super admins and the assigned onboarding agent can do this; it is in the admin audit log.
7. **Onboarding board** (`Onboarding board` in the control center bar): every restaurant from draft to live, and those
   confirmed in the last 7 days. Each card shows the agent, stage, time in this stage, time from create to the first real bill
   (`First real bill` with the time once it happened), a blocked reason and the last activity. A card is marked `Stuck` after
   24 hours without a stage change (the assigned agent also gets one email per stage when email is set up), and a draft older
   than 30 days is marked too. The tiles show how many are onboarding, the median and average time from create to first bill
   over the last 30, the share within 20 minutes, and the most common blocked step.
   - `Resend invite` (same link), `Open` (the restaurant page, for `View as owner` and a new invite link), `Welcome kit (PDF)`
     (sign-in steps without any password, a one-page staff guide and the table QR cards), `Mark blocked` with a reason, and
     `Unblock`. Blocking and every first-week tick are in the admin audit log. Agents can act only on their own restaurants.
   - **First-week care** (live restaurants): day 1, 3 and 7 checks. Checks the data can answer (first real bill, real printer,
     no failed prints, bills on 2 days, staff using their own PINs, a shift closed every day with bills) tick themselves; tick
     the others after calling the owner (menu edits looked at, owner opened Reports, no support questions open). When every
     check is ticked, press `Go-live confirmed`.

## 3. Suspending and reactivating
`Suspend` (confirm with `Yes, suspend`) is for unpaid accounts or abuse. While suspended:
- the owner cannot sign in and new tills cannot be set up;
- tills already open can finish open bills, but new orders are refused with
  `This restaurant is suspended. You can finish open bills, but new orders are blocked.`;
- guests' QR pages say `Ordering is unavailable right now. Please ask the staff.`
`Reactivate` undoes all of it at once. No data is deleted.

## 4. Helping an owner
| Owner says | What to do |
|---|---|
| Forgot password | There is no password reset in this version (known limit). Until it is added, a developer has to set a new password hash for the owner's account. Tills already signed in keep working, and staff still switch by PIN. |
| Forgot their PIN | The owner changes any PIN on **Staff**, including their own while signed in with email and password. |
| Staff member locked out | Wait 5 minutes after 5 wrong PINs; the owner can set a new PIN on **Staff**. |
| QR ordering says unavailable | A till for the outlet must be open in a browser (it checks in every 30 seconds), or the Windows app must be online. |
| Network printer does not print from the browser | By design: network printing needs the Windows app on the outlet's network. Use Virtual or install the app. |
| Wants to move to a new billing PC | Install the app on the new PC and choose `Restore this outlet on this PC`. The old PC is disconnected. |
| Browser POS is view-only | The outlet has the Windows app connected; orders and bills are taken there. |
| A wrong bill | The cashier voids it (with manager PIN) before payment, or refunds it after. Invoice numbers are never reused. |

## 5. What every role can do
| Action | Waiter | Cashier | Manager | Owner |
|---|---|---|---|---|
| Tables, orders, send to kitchen, move/merge, cancel sent items (with reason), stock, QR orders | ✓ | ✓ | ✓ | ✓ |
| Issue bill, record payment, reprint, open/close shift | – | ✓ | ✓ | ✓ |
| Discount, void, refund | – | with manager/owner PIN | ✓ | ✓ |
| Reports and activity log | – | – | ✓ | ✓ |
| Menu, tables, staff, printer, QR code downloads | – | – | – | ✓ |

Roles are fixed; they cannot be edited.

## 6. Data and privacy
- Every restaurant's rows carry its id, and PostgreSQL row-level security lets the app's database user see only the signed-in
  restaurant's rows. The control center uses a separate owner connection.
- Passwords, PINs and invite tokens are stored only as salted hashes. Guests ordering by QR give no personal details.
- The activity log cannot be changed or deleted by the app.
- Backups: 30 daily Cloud SQL backups, 7 days of point-in-time recovery and a nightly export to a second Indian region that is
  restored and checked every night. The Windows app also keeps its own 14 local backups. What we tell restaurants:
  docs/data-protection.md.
- Every export and download of a restaurant's data is logged (the owner's activity log or the admin audit).

## 7. Looking after the server
- **Health**: `https://<address>/health` answers `ok`; `npx go-live smoke --url https://<address>` runs all smoke checks.
- **Logs**: Google Cloud console → Cloud Run → `tableos` → Logs. Email failures show there too (each email is tried 3 times, 5 minutes apart).
- **New version**: `npx go-live update --project <project>` (plan), then with `--apply` (build, migrate, deploy, smoke check).
  See docs/go-live.md.
- **Database by hand** (rarely needed, super admins only): first write why under DB health → Direct database access (kept in
  the admin audit), then Cloud SQL → `tableos-db` → Cloud SQL Studio with your own Google account. Change data only with care;
  the activity log will not record it.
- **Database care**: docs/DB_RUNBOOK.md (daily look, alerts, retention, password rotation).
- **Costs**: `go-live` prints a monthly estimate; check Billing in the Google Cloud console.

## 8. Control center: dashboard, roles and audit
**Roles.** A *super admin* can do everything. A *support* admin can see the dashboard and restaurant pages, add notes,
create invite links and use View as owner, but cannot add, suspend or reactivate restaurants, read the audit log or manage admins
(those buttons are hidden and the server refuses them with `Only super admins can do this. Ask a super admin.`).

**Dashboard** (**Restaurants**). Totals for today across all restaurants (restaurants, live now, orders, sales, need attention),
then one row per restaurant with:
| Column | Meaning |
|---|---|
| Health | `Healthy`; `Attention` (a failed print not yet followed by a good one, or errors in 24 h); `Offline` (no till or Windows app heard from in 15 minutes); `Not live` (never); `Suspended` |
| Last heartbeat | Last time a till (browser or Windows app) checked in |
| Orders / Sales today | Orders and non-void bills with today's IST business date |
| Printer | `OK`, `Failed` (latest print failed) or `Not tested` |
| Errors (24 h) | Failed prints plus PIN lockouts in the last 24 hours |
Search by name, outlet code, GSTIN or owner email; filter by status and health; sort by any figure. The address bar keeps the
search, so you can share the link. It refreshes every 30 seconds.

**Bulk suspend / reactivate** (super admin). Tick restaurants, type a reason, then `Suspend selected` or `Reactivate selected`.
Restaurants already in that state are skipped and counted (`1 suspended, 1 already suspended.`).

**Restaurant page.** Health, setup checklist, details, outlets (tills, heartbeat, printer, Windows app), staff counts by role,
every invite with its state, internal **Notes** (only admins see them) and **Activity** (the restaurant's own log plus admin actions).

**View as owner.** `View as owner` → reason → `Open read-only view` shows the owner's tables, menu, staff (no PINs), today's sales
and recent activity. Nothing can be changed there; there is no owner session. The visit is written to the audit log and to the
owner's own activity log (`TableOS support viewed your data (read only)…`). The view stays open for 30 minutes, then start again.

**Admins** (super admin). Add an admin with email and role; copy the one-time setup link (24 hours) and send it to them. Change a
role, `Turn off` (signs them out at once and blocks sign-in) or `Turn on`, or make a `New setup link` (lost authenticator). You cannot
change your own account, and the last active super admin cannot be turned off or made support.

**Audit log** (super admin). Every control-center change: restaurant created, suspended, reactivated (with reason), invite link,
note, view as owner, admin added, role changed, turned off/on, setup link. Filter by admin email, action and dates (IST). Entries
cannot be changed or removed. Admin changes are limited to 60 a minute per admin.


## Outlets and owners with several restaurants
- **Add outlet** (super admin): open the restaurant, then **Add outlet** in Outlets. Give a name and a 1–4 character code (printed on bills and table codes). The owner can open a till there at once with their usual PIN; they add tables and staff themselves. The action is in the admin audit log.
- **An owner who already uses TableOS** and opens another restaurant: when adding the restaurant, tick **Owner already uses TableOS**. The invite link asks for their current password and a PIN for the new restaurant. Without the tick the control center refuses an email that already has an account.

## 9. Database: backups, health and restaurant data

- **Backups** (every admin): last automated backup, last off-site export and its size, the nightly check, the last restore drill,
  and alerts when any of them is missing or failed. Super admins can import a restaurant from an export here.
- **DB health** (every admin): connections, database size, largest tables and dead rows, slow queries, data check results and
  every Windows app with its health (green, amber, red), last sync, changes waiting, version and last PC backup.
  Super admins also see query text, can make a Windows app send the last 24 hours again (**Resend 24 h**), resolve sync conflicts
  with a note, and record a reason before direct database access. Each of these is in the admin audit.
- **Restaurant page → Data** (super admins): make and download an export (zip of CSV and JSON with a GST summary), archive
  (read only, owners cannot sign in), delete (can be restored for 30 days), and remove for good (only after the 30 days, with a
  fresh export and the restaurant's name typed). **Check data** runs the data checks for that restaurant now.
- **Owners** export their own data from Outlets → Data.
- What to do when something is red: docs/DB_RUNBOOK.md.

## 10. Windows app features (entitlement snapshot)
- Each Windows app gets a **signed feature snapshot** for its outlet at Connect, at Restore, and with every sync (about every
  15 seconds while online). It lists the outlet's resolved features (kill switches, plan level and packs, overrides, switches),
  the limits and the plan state. It is signed with `FEATURE_SIGNING_KEY` (Ed25519; the PC only holds the public half), and the
  PC refuses a snapshot that was edited or is for another outlet.
- A change you make on the Features tab reaches the PC at its next sync. The PC honours its snapshot for
  `FEATURE_SNAPSHOT_DAYS` (default 14) without internet, counted from when it arrived; setting the PC clock back does not extend it.
  After that the PC drops to the Basic level with a banner until it syncs; open bills and the open shift can always be finished.
- Features that need the internet (QR ordering, photo menu import, email summary) are off on the PC only while it is offline.
- Never refused at sync: a bill or shift the PC made offline that used a feature you switched off meanwhile is kept as made,
  and the outlet's activity log gets a `feature.applied_after_off` entry saying what and which feature.
- The last 50 snapshots per PC are kept in `feature_snapshots` (with the exact signed text) for support.

## 11. Restaurants without tables (Basic level)
- With **Tables, move and merge** off (Basic level, below level 3), the owner's POS takes orders by number (`Order #1`, `#2`, …)
  on the **Orders** page; new orders at real tables are refused with the plain reason, open ones can still be finished.
  The setup wizard drops the tables step and the "At least one table" go-live check.
- Switch **Printed bill** off for a counter that shows bills on screen only. With it (or **Printed kitchen ticket**) off,
  sending, billing and accepting QR orders print nothing.
- Order numbers are per outlet and business day. Up to 60 orders without a table can be open per outlet. They also work at
  every other level (takeaway) and on the Windows app offline; the cloud keeps the same order numbers after sync.

## 12. Windows app updates (signed, staged)
- **Releasing**: run the Release workflow from main as before. It signs the installer with the GitHub secret
  `UPDATE_SIGNING_KEY` (64 hex characters, the seed of an Ed25519 key) and uploads `latest.yml`, the installer, its `.sig`
  and `.blockmap` to the GitHub release. The installer build carries only the public half. Without the secret the release
  still builds, but its app does not update itself and Windows apps do not take it (the job summary says so). Keep the secret
  the same from release to release: a new key means apps built with the old key refuse updates signed with the new one.
- **Staged rollout** (`Control center > App updates`, `/admin/updates`; super admins change, other admins read). A new release
  reaches no restaurant until you start its rollout. Offer it to early restaurants only (0%), then 10, 25, 50 and 100 per cent.
  Which restaurants fall in a share is fixed per version, so raising the share keeps the earlier ones in. `Paused for everyone`
  stops it everywhere that has not installed it yet. Every change is in the audit log (`hub_update.*`).
- **Early and held restaurants**: put a pilot restaurant in `Early` (gets every running rollout, even at 0%) or a busy one `On
  hold` (no updates, for example during a wedding season), with a reason. `Back to normal` undoes it.
- The decision reaches each Windows app in its signed feature snapshot (`updates.upTo`, the newest version it may install) at its
  next sync. Apps always move to the newest release, once its rollout covers them; an app offline for long keeps its version.
- **What the PC checks before installing**: the installer's SHA-512 (from `latest.yml`) and its Ed25519 signature; no open shift;
  no unsent print jobs (queued, or failed in the last 12 hours); no open orders or bills; no billing for 15 minutes. It also keeps a
  signed copy of the version it runs and a copy of the outlet data first.
- **Rollback**: if the new version cannot start (or fails to start 3 times), the PC puts the data copy back, reinstalls the
  previous version silently and never tries that version again. A version that rolled back on a PC needs a newer release to move
  that PC on. `Windows apps by version` on the same page shows how many billing PCs run each version (from their status reports).
- Logs on the PC: `%APPDATA%\TableOS\updates\updater.log`, with `state.json` and `status.json` next to it.
- The Windows CI job runs an update drill against a local update server (`tools/updates/update-drill.ps1`): an update,
  a wrongly signed installer refused, and a broken build rolled back.
