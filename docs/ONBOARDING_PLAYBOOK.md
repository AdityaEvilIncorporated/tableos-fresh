# Onboarding playbook: from "yes" to the first real bill in 20 minutes

For TableOS onboarding agents and support. The plan behind it is docs/onboarding-plan.md; screens and buttons are in
docs/ADMIN_GUIDE.md (control center) and docs/USER_GUIDE.md (owner). The clock runs from `Create restaurant` to the first
real bill. Everything before the visit is off the clock, so do it all before the visit.

## 1. Before the visit (any day, remote)

1. **Collect on WhatsApp:** restaurant name, address as printed on bills, GSTIN (or "not registered"), FSSAI number
   (14 digits), owner name, phone and email, a photo or file of the menu, table names, staff names and roles, printer model.
2. **Make a draft:** Restaurants → `Add restaurant` → fill what you have, pick a **template** (Cafe, Dhaba, Fine dining,
   QSR / counter, Bar) and a **plan**, then press `Save as draft`. Nothing is sent to the owner yet.
3. **Load the menu:** Menu → `Fast import` on the draft's outlet. Paste a list, upload CSV or Excel, or read a photo or PDF
   of the menu. Every row is shown for review; a photo or PDF needs `I checked every row` before `Save menu`. Fix the rows
   marked in red.
4. **Tables:** Tables → `Add many tables` with ranges like `T1-T12, F1-F4`. Download the QR sheet PDF and print it.
5. **Staff:** Staff → `Several staff at once`, one line each (`Ravi - cashier`). Print the PIN slips (shown once).
6. **Chain restaurant?** On the restaurant page use `Copy setup` from the outlet code of an existing outlet (menu, tables,
   kitchen stations, printer). Staff and PINs are never copied.
7. **Welcome kit:** Onboarding board → `Welcome kit (PDF)`. Print it with the QR sheet.

## 2. On the day (the 20-minute clock)

| Minute | You | Owner |
|---|---|---|
| 0 | Draft → `Create restaurant and invite owner`. Show the invite QR or send the WhatsApp link. | Opens the link, sets password and PIN. |
| 3 | | Signs in at `/login` on the billing device. The yellow line says `Setup is not finished`. |
| 4 | Walk through `/setup` with the owner. | Step 1 details, 2 tax, 3 menu (fix flagged items), 4 tables, 5 staff. |
| 12 | Printer: `Test print`, or `Use virtual printer for now` if the printer is not ready. `Check printer, phone and network` helps. | Scans the test QR with a phone. |
| 15 | | Step 7 `Make a test bill`: `TEST-000001`, "TEST - NOT A TAX INVOICE". |
| 16 | Check `Before you go live`: nothing `Needed`. | `Go live`. Test bills are removed, the trial starts. |
| 17-20 | Stay for the first real guest order. | First real bill, number 1. The board shows `First real bill` and the time. |

Keep the owner's hands on the device; you point. Never ask for, type or write down the owner's password or PINs.

## 3. When something goes wrong

| Problem | Do this |
|---|---|
| Printer will not print | `Use virtual printer for now`, handwritten KOT for the day; fix on day 1 (see readiness page tips). |
| Windows app will not install | Go live on the browser POS; install later. |
| Internet down | If the Windows app is connected, bill offline. Otherwise postpone, or bill on paper and enter later. |
| Menu is badly wrong | Before the first real bill: fix in Menu or re-import. After: fix forward. |
| Owner wants to stop | Mark the restaurant blocked on the board with the reason. Before real bills it can be archived. |
| Invite lost or expired | Board `Resend invite` (same link) or restaurant page `New invite link` (old one stops). |
| Stuck over 24 hours | The board marks it and emails you once. Call the owner, or mark blocked with the reason. |

After the first real bill there is no rollback of bills (tax records): suspend, then archive with export if needed.

## 4. First week

Open the board each day. Checks the data can answer tick themselves; call the owner for the rest.

- **Day 1:** first real bill done; a real printer works (not virtual); no failed prints.
- **Day 3:** bills on at least 2 days; look at menu edits since go-live (missing items?); staff bill with their own PINs.
- **Day 7:** a shift closed on every day with bills; owner has opened Reports; no support questions left open.

When every check is ticked, press `Go-live confirmed`. The restaurant leaves the board 7 days later.

## 5. Measuring

The board tiles show the median and average time from create to first real bill (last 30), the share within 20 minutes
and the most common blocked step. Review them weekly; a step that keeps blocking needs a product fix, not a faster agent.

## 6. Rules

- Agents work only on restaurants assigned to them; the board is read-only for the rest.
- Every action (create, invite, copy setup, block, first-week ticks, confirm) is in the admin audit log.
- No passwords or PINs in chat, email or notes. The welcome kit never contains a password.
