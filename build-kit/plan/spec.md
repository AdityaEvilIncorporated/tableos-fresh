# TableOS 0.1.0: Specification

## Problem
Dine-in restaurants in India need to take table orders, send them to the kitchen, print GST tax invoices, record how each bill was paid and close cash shifts. Their internet connection often drops during service. When it does, billing must keep working at the counter and waiters must still be able to send orders from their phones. Each restaurant's data must stay separate from every other restaurant's. A small operator also needs one place to onboard new restaurants, follow their setup progress and suspend them when needed.

## Users
- **Control center admin**: an employee of the TableOS operator. Creates, suspends and reactivates restaurants and invites their owners. Signs in with email, password and a TOTP authenticator code.
- **Owner**: runs one restaurant. Manages the menu, tables, staff, printer settings and reports. Signs in with email and password online, and uses a 4-digit PIN at the POS.
- **Manager**: runs shifts and approves discounts, voids and refunds with their PIN.
- **Cashier**: takes orders, issues bills, records payments, and opens and closes shifts.
- **Waiter**: takes orders on a phone or at the POS and sends them to the kitchen.
- **Customer**: scans the QR code on a table and orders without an account and without giving personal details.

## Scope (version 0.1.0)
1. Restaurant onboarding in the control center (create, setup checklist, suspend/reactivate).
2. Logins and roles (admin with TOTP, owner invite and login, staff PIN switching, permissions).
3. Menu and tables (categories, items, variants, add-ons, CSV import, out of stock, table status).
4. Orders and kitchen tickets (KOT): move and merge tables, cancel sent items with a reason.
5. Billing and payments (GST bill, invoice numbering, discounts, split payment, voids and refunds with approval).
6. Printing (80 mm preview, virtual mode, network ESC/POS on TCP port 9100, retry, REPRINT).
7. Shifts and reports.
8. Windows app as the offline outlet hub, with sync, local backups and restore on a replacement PC.
9. Browser POS (full POS for outlets without the Windows app, view-only for orders and bills when the outlet has it).
10. QR ordering with staff accept or reject.
11. Go-live tooling for Google Cloud (create, update and tear down a deployment, plus smoke checks).

## Out of scope
- Swiggy and Zomato integration.
- Native Android and iOS apps.
- IGST, e-invoicing and accounting exports.
- Payroll.
- Payment gateways and any movement of money.
- Subscriptions and plan billing.
- Inventory and recipes.
- Customer profiles and loyalty.
- Multi-outlet reports (each restaurant has exactly one outlet in 0.1.0).
- Sales pipeline, support tickets and usage health.
- Kitchen display screen.
- USB, Bluetooth and 58 mm printers.

## Common rules
- **Money** is stored and sent over the API as whole paise (integers).
  - Screens show rupees with Indian digit grouping: 12345600 paise shows as `₹1,23,456.00` and 26250 as `₹262.50`.
  - Printouts use `Rs.` instead of `₹` (for example `Rs. 263.00`).
- **Time** follows Asia/Kolkata.
  - A record's *business date* is the Asia/Kolkata calendar date of its creation.
  - Dates are shown as `DD-MM-YYYY` and times as 24-hour `HH:mm`.
- **Financial year (FY)** runs from 1 April to 31 March and is written as 4 digits: 1 Apr 2026 to 31 Mar 2027 is `2627`.
- **Errors**: every API error is JSON `{"error":{"code":"<snake_case>","message":"<sentence>"}}`.
  - The message says what failed and what to do next.
  - Screens show the message and never show a bare code.
- **HTTP status convention**:
  - 400: the request body is not valid JSON or CSV.
  - 401: not signed in, wrong email or password, wrong PIN, or wrong pairing code.
  - 403: the role lacks the permission, or an approval is missing or invalid.
  - 404: the record or table code does not exist.
  - 409: the request is well formed but conflicts with stored data or state. Examples: a duplicate outlet code, GSTIN, table label or PIN; a shift is already open; no shift is open; an item is out of stock; there are no new items to send; the table is occupied or billed; the bill is paid or has payments; an amount is more than allowed; the restaurant is suspended; the outlet is view-only; an invite was already used or has expired.
  - 422: a field of the request itself is missing or invalid (for example a missing reason, a missing variant, a bad GSTIN or a short password). The body adds `"fields":{"<field>":"<message>"}`.
  - 429: PIN entry is locked.
- **Health**: `GET /health` returns 200 with body `ok`. `GET /api/version` returns `{"version":"0.1.0"}`. Every page is served by one web app whose HTML `<title>` is `TableOS`.
- **Permissions** (✓ = allowed; "approval" = allowed only when the PIN of a manager or owner of the outlet is entered as approver):

| Action | Waiter | Cashier | Manager | Owner |
|---|---|---|---|---|
| View tables, take orders, send to kitchen, move/merge, remove unsent items, cancel sent items (with a reason, no approval), mark out of stock, accept/reject QR orders | ✓ | ✓ | ✓ | ✓ |
| Issue bill, record payment, reprint, open/close shift | – | ✓ | ✓ | ✓ |
| Apply discount, void bill, refund | – | approval | ✓ | ✓ |
| View reports | – | – | ✓ | ✓ |
| Change menu, tables, staff, printer settings; download QR codes | – | – | – | ✓ |

  - `GET /api/me` returns the current identity and a `permissions` array using these names: `orders.take`, `stock.mark`, `qr.decide`, `bill.issue`, `payment.record`, `shift.manage`, `discount.apply`, `bill.void`, `bill.refund`, `approval.give`, `reports.view`, `menu.manage`, `tables.manage`, `staff.manage`, `printer.manage`.
  - Waiters and cashiers never get `discount.apply`, `bill.void`, `bill.refund` or `approval.give`.
  - Refused actions return 403 with a message such as `Waiters cannot open reports. Ask a manager or owner.`
- **Places**:
  - Control center: `/admin/login`, `/admin/setup/<token>` and `/restaurants`.
  - Browser POS: the online web app (`/login`, `/invite/<token>`, `/tables`, `/menu`, `/staff`, `/shift`, `/reports`, `/prints`, `/qr-orders`, `/settings/printer`).
  - Windows app: the same POS screens, served by the outlet hub on the billing PC. Waiter phones open the hub's address on local Wi-Fi.
  - QR page: `/order/<table-code>`.

## Behaviour

### 1. Restaurant onboarding (control center)
- `/restaurants` lists restaurants with name, outlet code, status (`Active` or `Suspended`) and checklist progress (such as `3 of 5 done`). It has an `Add restaurant` button.
- **Form fields**, each with a visible label:
  - Name.
  - Address.
  - GSTIN.
  - FSSAI number.
  - Owner email.
  - Outlet code: 1–4 capital letters or digits, prefilled from the first letters of the name.
- **Create**: stores the restaurant and its single outlet and shows `Restaurant created`. It also shows the owner invite link `<public base URL>/invite/<token>` (valid 7 days) with a `Copy invite link` button.
  - If outgoing email is configured, the link is also emailed to the owner.
  - Otherwise the screen also says `Email is not set up. Copy the invite link and send it to the owner.`
- **Validation messages**:
  - 422 `GSTIN must be 15 characters, like 29ABCDE1234F1Z5.`
  - 422 `FSSAI number must be 14 digits.`
  - 422 `Enter a valid email address.`
  - 422 `Outlet code must be 1 to 4 capital letters or digits.`
  - 409 `Outlet code DEMO is already in use. Choose another.`
  - 409 `A restaurant with this GSTIN already exists.`
- **Setup checklist**: the restaurant page shows rows `Menu`, `Tables`, `Staff`, `Printer` and `First bill`, each `Pending` or `Done`. Every row is computed from live data each time the page or API is read:
  - Menu: at least 1 menu item exists.
  - Tables: at least 1 table exists.
  - Staff: at least 1 active staff member other than the owner exists.
  - Printer: a test print has succeeded (virtual or network).
  - First bill: at least 1 bill has been issued.
- **Suspend and reactivate**: `Suspend` (after a confirmation) sets the status to Suspended, and `Reactivate` sets it back to Active. While a restaurant is suspended:
  - New owner sign-ins and new POS terminal registrations are refused with 409 `This restaurant is suspended. Contact TableOS support to reactivate it.` Sessions that already exist stay signed in.
  - Starting an order on a Free table is refused with 409 `This restaurant is suspended. You can finish open bills, but new orders are blocked.`
  - Orders that are already open can still get items, be sent to the kitchen, be billed and be paid.
  - The QR page shows the unavailable message.
  - The Windows app learns of the suspension at its next sync and then applies the same rules. It never interrupts an open bill.
- Non-admins calling any `/api/admin/*` route get 403 `Only TableOS admins can do this.`

### 2. Logins and roles
- There is no public sign-up. The sign-up endpoint refuses every request, and no account is created.
- **Admin sign-in** (`/admin/login`, heading `Admin sign in`) has two steps:
  1. Email and Password, then `Continue`. Wrong details show `Email or password is not correct.`
  2. `Authentication code` (6 digits, TOTP, SHA-1, 30-second step), then `Verify`. A wrong code shows `That code is not correct. Enter the current 6-digit code from your authenticator app.`
  - Until the code is verified, the admin has no session and every admin API returns 401.
- **First admin setup**: `npm run admin:create -- --email <email>` (also run by the go-live tool) creates an admin without a password and prints `Admin setup link: <public base URL>/admin/setup/<token> (valid 24 hours)`.
  - `/admin/setup/<token>` (heading `Set up admin account`) asks for New password and Confirm password (at least 10 characters).
  - It shows the TOTP secret as a QR code and as text, and asks for the current `Authentication code`.
  - Success shows `Admin account ready. Sign in to continue.`
  - A used or expired link shows `This setup link is no longer valid. Ask for a new one.`
- **Owner invite** (`/invite/<token>`, heading `Set your password`):
  - Fields: Password, Confirm password and `PIN (4 digits)`.
  - Errors: `Use at least 10 characters.`; `The passwords do not match.`; `PIN must be 4 digits.`
  - Success shows `Account created. Sign in to continue.` and creates the owner's staff record with that PIN.
  - A used link shows `This invite link has already been used. Sign in instead.` An expired link shows `This invite link has expired. Ask TableOS support for a new one.`
- **Owner sign-in** (`/login`, heading `Owner sign in`): email and password. Wrong details show `Email or password is not correct.` Signing in also registers the browser as a POS terminal for the owner's outlet, and the current user becomes the owner.
- **Staff PIN** (`Switch user` screen): a 4-digit PIN, unique within the outlet.
  - A wrong PIN returns 401 `Wrong PIN. 4 attempts left.` (counting down).
  - After 5 wrong PINs, the terminal returns 429 `Too many wrong PINs. Try again in 5 minutes.` and refuses every PIN, correct ones included, for 5 minutes.
  - In the Windows app, PIN switching works offline.
- **Staff management** (`/staff`, owner only):
  - Lists everyone, the owner included.
  - The owner can add, edit or deactivate managers, cashiers and waiters (name, role, PIN), and can change their own PIN.
  - A duplicate PIN returns 409 `This PIN is already used by another staff member. Choose a different PIN.`
  - The owner cannot be deactivated.
- Passwords and PINs are stored only as salted hashes.

### 3. Menu and tables
- `/menu` (owner) manages categories (name, display order) and items. Each item has:
  - a name, a category and a price in rupees (stored in paise);
  - a GST rate of 0, 5, 12 or 18 %;
  - optional variants, each with a name and price. When an item has variants, one must be chosen and its price replaces the item price;
  - optional add-ons, each with a name and price, added to the line's unit price.
- **CSV import**: `Import CSV` → choose a file → `Import`.
  - **Format**:
    - Header required: `category,item,variant,price,gst_rate,addons`. Fields follow standard CSV quoting.
    - `price` is in rupees (`250` or `250.50`). `gst_rate` is 0, 5, 12 or 18. `variant` may be empty. `addons` looks like `Extra butter:15; Raita:40`.
    - Row numbers count the header as row 1. The limit is 1,000 data rows, not counting the header, and 1 MB.
  - **Rows of one item**:
    - Rows with the same category and item name (case-insensitive) describe one item, and each row with a variant adds that variant.
    - An item either has exactly one row with an empty variant, or every one of its rows has a variant. Mixing gives `Row 6: Dal Makhani has rows with and without a variant. Give every row a variant, or use a single row.`
    - A repeated variant gives `Row 7: Dal Makhani already has a variant named Half.`
    - All rows of one item must have the same `gst_rate`: `Row 7: gst_rate for Dal Makhani differs from row 5. Use one GST rate per item.`
    - Add-ons may be given on any row of the item. If more than one row gives add-ons, they must be identical: `Row 7: add-ons for Dal Makhani differ from row 5. List the add-ons on one row.`
  - **Other row errors**: `Row 3: price must be a number like 250 or 250.50.`; `Row 4: gst_rate must be 0, 5, 12 or 18.`; `Row 5: category is required.`; `Row 5: item is required.`; `Row 8: add-ons must look like Extra butter:15; Raita:40.`
  - **Result**:
    - If any row is wrong, nothing is imported. The response is 422 and lists every error.
    - Too-large files are refused with 422 `The file is too large. Import at most 1,000 rows (1 MB).`
    - On success the page shows `Menu imported: 2 categories, 3 items.` (the counts vary). New categories are created.
    - An item that already exists (same category and name, case-insensitive) is updated. Its price, GST rate, variants and add-ons are replaced by those in the file, and its stock flag is kept. Items not in the file are left unchanged.
- **Stock**:
  - Any staff member can mark an item `Out of stock` or `In stock`.
  - An out-of-stock item is shown greyed with `Out of stock` and cannot be ordered (see 4 and 10).
- Waiters, cashiers and managers who try to change the menu get 403 `Only the owner can change the menu.`
- **Tables** (owner): label and seats.
  - **Labels**: 1–10 characters from letters, digits and `-`. Labels are unique per outlet without regard to case: `A table named T31 already exists.`
  - **Table code**:
    - Each table has a code `<OUTLET CODE>-<LABEL in capitals>` (for example `DEMO-T1`), fixed when the table is created.
    - Renaming the table does not change its code, so printed QR codes keep working. The code is shown next to the label.
    - If a new table's code would equal an existing code, the table is refused with `Table code DEMO-T31 is already in use. Choose another label.`
  - **Deleting**: a table with an open order cannot be deleted: `Table T1 has an open order. Finish it before deleting the table.`
- The `Tables` screen shows every table with one of three statuses:
  - `Free`: no open order.
  - `Occupied`: an open order with no bill issued.
  - `Billed`: a bill issued and not yet fully paid.

### 4. Orders and kitchen tickets
- **Taking an order**: `Tables` → choose a table → tap items (choosing a variant or add-ons when the item has them) → optional note per line → `Send to kitchen`. The screen shows `Sent to kitchen`. Adding the first item makes a Free table `Occupied`.
- **Kitchen tickets (KOT)**:
  - Each send creates a KOT holding only the items not sent before.
  - KOT numbers start at 1 each business date per outlet.
  - Sending with nothing new gives 409 `There are no new items to send.`
- **Item errors**:
  - Ordering an out-of-stock item gives 409 `Gulab Jamun is out of stock. Choose another item.` (using the item's name).
  - Omitting a required variant gives 422 `Choose a variant for Dal Makhani: Half or Full.`
- **Removing and cancelling items**:
  - Unsent items can be removed freely.
  - Cancelling a sent item needs a reason (422 `Enter a reason to cancel a sent item.`) and no approval. It creates a cancellation ticket headed `CANCELLED` that shows the item and the reason.
  - If an order has no items left that are unsent or sent (not cancelled), the order is closed and the table becomes `Free`.
- **Move and Merge**:
  - `Move` moves an order to a Free table, and the old table becomes Free. Moving to an occupied table gives 409 `Table T3 is occupied. Use Merge to combine the orders.`
  - `Merge` moves all items of one table's order into another occupied table's order, and the source table becomes Free.
- **Billed tables**: while a table is `Billed`, adding, removing or cancelling items and Move or Merge involving it are refused with 409 `Table T1 has a bill issued. Void the bill to change the order.`
- **Browser POS offline**: when the browser loses its connection, a banner shows `No internet connection. Saving is paused until you are back online.` Every save button is disabled until the connection returns.

### 5. Billing and payments
- **Issuing a bill**: `Bill` on an occupied table opens the bill summary with an optional `Discount`, then `Issue bill`.
  - Any unsent items are sent to the kitchen first.
  - Issuing gives the bill the next invoice number, and the table becomes `Billed`.
  - The discount can be set only at this step. To change a discount on an issued bill, void the bill and bill again.
- **Discounts**:
  - A discount is either a whole-number percentage from 0 to 100 or a flat amount up to the subtotal.
  - Percentage discount = subtotal × percentage ÷ 100, rounded half up to the paisa.
  - A cashier needs an approver PIN: 403 `A manager or owner must approve this discount. Enter their PIN.` A wrong approver PIN gives 403 `That PIN does not belong to a manager or owner of this outlet.`
  - A waiter cannot issue bills or apply discounts.
- **Tax calculation** (prices exclude GST):
  - line amount = qty × (unit price + add-ons);
  - subtotal = sum of the line amounts;
  - the discount is spread across lines in proportion to their amounts, rounded down, with leftover paise going to the largest lines first;
  - taxable per line = line amount − line discount;
  - CGST per line = SGST per line = taxable × rate ÷ 2, rounded half up to the paisa;
  - total = taxable + CGST + SGST, rounded to the nearest rupee (50 paise rounds up), with the difference shown as `Round off`.
  - Example: 1 × Paneer Tikka (₹250.00, 5 %) gives subtotal 25000, CGST 625, SGST 625, round off +50, total 26300 (`₹263.00`).
  - Example: 2 × Paneer Tikka + 1 × Butter Naan (₹60.00) with Extra butter (₹15.00), at 5 % with a 10 % discount, gives subtotal 57500, discount 5750, taxable 51750, CGST 1294, SGST 1294, round off −38, total 54300.
- **What the bill shows**:
  - Restaurant name, address, GSTIN, FSSAI number and `TAX INVOICE`.
  - Invoice number, date, time and table.
  - Lines (item with variant, qty, rate, amount).
  - `Subtotal`, `Discount`, then one `CGST 2.5%` / `SGST 2.5%` pair per rate present, `Round off` and `TOTAL`.
- **Invoice numbers**:
  - Format: `<OUTLET CODE>/<FY>/<6-digit sequence>`, for example `DEMO/2627/000001` (at most 16 characters).
  - Consecutive per outlet and FY with no gaps or repeats, even under simultaneous billing.
  - They restart at `000001` on 1 April.
- **Payments**:
  - Methods are `Cash`, `Card` or `UPI`, with an amount (default: the balance due) and an optional reference for card or UPI. `Record payment` shows `Payment recorded`.
  - For cash, an optional `Amount received` shows `Change to return: ₹37.00`.
  - `Split` divides the balance into N equal parts, giving the last part any leftover paise. Each part is paid with any method.
  - The bill becomes `Paid` when payments equal the total. The order closes and the table becomes `Free`.
  - Paying more than is due gives 409 `Amount is more than the balance due of ₹263.00. Enter ₹263.00 or less.`
  - No money is moved; payments are records only.
- **Voids**:
  - Allowed only for an issued bill with no payments recorded, and only with a reason and manager or owner approval.
  - The bill shows `VOID`, keeps its invoice number and is excluded from sales.
  - The order reopens, so the table becomes `Occupied` again and can be billed again under the next number.
  - Voiding a bill with some payments gives 409 `This bill has payments recorded. Record the remaining payment, then record a refund.` Voiding a paid bill gives 409 `This bill is paid. Record a refund instead.`
- **Refunds**:
  - Allowed only for `Paid` bills, with an amount, a method, a reason and approval.
  - The amount can be at most the total paid minus earlier refunds. Asking for more gives 409 `Refund cannot be more than ₹263.00 (the amount paid and not yet refunded).`
  - A refund on a bill that is not fully paid gives 409 `Refunds are only for fully paid bills. Record the remaining ₹133.00 first.`
  - A bill refunded in full shows `Refunded`.
- **Approvals log**:
  - Every discount, void, refund and cancelled sent item is logged with the action, the bill or item, the amount, who requested it, who approved it, the reason and the time.
  - Cancelled sent items and actions done directly by a manager or owner have the approver equal to the requester. Cancelled sent items by waiters or cashiers have an empty approver, shown as `—`.
  - The log is listed at `GET /api/approvals` (manager or owner).

### 6. Printing
- **Printer settings**: each outlet has a printer mode, `virtual` (the default) or `network` (an IPv4 address and a port, default 9100). Settings live at `/settings/printer` (owner), which also has `Test print`. An invalid address gives 422 `Enter an IPv4 address like 192.168.1.50.`
- **What prints**: sending to the kitchen prints a KOT (or a CANCELLED ticket), and issuing a bill prints the bill.
- **Delivery**:
  - Both modes produce the same ESC/POS bytes for a 48-column 80 mm printer. Only the delivery differs.
  - In virtual mode the job is marked printed and its bytes and preview are stored. In the Windows app they are also saved as `<job id>.bin` and `<job id>.txt` files.
  - In network mode the Windows app sends the bytes over raw TCP to the printer.
  - A print failure never undoes the order or bill.
- **Network mode without the Windows app**: the browser POS (cloud) never connects to printers. For an outlet without the Windows app, jobs in network mode fail at once with `Network printing works only from the TableOS Windows app on the outlet's network. Switch Settings > Printer to Virtual, or install the Windows app.` The settings page shows `Network printing works only from the TableOS Windows app on the outlet's network.`
- **Preview**: every job has an on-screen preview 80 mm wide (labelled `80 mm print preview`) showing exactly the lines decoded from its bytes.
- **Document contents**:
  - The KOT shows `KOT #<n>   Table <label>`, the date and time, the staff name and lines such as `2 x Paneer Tikka`, with `Note: less spicy` beneath.
  - A test print shows `TEST PRINT`, the outlet name and the time.
- **Failures and retry**: a failed job shows its error and a `Retry` button, for example:
  - `Printer at 192.168.1.50:9100 refused the connection. Check the printer's IP address in Settings > Printer, then press Retry.`
  - `Printer at 192.168.1.50:9100 did not respond within 5 seconds. Check that it is switched on and connected to the network, then press Retry.`
  - Retry uses the outlet's current printer settings.
- **Reprint**: `Reprint` on a bill or KOT creates a new job whose first line is `*** REPRINT ***`.

### 7. Shifts and reports
- **Opening a shift**: the `Shift` screen has `Open shift` with an opening cash amount.
  - Only one shift can be open per outlet: 409 `A shift is already open (opened by Arjun at 10:00). Close it first.`
  - Payments and refunds made while a shift is open belong to it.
- **Closing a shift**: `Close shift` → enter the counted cash → `Confirm`. The screen shows `Shift closed`, `Expected ₹X`, `Counted ₹Y` and `Difference ₹Z`.
  - Expected = opening + cash payments − cash refunds in the shift.
  - Difference = counted − expected (negative means short).
  - Closing when no shift is open gives 409 `No shift is open. Open a shift first.`
- **Reports**: `/reports` (owner, manager) covers a date range from–to (business dates, inclusive; default today). It contains:
  - **Daily sales**, one row per business date:
    - Columns: bills, subtotal, discount, taxable, CGST, SGST, round off, total, refunds and net.
    - Bills count once on their issue date, whether paid or unpaid. Voided bills are excluded.
    - Refunds count on the refund's own business date, not the bill's.
    - Net = total − refunds.
  - **Top items**: up to 10 rows from non-voided bills issued in the range.
    - Grouped by item and variant, named like `Dal Makhani (Full)`, or the item name when it has no variant.
    - Each row shows quantity and amount. Amount is the taxable value (after discount, before GST).
    - Sorted by quantity, then by amount, then by name.
  - **Payment mix**: cash, card and UPI totals. Payments count on their own business date and refunds are subtracted on theirs, per method.
  - **Tax totals**: taxable, CGST and SGST for each GST rate, from non-voided bills by issue date.
  - The same data is available at `GET /api/reports/daily?from=YYYY-MM-DD&to=YYYY-MM-DD`.

### 8. Windows app, offline use and sync
- **Installation and first run**: the Windows installer `TableOS-Setup-0.1.0.exe` installs the app. On first run the app asks for:
  - the server URL (prefilled with the live API address);
  - the owner's email and password;
  - either `Connect this PC` or `Restore this outlet on this PC`.
  After that it works without internet.
- **Connect this PC**:
  - It is refused while the outlet has open orders, unpaid bills or an open shift in the browser POS: `Close open orders, unpaid bills and the open shift in the browser POS before connecting this PC.`
  - If the outlet already has a Windows app, it is refused with `This outlet already has a Windows app. Use Restore this outlet on this PC to replace it.`
- **Working offline**:
  - With internet off, the full order → KOT → bill → payment → shift flow works in the app.
  - Adding an item answers within 300 ms.
- **Waiter phones**:
  - Phones open `http://<billing PC address>:8787`. The app shows this address together with a 6-digit pairing code.
  - A phone enters the code once (`Enter the pairing code shown on the billing PC.`; a wrong code gives `That pairing code is not correct. Check the code on the billing PC.`) and then switches user by PIN.
  - This works with the router up and the internet down.
- **Durability**: data is written durably. After a restart or power loss, every order and bill that was saved is still there.
- **Sync**:
  - Whenever the internet is available, the app sends its changes: orders, tickets, bills, payments, refunds, approvals, shifts, stock flags and QR decisions.
  - It receives menu, table, staff, printer-setting and restaurant-status changes made online, plus new QR orders.
  - It syncs at least every 15 seconds.
  - A change is applied once even if it is sent again, and invoice numbers in the cloud match those in the app.
  - The status area shows one of: `All changes synced`; `Offline. 12 changes will sync when the internet is back.` (with the actual count); `Syncing 12 changes…`.
- **Online-only screens**: menu, tables, staff and printer settings are edited online in the browser POS. In the app these screens say `Menu changes are made in the browser POS while online.` The out-of-stock switch is the exception and works in the app.
- **Local backups**:
  - Backups are made when the app starts, every 30 minutes and when it closes. The 14 most recent are kept.
  - `Restore from backup` lists them by date and time. It confirms with `Restoring replaces the data on this PC with the backup from 12-12-2026 14:30. Changes made after that time that were not synced are lost.`
  - After a restore, billing is blocked until the app has synced once: `Restored from backup. Connect to the internet once so invoice numbers continue correctly.`
  - That sync brings back everything already synced to the cloud. The invoice counter becomes the larger of the backup's and the cloud's, so numbers never repeat.
- **Replacement PC**:
  - `Restore this outlet on this PC` brings back all synced data (catalog, orders, bills, payments, refunds, shifts and invoice counters), and invoice numbering continues without gaps or repeats.
  - The old PC is disconnected. If it comes back online, it shows `This PC was replaced by another PC. Contact the owner to reconnect it.` and stops syncing.

### 9. Browser POS
- **Without the Windows app**: for an outlet without a registered Windows app, the owner and staff can do everything in 3–7 and 10 while online, with the same screens and journeys.
- **With the Windows app**: for an outlet with a registered Windows app, the browser shows orders, bills and shifts as view-only.
  - These actions return 409 `This outlet uses the TableOS Windows app. Orders and bills are view-only here.`:
    - adding, sending, cancelling, moving or merging order items;
    - issuing bills, discounts, payments, voids and refunds;
    - opening or closing shifts;
    - accepting or rejecting QR orders;
    - marking items in or out of stock.
  - POS pages show that sentence as a banner.
  - Menu, tables, staff, printer settings, QR code downloads and reports remain available.

### 10. QR ordering
- **QR codes**: the owner downloads each table's QR code (SVG or PNG). It encodes `<public base URL>/order/<table-code>`, for example `/order/DEMO-T1`.
- **Ordering page**: `/order/<table-code>` shows the restaurant name, `Table T1` and the menu by category. Out-of-stock items are marked `Out of stock` and cannot be added.
  - The customer picks items, variants, add-ons, quantities and an optional note, then presses `Place order`.
  - The page shows `Order sent. Waiting for staff to accept.`
  - No login or personal details are asked for.
- **Staff decision**:
  - The order does not reach the kitchen yet. Staff see it under `QR orders`, with a count badge on Tables.
  - `Accept` adds the items to the table's order (opening one if the table is Free), sends them to the kitchen and prints a KOT.
  - `Reject` takes an optional reason.
  - The customer page updates to `Your order was accepted and sent to the kitchen.` or `The staff could not accept your order. Please ask the staff.`
  - Accepting an order whose item has since gone out of stock is refused with the out-of-stock message.
- **Outlet offline**:
  - The outlet counts as offline when the restaurant is suspended, or when nothing has contacted the server in the last 120 seconds. "Nothing" means no browser POS screen for an outlet without the Windows app, or no Windows app for an outlet with one.
  - The page then says `Ordering is unavailable right now. Please ask the staff.` and placing an order returns 409 with that message.
- **Errors**:
  - An unknown code returns 404 and shows `This table code is not valid. Please ask the staff.`
  - A table can have at most 5 waiting QR orders: 409 `This table already has 5 orders waiting. Please ask the staff.`

### 11. Go-live tooling
- **Dry run**: `npx go-live --billing-account <ID> --project <ID>` is a dry run by default.
  - It lists every resource it would create in region `asia-south1` and prints the exact `gcloud` commands.
  - It prints the estimated monthly cost per resource and `Estimated monthly cost (list prices, asia-south1): US$<total>`.
  - It ends with `Dry run only. Nothing was created. Run again with --apply to create these resources.`
  - The resources are: the project's link to the billing account, enabled APIs, the Artifact Registry repository, the container image, the Cloud SQL PostgreSQL 16 instance with its database and user, Secret Manager secrets, a service account with minimal roles, the migration job and the Cloud Run service.
- **Apply**: `--apply --admin-email <email>` creates everything, skipping resources that already exist (`exists, skipping`).
  - It runs the database migrations and creates the first admin, printing the admin setup link.
  - It then runs the smoke checks and prints `TableOS is live at <url>`.
- **Update**: `npx go-live update --project <ID> [--apply]` rebuilds the image, migrates, deploys a new revision and runs the smoke checks. Without `--apply` it only prints the plan.
- **Teardown**: `npx go-live teardown --project <ID> --apply --confirm <ID>` deletes the Cloud Run service and job, the Cloud SQL instance, the secrets and the repository. It does not delete the project.
  - Without a matching `--confirm` it exits 2 with `This deletes all restaurant data. Add --confirm <ID> to continue.`
- **Options**: a missing required option exits with code 2 and names it (`Missing --project.`).
- **Smoke checks**:
  - `GET /health` returns `ok`.
  - `GET /admin/login` returns the web app.
  - `GET /order/SMOKE-CHECK` returns the web app.
  - `GET /api/public/tables/SMOKE-CHECK/menu` returns 404 with the invalid-code message.
  - A failure names the URL and what was received, and exits 1.
- Nothing is deployed until the owner runs `--apply`.

## Quality bar
- Every action works by keyboard on desktop. Every form field has a visible label. Text contrast meets WCAG AA.
- Waiter screens and the QR page work at 360 px width without sideways scrolling.
- The QR menu of 200 items loads within 3 s on 4G. The public menu response for 200 items is under 60 KB gzipped, and the QR page's JavaScript is under 150 KB gzipped.
- In the Windows app, adding an item responds within 300 ms.
- Error messages say what failed and what to do next, and never show a raw code alone.

## Constraints
- **Software**: TypeScript and React on Node.js 22 LTS.
  - Cloud: PostgreSQL on Google Cloud SQL and the API on Cloud Run, both in asia-south1.
  - Windows app: Electron with SQLite.
  - Online login: Better Auth.
- **Paid services**: none other than Google Cloud hosting, which the owner pays for at go-live. No payment gateway. Outgoing email (SMTP) is optional.
- **Development and testing**: all automated tests run on a Mac with a local PostgreSQL and need no cloud resources. The Windows installer and Windows tests run on GitHub Actions Windows runners.

## Release: what "done" means for 0.1.0
- All behaviours above pass their automated tests against PostgreSQL, and the hub tests pass against SQLite.
- Journeys 1–6 pass in the browser POS for an outlet without the Windows app:
  1. Onboard → `Restaurant created`.
  2. Menu import → `Menu imported`.
  3. Dine-in order → `Sent to kitchen`.
  4. Billing → `Payment recorded`.
  5. QR order → `Order sent. Waiting for staff to accept.`
  6. Shift close → `Shift closed`.
- The Windows installer is built by CI, and the hub tests pass on Windows.
- The go-live dry run works, and apply, update and teardown are tested against a simulated gcloud.
- Two documents exist:
  - `docs/hardware-test-checklist.md`: installer, offline billing, phone on Wi-Fi, restore on another PC and network printer, each with expected results.
  - `docs/release-checklist.md`: includes the owner or their CA reviewing a sample GST invoice and the tax rates before the first restaurant goes live.
