# TableOS design system

## Principles
1. **One tap, one item.** Adding an item never opens a dialog unless a choice is required (variant/add-on).
2. **Money first.** Running totals are always visible, 32 px bold, tabular numerals, Indian grouping (₹1,23,456.50).
3. **Status is never colour alone.** Every status = icon + word + tint (Free ✓, Occupied ⏱, Billed ₹).
4. **Calm under rush.** Neutral teal-grey surfaces; saffron-red `--accent` is reserved for kitchen and attention.
5. **Errors say what failed and what to do next.** e.g. "Printer not reachable at 192.168.1.50:9100. Check it is on, then Retry."
6. Offline is normal, not an error.

## Grid and breakpoints
- Desktop POS: app shell = 88 px icon nav + content + 36 px status bar. Content uses 12 columns, 24 px gutters. Targets 1366×768 and 1920×1080; no page scroll on the Tables and Order screens (inner panels scroll).
- Order screen: categories 200 px | items fluid grid (min card 160 px) | order panel 360 px.
- Phone (waiter 360–414, customer QR 360): single column, 16 px margins, sticky bottom action bar, never horizontal scroll (chips wrap).
- Breakpoints: ≤480 phone, 481–1023 tablet (nav collapses to bottom bar), ≥1024 desktop.
- Spacing scale 4/8/12/16/24/32/48. Radius 6/10/16. Touch target ≥44 px.

## Typography
Public Sans (Google Fonts) only. 12/14/16/20/28/32. Weights 400/600/700. Money uses tabular numerals.

## Components and states
Each has default, hover, focus (3 px `--focus` ring, 2 px offset), disabled (50 % opacity, not-allowed), error (`--danger` border + message below + icon), loading (skeleton or spinner, label kept).
Button (primary/secondary/danger) · Text field + label · Select · Table card · Menu item card · Order line (qty stepper) · Status chip · Status bar · Modal (PIN + reason) · Toast · Empty state · Tabs (Cash/Card/UPI) · Banner (offline, print failed with Retry).

## Keyboard shortcuts (shown on buttons as `.kbd`)
F1 Tables · F2 Send to kitchen · F3 Search menu · F4 Bill · F5 Record payment · F6 Discount · Esc close/back · Ctrl+K switch staff (PIN) · / focus search · Enter on a focused item adds one · +/− change quantity of selected line · Ctrl+P print.

## Offline and sync
- Status bar always shows: online/offline, sync text, printer state.
- Online and clean: "All changes synced". Offline: "Offline: N changes waiting" (icon cloud_off + text, warning tint). Syncing: "Syncing N changes…".
- Orders, bills, payments and shifts work offline and queue in order. Reports show "Offline: totals from this terminal only". QR orders and control center need internet; the QR page shows "Ordering is unavailable right now. Please ask the staff."
- Browser POS follows the same screens; where an outlet uses the Windows app it is view-only for orders and bills.

## Print rules (80 mm thermal)
Black only, no greys, no images, monospace, 48 characters per line, left/right aligned with spaces, lines of `-` or `=` as separators, ₹ written as `Rs` if the printer font lacks it. Kitchen ticket: new items only, big table and time, notes under item, "REPRINT" banner on reprints; no prices. GST bill: outlet, GSTIN, FSSAI, invoice number, items, discount, CGST and SGST on separate lines, round off, total. Print failure: banner + "Retry".
