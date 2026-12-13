# How TableOS looks after your restaurant's data

A plain note for restaurant owners. It describes how TableOS works today; it is not a contract. Questions: TableOS support.

## What we keep

- Your restaurant, outlets, menu, tables, staff names and roles.
- Orders, kitchen tickets, bills, payments, refunds, shifts and day summaries.
- An activity log of who did what on the till (voids, discounts, refunds, menu changes).
- Your owner account email. Passwords and staff PINs are stored only as salted hashes; we cannot read them.
- Guests who order by QR give no name, phone number or other personal details.

We do not sell your data or use it for advertising. We do not keep card numbers; card and UPI payments are recorded only as an
amount, a method and a reference you type.

## Where it is kept

- In Google Cloud in India (Mumbai region, asia-south1), in a database where every row carries your restaurant's id and the
  database itself refuses to show one restaurant's rows to another (row-level security).
- Nightly copies go to a second Indian region (Delhi, asia-south2) so a regional outage cannot lose your data.
- If you use the TableOS Windows app, the outlet's data is also on that PC, with 14 local backups.

## Who can see it

- You, and the staff you add, through the app, limited by their role.
- TableOS support, only when you ask for help, through a read-only view. Each time they open it, the reason is recorded in your
  activity log and in our admin audit.
- Two TableOS super admins can reach the database directly for repairs. Each such access is written to the admin audit with a
  reason before it happens.

Every export or download of your data, by you or by us, is logged.

## How long we keep it

- Bills, payments, refunds, shifts and invoice numbers: 8 years, because GST law asks you to keep them.
- Activity log: 8 years.
- Orders and kitchen tickets: kept with the bills.
- Print jobs: 90 days. Signed-in sessions: 30 days after they end. Sent emails: 90 days.
- Backups: daily copies for 30 days, nightly off-site copies for 35 days, monthly copies for 13 months.

## Getting your data, and leaving

- **Export** (owner): Outlets → Data → Make export gives a zip with every table as CSV and JSON, a GST summary per month and
  rate, and checksums. Five exports an hour; each is kept 7 days.
- **Closing**: ask support. Your restaurant is archived (read only) or deleted. A deleted restaurant can be brought back for 30
  days. After that, a super admin may remove it for good, only after a fresh export has been made; you keep that export for your
  GST records. Removal deletes your rows from the live database; they leave the backups as those expire (at most 13 months).
- **Moving**: we can move your restaurant, or copy its menu and tables to a new restaurant, from an export.

## If something goes wrong

If we find that your data was seen by someone who should not have seen it, we tell you within 72 hours, with what happened and
what we did. Report anything suspicious to TableOS support.
