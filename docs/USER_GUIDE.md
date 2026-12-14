# TableOS user guide

For restaurant owners, managers, cashiers and waiters. TableOS runs in a web browser (the **browser POS**) or, at
outlets that need to keep billing when the internet drops, in the **TableOS Windows app** on the billing PC.
The screens are the same in both. Money is shown in rupees; dates and times follow India time.

To try everything without real data, load the sample restaurant in docs/DEMO.md.

## 1. Getting started (owner)
1. TableOS support creates your restaurant and sends you an invite link (by email, or they give it to you). It is valid 7 days.
2. Open the link. Under **Set your password** enter a password (at least 10 characters), confirm it and choose your 4-digit **PIN**
   → `Create account`.
3. Sign in at `/login` (**Owner sign in**) with your email and password. This browser becomes a till for your outlet and you are
   the current user.
4. Set up, in this order (each is owner only):
   - **Staff** (`/staff`): `Add staff` with name, role (Manager, Cashier, Waiter) and a 4-digit PIN that nobody else at the outlet uses.
     The table **What each role can do** explains the roles. For several people at once use **Several staff at once**: one line
     each, like `Ravi - cashier`, then `Make PINs`. TableOS picks a PIN for each person (never an easy one like 1234) and shows
     them **once**: download the PIN slips and hand each person theirs.
   - **Menu** (`/menu`): categories, then items with price (before GST), GST rate (0, 5, 12 or 18 %), and optional variants
     (for example Half/Full, where the variant's price replaces the item price) and add-ons (added to the price).
     To load a whole menu at once use `Import CSV` (format in section 9).
   - **Tables** (Tables → `Manage tables`): label (like `T1`) and seats. Each table gets a fixed code such as `SRK-T1`; download its
     QR code as SVG or PNG from the same screen and print it for the table. `Add many tables` takes ranges like `T1-T20, F1, P1-P4`
     with the seats for all of them, and `Print all QR codes (PDF)` gives one A4 file with 12 table cards a page.
   - **Printer** (`/settings/printer`): `Virtual` (on-screen preview only, the default) or `Network` (the printer's IP address and
     port 9100). Network printing works only from the Windows app on the restaurant's network. Press `Test print` to check.
5. The control center's setup checklist turns **Done** for Menu, Tables, Staff, Printer and First bill as you go.
6. **Setup wizard** (`/setup`, owner only; a yellow line on every screen says `Setup is not finished` with `Continue setup`).
   Eight steps, saved after each one, so you can stop and carry on later on any device:
   1. **Restaurant details**: name, address printed on bills, GSTIN (or tick `Not registered for GST`), FSSAI licence number (14 digits).
   2. **Tax**: how GST is worked out (menu prices are before GST). Press `This is right`.
   3. **Menu**: items that need a look (like a price of 0) are listed first. `Open the menu` to fix them, then `Menu checked`.
   4. **Tables**: `Open tables`, `Download QR sheet (PDF)`, then `Tables checked`.
   5. **Staff**: `Open staff`, then `Staff checked`.
   6. **Printer**: `Printer settings and test print`, or `Use virtual printer for now` (bills show on the screen).
      `Check printer, phone and network` (`/setup/ready`) runs a test print with tips if it fails, shows a test QR code to scan
      with a phone (it opens a page that says `QR works`), checks the browser and screen, and gives the Windows app installer and
      the server address to type in it.
   7. **Test bill**: `Make a test bill` puts one or two menu items on a free table and bills them as `TEST-000001`. It prints
      `TEST - NOT A TAX INVOICE`, frees the table straight away, and is left out of reports, shifts and the daily summary.
   8. **Go live**: the list shows what is still `Needed` (details, GSTIN or not registered, a priced item, a table, owner PIN,
      printer, test bill) and what is `Optional` (other staff, the Windows app). `Go live` works once nothing is Needed. It removes
      the test bills, so your first real bill is number 1, and starts your free trial.

## 2. Switching user
Several people share a till. Press `Ctrl+K` (or `Switch user`) and enter your PIN. Everything you do is recorded under your name.
After 5 wrong PINs the till refuses all PINs for 5 minutes.

Keyboard shortcuts on a desktop till: `F1` Tables, `F3` or `/` search the menu, `F4` Bill, `F5` Record payment, `F6` discount,
`Ctrl+K` switch user.

## 3. Shifts (cashier, manager, owner)
- **Open shift**: **Shift** → enter the opening cash in the drawer → `Open shift`. Only one shift can be open per outlet.
  Payments and refunds taken while it is open belong to it.
- **Close shift**: **Shift** → `Close shift` → count the cash and enter it → `Confirm`. TableOS shows Expected (opening + cash
  payments − cash refunds), Counted and the Difference (negative means short). If email is set up, the owner gets the day summary.

## 4. Taking orders (everyone)
1. **Tables** shows each table as `Free`, `Occupied` (order open) or `Billed` (bill issued, not fully paid).
2. Choose a table, tap items. Items with variants or add-ons ask you to choose. Use `+`/`−` for quantity and `Add note` for
   requests like "Less spicy".
3. `Send to kitchen`. A kitchen ticket (KOT) prints with a number that restarts each day. On a phone, the send button sits at the
   bottom and says how many new items there are.
4. Add more later and send again; only new items go on the next ticket.
- **Remove** an item that was not sent yet. **Cancel item** on a sent item needs a reason and prints a CANCELLED ticket.
- **Move table** moves the order to a free table; **Merge tables** joins two tables' orders.
- **Out of stock**: on **Menu**, anyone can switch an item to `Out of stock` and back. It is greyed out and cannot be ordered, and Tables
  shows `Out of stock: …` until it is back.

### Orders without a table (Basic level, takeaway)
- At the Basic level there are no tables: the POS opens on **Orders** instead of **Tables**. At other levels **Orders** is there
  too, for takeaway at the counter.
- `New order` starts **Order #1**, then #2 and so on; numbers start again at #1 each business day and are never reused that day.
- Tap items, `Send to kitchen` and `Bill` as for a table. The kitchen ticket says `ORDER #N` and the bill says `Order #N`.
- **Orders** lists the open and billed orders, and the ones paid today. An order tapped by mistake can be dropped with
  `Cancel empty order` while it has no items. Orders without a table cannot be moved or merged.
- If your plan has no printed bill or kitchen ticket (or they are switched off), nothing prints: the bill shows on the screen.
- At most 60 orders without a table can be open at once; bill or cancel one to start another.

## 5. QR orders from guests
Guests scan the table's QR code, choose items and press `Place order`; they do not sign in or give any details.
Their order waits under **QR orders** (the badge shows how many). `Accept` adds it to the table and prints a KOT; `Reject` takes an
optional reason. The guest's page shows the result.
Guests can order only while a till of the outlet is open (or the Windows app is online) and the restaurant is active.

## 6. Bills and payments (cashier, manager, owner)
1. On the table press `Bill` (`F4`). Unsent items go to the kitchen first.
2. Optional `Discount`: a percentage or a flat amount. A cashier needs a manager's or owner's PIN to approve it.
3. `Issue bill`. The GST tax invoice prints with an invoice number like `SRK/2627/000123` (outlet / financial year / number), CGST
   and SGST per rate, round off and total. The table shows `Billed`.
4. Choose `Cash`, `Card` or `UPI`. For cash, enter the amount received to see the change. For card or UPI you can add a reference.
   `Record payment` (`F5`). Use `Split into` to split a bill into equal parts paid separately. When the bill is fully paid the table is Free.
- **Void bill** (unpaid bills only): needs a reason, and a cashier needs a manager or owner PIN. The table opens again for changes
  and the invoice number is not reused.
- **Refund** (paid bills): amount, method and reason; a cashier needs a manager or owner PIN.
- **Reprint** a bill or KOT from the bill or from **Prints**; reprints start with `*** REPRINT ***`.

## 7. Prints
**Prints** lists every KOT, cancel ticket and bill with its 80 mm preview. A failed job shows why (for example the printer is off)
and a `Retry` button. Retrying or reprinting never changes the order or the bill.

## 8. Reports and the activity log (manager, owner)
- **Reports**: choose a date range → `Show`. You get **Daily sales** (bills, subtotal, discount, taxable, CGST, SGST, round off,
  total, refunds, net), **Top items**, **Payment mix** (cash, card, UPI) and **Tax totals** per GST rate. For a single day there is also
  the **Day summary**: sales against the same weekday last week, average bill, top seller, discounts, voids, refunds, cancelled items,
  unpaid bills, cash short or over, rejected QR orders and items out of stock.
- **Activity** (`/activity`): who did what and when: bills, payments, voids, refunds, cancellations, stock changes, menu, table,
  staff and printer changes, shifts and refused actions. Filter by date and kind. Entries cannot be edited or deleted.

## 9. Menu CSV format
```csv
category,item,variant,price,gst_rate,addons
Main Course,Dal Makhani,Half,180,5,
Main Course,Dal Makhani,Full,300,5,
Breads,Butter Naan,,60,5,Garlic:15; Cheese:40
Beverages,Fresh Lime Soda,,90,18,
```
Price is in rupees before GST. One item is several rows only when each row is a variant. If any row is wrong nothing is
imported and every error is listed with its row number. Existing items with the same category and name are updated.

### Fast import
`Menu` → `Fast import` takes the menu however you have it:
- **A file (CSV or Excel)** with any column names. TableOS matches columns like `Item Name`, `Rate` or `Tax %`; change a
  match under "Match your columns" and it is remembered for files with the same columns. Sample CSV and Excel files are
  next to the file button.
- **Copied from a spreadsheet**: select the cells (with the header row) in Excel or Google Sheets, copy and paste.
- **A typed list**: a category on its own line, then lines like `Paneer Butter Masala ₹280`,
  `Dal Makhani (Half ₹150 / Full ₹260)` or `Lassi (Sweet/Salted) 60/55`.
- **A photo or PDF** of the menu, when your TableOS server has photo reading set up. Check every name and price: Save stays
  off until you tick "I checked every row".

Every way ends on **Check the menu**: fix rows marked red (missing or zero price, price above ₹1,00,000, the same item
twice, GST not 0, 5, 12 or 18). Amber rows are worth a look: a GST rate TableOS filled in, or a price ten times the
category's usual price. Nothing is saved until every row is right; then `Save menu` imports all rows at once.

## 10. The Windows app (billing PC)
Use it when billing must continue without internet.
- **First run**: enter the server address (TableOS support gives it to you; it may be filled in already), your owner email and
  password, then `Connect this PC` (first time) or `Restore this outlet on this PC` (replacing a PC). Close open orders, unpaid bills
  and the open shift in the browser POS before connecting.
- **Offline**: orders, KOTs, bills, payments and shifts keep working. The status area shows `Offline. N changes will sync when the
  internet is back.`, then `Syncing N changes…` and `All changes synced`. Nothing is counted twice.
- **Waiter phones**: on the restaurant Wi-Fi, open the address the billing PC shows (like `http://192.168.1.20:8787`), enter the
  6-digit pairing code once, then switch user by PIN. This works with the internet down as long as the router is on.
- **While the Windows app is connected**, the browser POS shows orders, bills and shifts as view-only. Menu, tables, staff and
  printer settings are still changed in the browser POS while online.
- **Your features offline**: each sync gives the PC a signed list of the features your plan includes, good for 14 days without
  internet. With 3 days or less left a yellow note asks you to connect. After 14 days offline the PC runs the Basic level and
  shows `Reconnect to the internet to renew your features`: open bills can still be paid, voided and printed and the open shift
  closed, but anything above Basic (like opening a new shift or a discount) waits until the PC syncs once. Changing the PC's
  clock does not change this. QR ordering needs the internet and pauses while the PC is offline.
- **Backups** are made on start, every 30 minutes and on close (the last 14 are kept). `Restore from backup` replaces the PC's data
  with the chosen backup; connect to the internet once afterwards so invoice numbers continue correctly.
- **Updates** install by themselves. The app checks for a new version a few minutes after it starts and every few hours, and
  downloads it in the background. It installs only when the outlet is quiet: no open shift, no print jobs waiting, no tables
  with open orders and no billing in the last 15 minutes. Close the shift at the end of the day and the update installs then;
  the app closes and opens again by itself in about a minute. Your bills, menu and settings stay as they were.
- **Updates screen** (`Updates` in the menu): the version this PC runs, what the updater is doing, and what it is waiting for
  (for example `A shift is open. The update installs after the shift is closed.`). `Check now` looks for a new version at once.
  New versions reach restaurants in stages, so `Version x is out. It reaches this restaurant in stages` means nothing is wrong.
- **What's new**: after an update the app opens on a page listing what changed. `Continue to tables` takes you back to work; the
  notes stay on the Updates screen.
- **Safety**: the app installs only updates signed by TableOS. If a new version does not start, the app goes back to the version
  before it by itself, with your data as it was, and shows `Version x did not start on this PC, so TableOS went back to y` on the
  Updates screen. That version is not tried again on this PC.

## 11. When something goes wrong
Every message says what to do next. Common ones:
| You see | Do this |
|---|---|
| `No internet connection. Saving is paused until you are back online.` | Wait for the connection, or use the Windows app at outlets that need offline billing. |
| `Wrong PIN. 4 attempts left.` | Check the PIN; after 5 wrong tries wait 5 minutes. |
| `A manager or owner must approve this discount. Enter their PIN.` | Ask a manager or the owner to type their PIN. |
| `Table T1 has a bill issued. Void the bill to change the order.` | Void the bill (with approval), change the order, bill again. |
| `No shift is open. Open a shift first.` | Open a shift on **Shift**. |
| `Network printing works only from the TableOS Windows app …` | Switch **Printer** to Virtual, or install the Windows app. |
| `Ordering is unavailable right now. Please ask the staff.` (guest page) | Open a till for the outlet, or check the Windows app is online. |
| `Reconnect to the internet to renew your features …` (Windows app) | Connect the billing PC to the internet; features come back at the next sync (within 15 seconds). |
| `… is paused until this PC reconnects to the internet to renew your features.` | Same: connect the billing PC to the internet once. |
| `This restaurant is suspended …` | Contact TableOS support. Open bills can still be finished. |

## Several outlets
If your restaurant has more than one outlet (TableOS support adds outlets for you):
- **Signing in.** After your password, choose the outlet this till is at. Your PIN works at every outlet.
- **Switch outlet.** Owners and managers see **Switch outlet** in the status bar. Pick the outlet and enter an owner or manager PIN of that outlet. The till then works for that outlet only. The Windows app always stays at its own outlet; when you connect it, enter the outlet code (for example SRK2).
- **Staff.** Staff belong to one outlet. Someone who works at two outlets gets a PIN at each.
- **Chain menu.** On Menu, **Add category** asks whether it is for this outlet only or for all outlets. Items in an "All outlets" category are sold everywhere. On another outlet's Menu screen, use **Outlet price** to set that outlet's own price or GST rate, or untick "Sell at this outlet". Stock (out of stock) is always per outlet.
- **Outlets screen (owner).** **Today** shows each outlet's sales, bills, open tables, till and printer. **Reports** adds outlets together (tax per rate and per outlet, top items, payment mix). **Compare** puts outlets side by side. **Menus** copies one outlet's own menu to another (items already there are skipped) or shares an outlet's menu with all outlets. **Data** makes an export of all your restaurant's data (a zip of CSV and JSON files with a GST summary) to keep or hand to your accountant; each export is kept 7 days and every export and download is in the activity log. How TableOS looks after your data: docs/data-protection.md.

## Kitchen display (KDS)
- **Stations.** Each outlet has stations, Kitchen and Bar to start. The owner opens **Kitchen** in the menu, then **Stations**, to rename them, add one (such as Tandoor), set "Late after" minutes, and choose which station each menu category goes to. Do this in the browser while online.
- **Sending.** Send to kitchen makes one KOT per station, so drinks print and show at the bar and food in the kitchen.
- **Kitchen screen.** Open TableOS on a kitchen tablet or screen (on the Windows app, pair it with the code like a waiter phone) and enter a kitchen PIN. Add kitchen staff on **Staff** with the role **Kitchen**; they only see the board. Tap a card to move it: **Start** (Preparing), **Mark ready**, **Mark served**. **Undo** moves it back one step. A cancel ticket shows in red; tap **Got it**.
- **Late.** A card gets an orange border and a **Late** tag when it waits longer than the station's target.
- **Sound.** Tap **Turn on sound** once on each screen; it chimes for every new KOT. **Mute** turns it off.
- **Waiters.** On the order screen, sent items show **Preparing**, **Ready** or **Served**.
- **No internet.** With the Windows app, the kitchen screen keeps working on the outlet Wi-Fi; the states reach the cloud when the internet is back.
