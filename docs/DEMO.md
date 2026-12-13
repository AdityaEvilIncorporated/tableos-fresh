# Demo: Spice Route Kitchen

A ready-made sample restaurant for showing TableOS to someone, with a week of trade already in it.
Run it on a local copy or a test server. **Do not load it into the live database you use for real restaurants.**

## Load it
```sh
npm ci
# .env filled in and loaded as in the README (DATABASE_URL, APP_DATABASE_URL, BETTER_AUTH_SECRET, ...)
npm run db:seed      # admin account and the test restaurants (docs/seed.md)
npm run db:demo      # Spice Route Kitchen with 7 days of history
npm run build && npm start
```
Open http://localhost:3000. `npm run db:demo` prints
`Sample restaurant loaded: Spice Route Kitchen (SRK), 93 bills from … to … .` (the count depends on the days).
Running it again prints `Sample restaurant already loaded … Nothing changed.` To start the demo over, drop and recreate
the database, then run both commands again.

## What is in it
| What | Value |
|---|---|
| Restaurant | Spice Route Kitchen, 42 FC Road, Shivajinagar, Pune 411005 · GSTIN 27AAPFS4821K1Z6 · FSSAI 11522998000123 · outlet code `SRK` · virtual printer |
| Owner sign-in | `owner@spiceroute.test` / `spice-owner-pass` · owner PIN `4321` (Kavya) |
| Staff PINs | Rohan manager `2468` · Sneha cashier `1357` · Imran waiter `8642` · Lata waiter `9753` |
| Tables | T1–T6 (4 seats), T7–T10 (2 seats), F1–F2 (6 seats), P1–P2 (8 seats). QR codes `SRK-T1` … `SRK-P2` |
| Menu | 8 categories, 27 items: variants (Chilli Paneer Dry/Gravy, Tandoori Chicken Half/Full, Biryani Regular/Family), add-ons (Butter Naan Garlic/Cheese, Butter Chicken Extra gravy), 5 % food and 18 % drinks. Rasmalai is out of stock |
| History | The 7 business days before the day you load it: a closed cash shift each day, 10–20 bills a day (more at weekends), paid by cash, card and UPI, a few 10 % discounts approved by Rohan, one cancelled item, one voided and re-issued bill, one ₹90 refund and one day ₹50 short at close |
| Today | T3 is Occupied with a ticket in the kitchen, F1 is Billed and waiting for payment, no shift is open |
| Control center admin | `admin@tableos.test` / `demo-admin-pass` and an authenticator code (key in docs/seed.md) |

Dates follow India time. The history is the same every time (fixed random seed), only shifted to the day you load it.

## A 10-minute walkthrough
1. **Sign in.** Go to `/login`, sign in as `owner@spiceroute.test`. You land on **Tables**: T3 Occupied, F1 Billed, and the
   `Out of stock: Rasmalai` banner.
2. **Open the shift.** Press `Ctrl+K`, enter Sneha's PIN `1357` (cashier). Open **Shift** → `Open shift`, opening cash `3000` → confirm.
3. **Take payment for F1.** Tables → F1 → open the bill → `Cash`, amount received a round figure above the total → `Record payment`. The change is shown,
   the receipt prints to **Prints** (virtual printer, 80 mm preview), and F1 turns Free.
4. **Take an order as a waiter.** `Ctrl+K`, PIN `8642` (Imran). Tables → T5 → tap Butter Chicken (choose Extra gravy), Butter Naan ×3,
   Chilli Paneer (choose Gravy) → `Send to kitchen`. KOT #… appears on **Prints**. Try Rasmalai: it is greyed out.
5. **Order by QR code like a guest.** On a phone (or a narrow browser window) open `http://<your computer's address>:3000/order/SRK-T7`,
   add a Sweet Lassi and press `Place order`. Keep a POS screen open so ordering is available. Back on the till, the
   **QR orders** badge shows 1 → `Accept`: the items go to T7 and a KOT prints.
6. **Bill with a discount.** As Sneha (`1357`), T5 → `Bill` (F4) → `Discount` → `Percentage (%)` 10 → the screen asks for a manager PIN: enter Rohan's `2468`
   → `Issue bill`. Choose `UPI` → `Record payment` (or use `Split into` to split the bill between guests).
7. **Fix a mistake.** On T3 `Cancel item` on a sent line, reason `Guest changed their mind` → a CANCELLED ticket prints.
8. **Close the shift.** **Shift** → `Close shift`, enter the counted cash → `Confirm`. It shows Expected, Counted and Difference.
9. **Owner's view.** `Ctrl+K`, PIN `4321` (Kavya). **Reports**: pick the last 7 days to see daily sales, GST per rate, payment mix and
   top items; pick a single day for the **Day summary** (sales against the same weekday last week, discounts, voids, refunds, cash short).
   **Activity** lists every bill, payment, void, refund and shift with who did it.
10. **Control center.** In another browser, `/admin/login` as the admin. Spice Route Kitchen is in the list; its setup checklist
    shows Menu, Tables, Staff, Printer and First bill all Done. `Suspend` shows what a suspended restaurant sees (reactivate after).

## Showing the Windows app
The installer (`TableOS-Setup-*.exe`, see docs/DEPLOY.md) needs a server address the PC can reach. For a demo, run the server
on a machine on the same network and type `http://<that machine's address>:3000` on the first-run screen, then sign in as the
owner and choose `Connect this PC`. Connect is refused while the outlet has open orders, unpaid bills or an open shift in the browser,
so first pay or void F1, bill and pay T3, and close the shift. After that the browser POS for SRK is view-only and the
billing PC works with the internet unplugged. Waiter phones open the address and 6-digit code shown on the billing PC.

## Other test data
`npm run db:seed` also loads Demo Dhaba (`owner@demo.test` / `demo-owner-pass`), Second Cafe and Fresh Bowl. Automated tests
use those; their exact contents are in docs/seed.md. Leave them as they are and use Spice Route Kitchen for demos.
