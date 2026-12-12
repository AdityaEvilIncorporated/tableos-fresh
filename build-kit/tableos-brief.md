# TableOS (slug: tableos)

## Summary
A point of sale (POS) for dine-in restaurants in India, plus a control center for onboarding and managing those restaurants. The POS runs as a Windows app that works without internet (the outlet's local hub), and also in a browser. Customers can order by scanning a table QR code. The first version must be ready to onboard real restaurants. Target: complete, tested and ready to go live by 17 December 2026.

## Users
- Control center admin: creates and manages restaurants.
- Owner: manages menu, tables, staff and reports.
- Manager: runs shifts, approves discounts, voids and refunds.
- Cashier: takes orders, bills and records payments.
- Waiter: takes orders and sends them to the kitchen.
- Customer: orders from a table by QR code, without an account.

## Platforms
- Windows app on the billing PC. It is the local hub for the outlet.
- Waiter phones: browser, connected to the hub over local Wi-Fi.
- Browser version of the POS, hosted online.
- Control center: browser.
- QR ordering: mobile browser, needs internet.

## MVP features
1. Restaurant onboarding (control center)
   - Admin creates a restaurant with name, address, GSTIN, FSSAI number and owner email.
   - A checklist shows menu, tables, staff, printer and first bill as pending or done, updating automatically as each is completed.
   - Admin can suspend and reactivate a restaurant. Suspension reaches the Windows app at its next sync and never interrupts an open bill.
2. Logins and roles
   - Admin signs in with two-factor authentication (TOTP). There is no public signup.
   - Owner signs in with email and password (owner invited by the admin by email link).
   - Staff switch user by PIN. In the Windows app this works offline.
   - A waiter cannot apply discounts, void bills or open reports.
3. Menu and tables
   - Owner adds categories, items, prices, variants and add-ons.
   - Owner imports a menu from a CSV file and sees errors by row number.
   - Staff can mark an item out of stock, and it can no longer be ordered.
   - Owner creates tables and sees each as free, occupied or billed.
4. Orders and kitchen tickets
   - Staff add items and notes to a table and send them to the kitchen.
   - Later additions produce a ticket with only the new items.
   - Staff can move or merge tables. Cancelled sent items require a reason.
5. Billing and payments
   - A bill shows items, discount, CGST, SGST, total and invoice number.
   - Invoice numbers are consecutive per outlet and financial year, at most 16 characters.
   - Cashier splits a bill and records cash, card or UPI. No money is processed.
   - Voids and refunds need manager or owner approval and are logged.
6. Printing
   - Kitchen tickets and bills have an 80 mm on-screen preview.
   - The Windows app can print to a network ESC/POS printer (raw TCP, port 9100).
   - Printer mode per outlet: "virtual" (default until a real printer is set up: renders the exact ESC/POS output to an on-screen and saved preview) or "network" (sends to the printer's IP). The ESC/POS code path is identical in both modes; only the transport differs.
   - A failed print shows an error with a Retry button. Reprints are marked "REPRINT".
7. Shifts and reports
   - Cashier opens a shift with a cash amount and closes it with a counted amount.
   - Closing shows the expected amount and the difference.
   - Owner sees daily sales, top items, payment mix and tax totals.
8. Offline use and sync
   - With internet off, the Windows app takes orders and creates bills.
   - With the router up but no internet, waiter phones still send orders to the hub.
   - On reconnect, data syncs without duplicates and a status shows "All changes synced".
   - Restarting the PC loses no saved orders.
9. Browser POS
   - For an outlet with a registered Windows app, the browser POS is view-only for orders and bills.
   - For an outlet without the Windows app, owner or staff can take orders and bill while online.
   - If the connection drops, the browser POS blocks saving and shows that internet is needed.
10. QR ordering
    - Owner downloads a QR code for each table.
    - Customer views the menu and places an order without logging in.
    - Staff must accept or reject it before it reaches the kitchen.
    - If the outlet is offline, the page says: "Ordering is unavailable right now. Please ask the staff."

## Build order (priority if time runs short)
1. Cloud API, database with row-level security, auth and roles (admin TOTP, owner, staff PIN).
2. Menu, tables, orders, kitchen tickets, billing with GST and invoice numbering, payments recording, voids/refunds with approval: in the browser POS first.
3. Printing (virtual mode + network ESC/POS), shifts and reports.
4. Windows app (Electron + SQLite) as the outlet hub: offline orders and billing, waiter phones over local Wi-Fi, sync queue without duplicates, local backups, restore on a replacement PC, Windows installer.
5. QR ordering with staff accept.
6. Control center onboarding with the automatic checklist, suspend/reactivate.
7. Go-live tooling (below), then hardening and the release checklist.

## Later
- Payment gateway (keep payment recording separate so one can be added)
- Subscriptions and plan billing
- Inventory and recipes
- Customer profiles and loyalty
- Multi-outlet reports
- Sales pipeline, support tickets, usage health
- Kitchen display screen
- USB, Bluetooth and 58 mm printers

## Out of scope
- Swiggy and Zomato integration
- Native Android or iOS apps
- IGST, e-invoicing and accounting software export
- Payroll

## User journeys
1. Onboard: control center `/restaurants` > "Add restaurant" > fill details > "Create". End text: "Restaurant created"
2. Menu import: browser POS `/menu` > "Import CSV" > choose file > "Import". End text: "Menu imported"
3. Dine-in order: Windows app "Tables" screen > choose table > add items > "Send to kitchen". End text: "Sent to kitchen"
4. Billing: Windows app "Tables" screen > occupied table > "Bill" > "Cash" > "Record payment". End text: "Payment recorded"
5. QR order: `/order/<table-code>` > add items > "Place order". End text: "Order sent. Waiting for staff to accept."
6. Shift close: Windows app "Shift" screen > "Close shift" > enter cash > "Confirm". End text: "Shift closed"
The same POS journeys (3, 4, 6) must also pass in the browser POS for an outlet without a Windows app, so they can be tested automatically in a browser.

## Data and storage
- One cloud PostgreSQL database for many restaurants.
- Every restaurant record is tied to a restaurant and outlet. Row-level security prevents cross-restaurant access, with automated tests.
- The Windows app stores data in SQLite, with a sync queue and automatic local backups.
- A replacement PC can restore all synced data.
- Money is stored as whole paise.
- QR customers give no personal details.

## Accounts and money
- Accounts: control center admin, restaurant owner, staff PINs.
- No payment gateway or subscription charging.
- Hosting: Google Cloud, billing account provided by the owner at go-live time. Nothing is deployed to the cloud before the owner says "go live".

## Tech constraints
- TypeScript and React.
- Electron Windows app with SQLite.
- PostgreSQL on Google Cloud SQL, API on Google Cloud Run, Mumbai region (asia-south1).
- Better Auth for online login.
- Local development and all automated tests run on the build Mac with a local PostgreSQL (container or local install); no cloud resources needed to build or test.
- Windows installer and Windows-specific tests are built and run on GitHub Actions Windows runners.

## Go-live (must be fully coded and tested before 17 Dec)
- Infrastructure as code for Google Cloud (Cloud Run, Cloud SQL PostgreSQL, Secret Manager, Artifact Registry, minimal IAM, Mumbai region), plus database migrations and seed of the first admin.
- One command takes a billing account ID and a project ID and brings everything up: `go-live --billing-account <ID> --project <ID>` (dry-run mode first, showing exactly what will be created and the estimated monthly cost).
- A matching command to update an existing deployment, and one to tear it down.
- Smoke checks after deploy: health endpoint, admin login page, QR page.
- The Windows installer points at the live API after go-live (configurable server URL).

## Testing by the owner
The owner tests on real hardware: a Windows PC (installer, offline mode, local Wi-Fi with a phone, restore on another PC) and a network ESC/POS printer when available. Provide a short written test checklist for these with expected results.

## Quality bar
- Accessibility: all actions work by keyboard on desktop; text contrast meets WCAG AA; form fields have labels.
- Performance: adding an item responds within 300 ms in the Windows app; a QR menu of 200 items loads within 3 s on 4G.
- Offline: a full order-to-bill flow passes with internet disconnected.
- Mobile: waiter and QR screens work at 360 px width without sideways scrolling.
- Errors: each message says what failed and what to do next, with no raw error codes alone.

## Release target
- A Windows installer.
- Control center, browser POS and QR ordering, deployable to Google Cloud with the go-live command.
- Ready by 17 December 2026; restaurants onboard right after.

## Release checklist (owner)
- The owner (or their CA) reviews a sample GST invoice format and tax rates before the first restaurant goes live.
- The owner runs the hardware test checklist on a Windows PC and, when available, a network printer.

## Decided (previously open questions)
- QR ordering needs internet; when the outlet is offline the QR page shows the unavailable message above.
- Printing: ESC/POS network code is complete; outlets use virtual mode until a real printer is set up. The confirming printer model is decided later by the owner.
- Scope: all ten feature areas are in, in the build order above.
