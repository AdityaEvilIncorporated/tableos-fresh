# TableOS launch summary

Status on 13 Dec 2026: the full scope in the brief and spec is built and tested. Nothing is deployed. The work sits in
four stacked pull requests; once you merge them, one workflow run publishes GitHub Release v1.0.0.

## What is built
| Area | What it does |
|---|---|
| Control center | Admin sign-in with password and authenticator code; add a restaurant with its outlet and a 7-day owner invite link (emailed when email is set up); live setup checklist; suspend and reactivate. |
| Owner setup | Staff with 4-digit PINs and fixed roles (owner, manager, cashier, waiter); menu with categories, variants, add-ons, 0, 5, 12 or 18 % GST and all-or-nothing CSV import; out-of-stock marks; tables with fixed QR codes (SVG/PNG download); printer settings. |
| Orders and kitchen | Order screen for the till and waiter phones (360 px), KOTs numbered per India business day, cancel tickets with reason, move and merge tables, billed-table lock. |
| Bills and payments | GST tax invoices with CGST/SGST per rate and round-off; invoice numbers per outlet and financial year, safe under concurrency; discounts above 0 need a manager or owner PIN; cash with change, card, UPI and split payments; voids and refunds with approval. |
| QR ordering | Guest page at `/order/<table code>` (about 90 KB on a phone), staff accept or reject queue with a badge, order status for the guest. |
| Printing | 80 mm ESC/POS KOTs, cancel tickets, bills and receipts; network printers (port 9100) from the Windows app; virtual printer with on-screen previews in the browser; retry, reprint, raw download. |
| Shifts and reports | One cash shift per outlet with expected, counted and difference; daily sales, top items, payment mix and tax totals for any range up to 366 days; owner day summary on Reports, emailed at shift close when email is set up. |
| Windows app (outlet hub) | Electron app with SQLite: billing keeps working without internet and syncs when it returns, waiter phones pair over the restaurant Wi-Fi with a 6-digit code, backups every 30 minutes (14 kept), restore an outlet onto a replacement PC. |
| Extras | Activity log (`/activity`), out-of-stock banner, safe retries with `Idempotency-Key`, role table on Staff. |
| Security | Row-level security between restaurants (forced on every tenant table), restricted app database role, security headers and CSP, request size limits, limits on wrong sign-ins, admin codes, approval PINs, pairing codes and QR orders, secret scan in tests. |
| Accessibility | axe WCAG 2.1 AA and no sideways scroll on every screen and dialog at 360 px and 1366 px; keyboard shortcuts (F1, F3, F5, F6, Ctrl+K); clear error texts with the next step; loading and empty states. |
| Deploy tool | `npx go-live` creates everything on Google Cloud in Mumbai (Cloud Run, Cloud SQL, Secret Manager) with a cost estimate and dry run first; `update`, `smoke` and `teardown`. |
| Demo and guides | `npm run db:demo` (Spice Route Kitchen with a week of trade); docs/DEMO.md, USER_GUIDE.md, ADMIN_GUIDE.md, DEPLOY.md. |

## Test results
Counts from the last CI runs on the stacked branches (Linux CI with PostgreSQL 15, and the Windows job on windows-latest).

| Suite | Tests | Result |
|---|---|---|
| Unit and service tests (Vitest) | 153 | 152 passed on PR #4; the one failure (a password-shaped example in DEPLOY.md tripping the secret scan) is fixed in PR #5 |
| API acceptance (Playwright, rewritten from the locked reference tests, assertions unchanged) | 87 | passed |
| Browser end to end (Playwright, incl. full flow QR order → KOT → GST bill → payment → receipt → shift close → owner report, and WCAG AA at 360 px) | 39 | passed |
| Outlet hub (offline, sync, pairing, printing, backups, restore) | 14 | passed on Linux and Windows |
| Windows job | typecheck, unit, browser full flow against a local server, hub tests, installer build, silent install and uninstall | passed on PR #3; on PR #4 it stopped at the same unit failure, fixed in PR #5 |

## Known limits
- **Unsigned installer.** No code-signing certificate, so Windows SmartScreen warns on first run (More info > Run anyway). Buying an OV/EV certificate and adding signing to the build removes it.
- **No password reset** for owners or admins. A developer has to set a new password hash (docs/ADMIN_GUIDE.md section 4). Staff PINs are reset by the owner on Staff.
- **Empty server address in the installer until you deploy.** The first-run screen is filled from the `TABLEOS_DEFAULT_SERVER_URL` repository variable at build time. Until it is set and the installer rebuilt, type the address by hand.
- **Custom domain is manual.** `go-live` uses the `…run.app` address; `go-live update` resets `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` to it.
- **Attempt limits are per server instance** (Cloud Run runs up to 4), so the real ceiling is a small multiple of each limit.
- **Day summary email** goes out at each shift close, not on a clock; two shifts in a day send two emails.
- **Version numbers.** The release, installer and Windows app are 1.0.0; the server's `/api/version` still answers `0.1.0` because a locked acceptance test pins it.
- **Not built (out of scope in the spec):** payment gateway, subscriptions, inventory and recipes, loyalty, multi-outlet reports, sales pipeline, kitchen display, USB/Bluetooth/58 mm printers, SMS or WhatsApp.
- **Not yet checked on real hardware:** a physical network printer and a real outlet PC. Run docs/hardware-test-checklist.md once per outlet.

## Your steps

### 1. Merge the pull requests (GitHub, about 5 minutes)
Merge in this order: #2 Hardening, #3 Testing, #4 Demo data and guides, #5 Launch summary and release. Each is stacked on the
one before. After merging one, click **Delete branch**; GitHub then moves the next PR onto `main`. Wait for its checks to go
green before merging it.

### 2. Publish Release v1.0.0 (one click, about 25 minutes of build time)
GitHub → Actions → **Release** → Run workflow → branch `main`, tag `v1.0.0` → Run. It checks the commit is on `main`, builds
`TableOS-Setup-1.0.0.exe` on windows-latest (installs and uninstalls it as a check), zips the source, and creates the release
with the notes in `docs/releases/v1.0.0.md` and `.sha256` checksums.

If you want the release's installer to have your server address filled in, do steps 3 and 4 first and run this step after.
Otherwise the release installer works fine; owners type the address once on the first-run screen.

### 3. Deploy (Google Cloud Shell, about 30 minutes)
Full detail in docs/DEPLOY.md.
1. Google Cloud console: create a project (for example `my-tableos`) and note your billing account ID.
2. Cloud Shell:
   ```sh
   nvm install 22 && nvm use 22
   git clone https://github.com/AdityaEvilIncorporated/tableos-fresh.git tableos && cd tableos   # or unzip the release's source zip
   npm ci
   npx go-live --billing-account <BILLING-ID> --project my-tableos                                  # plan and monthly cost, creates nothing
   npx go-live --billing-account <BILLING-ID> --project my-tableos --apply --admin-email <your email>
   ```
3. Keep the printed `TableOS is live at https://…run.app` address and open the `Admin setup link` within 24 hours: set your
   admin password and add the authenticator.
4. `npx go-live smoke --url https://…run.app` must pass.
5. Optional email (invites and day summaries): put your SMTP URL into Secret Manager yourself as in docs/DEPLOY.md section 5.
   You type it in Cloud Shell; it never goes into the repository or a chat.

Never run `npm run db:seed` or `npm run db:demo` against the live database.

### 4. Point the Windows app at your server
GitHub → Settings → Secrets and variables → Actions → **Variables** → New: `TABLEOS_DEFAULT_SERVER_URL` = the live address.
Then Actions → **Windows app** → Run workflow on `main`, and download the `TableOS-Setup` artifact (or run step 2 now).

### 5. Use it
1. Control center (`/admin/login`) → `Add restaurant` → send the owner the invite link.
2. Owner accepts the invite, then follows docs/USER_GUIDE.md: staff and PINs, menu (or CSV import), tables and QR codes,
   printer. The checklist in the control center shows when the restaurant is ready.
3. Each day: cashier opens a shift, staff take orders (till, waiter phones or guest QR), bills are paid, the cashier closes the
   shift, the owner reads Reports.
4. Outlets that need offline billing install the Windows app on the billing PC, sign in as the owner, `Connect this PC`, allow it
   through the firewall on private networks, set the printer IP on **Printer**, `Test print`, then run
   docs/hardware-test-checklist.md.
5. To try everything first without real data: run docs/DEMO.md on a local copy or a separate test project.

### 6. Before onboarding real restaurants
Go through docs/release-checklist.md: have your CA check a sample GST invoice, run the hardware checklist, set a billing budget
alert in Google Cloud.
