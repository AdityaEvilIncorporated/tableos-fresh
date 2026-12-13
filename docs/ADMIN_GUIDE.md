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
- Locally (a test database) the same is `npm run admin:create -- --email you@example.com`.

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
5. Link expired or lost? Open the restaurant → `New invite link`. Older links stop working.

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
- Backups of the cloud database are Cloud SQL's automatic daily backups (7 days kept). The Windows app also keeps its own 14 local backups.

## 7. Looking after the server
- **Health**: `https://<address>/health` answers `ok`; `npx go-live smoke --url https://<address>` runs all smoke checks.
- **Logs**: Google Cloud console → Cloud Run → `tableos` → Logs. Email failures show there too (each email is tried 3 times, 5 minutes apart).
- **New version**: `npx go-live update --project <project>` (plan), then with `--apply` (build, migrate, deploy, smoke check).
  See docs/go-live.md.
- **Database by hand** (rarely needed): Cloud SQL → `tableos-db` → Cloud SQL Studio, database `app`, user `tableos`
  (password in Secret Manager → `tableos-database-url`). Change data only with care; the activity log will not record it.
- **Costs**: `go-live` prints a monthly estimate; check Billing in the Google Cloud console.
