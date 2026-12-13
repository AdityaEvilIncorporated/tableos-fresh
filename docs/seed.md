# Seed data (`npm run db:seed`)

`npm run db:seed` migrates, then loads this data. Running it again changes no row counts.
Ids are derived from stable keys (`src/db/seed-data.ts`), so the SQLite hub
(`seedOutletSqlite(db, 'DEMO')`) gets the same ids as PostgreSQL.

| What | Value |
|---|---|
| Admin | `admin@tableos.test` / `demo-admin-pass`, role admin, TOTP on. Authenticator key (base32): `ADMIN_TOTP_BASE32` in `src/db/seed-data.ts` (SHA-1, 6 digits, 30 s) |
| Support admin | `support@tableos.test` / `demo-support-pass`, admin role Support, same authenticator key. Seeding again turns both admins on and puts their roles back (super admin, support). |
| Onboarding agent | `agent@tableos.test` / `demo-agent-pass`, admin role Onboarding agent, same authenticator key. Seeding again turns it on and puts the role back. |
| Demo Dhaba (DEMO) | 12 MG Road, Bengaluru 560001 · GSTIN 29ABCDE1234F1Z5 · FSSAI 11223344556677 · printer virtual, no hub |
| DEMO owner | `owner@demo.test` / `demo-owner-pass`, staff Priya PIN 9999 |
| DEMO staff | Arjun cashier 1111 · Meera manager 2222 · Ravi waiter 3333 |
| DEMO tables | T1–T30, 4 seats, codes DEMO-T1…DEMO-T30 |
| DEMO categories | Starters, Main Course, Breads, Desserts, Beverages |
| DEMO items | Paneer Tikka 25000 (5 %) · Dal Makhani Half 18000 / Full 30000 (5 %) · Veg Biryani 28000 (5 %) · Butter Naan 6000 (5 %) + Extra butter 1500 · Gulab Jamun 12000 (5 %, out of stock) · Fresh Lime Soda 9000 (18 %) |
| Second Cafe (CAFE) | 5 Park Street, Mumbai 400001 · GSTIN 27FGHIJ5678K1Z3 · owner `cafe-owner@demo.test` / `cafe-owner-pass`, staff Kabir PIN 8888 · tables C1–C5 · Cold Coffee 15000 (5 %) |
| Fresh Bowl (FRSH) | 3 Lodhi Road, New Delhi 110003 · GSTIN 07KLMNO9012P1Z1 · no owner, menu, tables or staff |
| Invitations (FRSH) | `new-owner@fresh.test` token `seed-invite-token-0001`, expires 2099-12-31 · `late-owner@fresh.test` token `seed-invite-token-expired`, expired 2026-01-01. Stored as SHA-256 of the token. |

No orders, tickets, bills, payments, refunds, approvals, shifts, print jobs or QR orders. Counters are empty.

For demos with history, `npm run db:demo` adds a separate sample restaurant (Spice Route Kitchen, outlet `SRK`); see docs/DEMO.md. It is not part of this contract.

## How the database is protected
- Tenant tables have `restaurant_id` (and `outlet_id`), with row-level security enabled and forced.
- The app role `tableos_app` only sees rows where `restaurant_id = app.restaurant_id`, set by
  `withTenant()` (`src/db/tenant.ts`). With no tenant set it sees nothing.
- The migrating (owner) role has its own allow-all policy for seeds and control-center work (`asAdmin()`).
- Auth tables, admin setup tokens and the email outbox are not granted to the app role at all.
- PINs: salted scrypt (`pin_hash`) plus a per-outlet HMAC (`pin_lookup`) to find the staff member and keep PINs unique.
