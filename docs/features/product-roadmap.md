# TableOS: feature switches, improvements and build plan

For Ida · 14 December 2026 · based on main at f8af24b and your next-phase roadmap

## The short answer

The roadmap is strong. I would change three things about how it gets built.

1. **Build the feature switch system before any new feature.** Every feature added afterwards is born with a switch. Retrofitting switches onto 50 features later is far more work.
2. **Move some plumbing earlier.** The Windows hub auto-updater, automated subscription billing and in-app support are needed as soon as real restaurants pay you.
3. **Cut or reshape the risky items.** The Google review gate, soundbox auto-close, aggregator sync and daily profit figure need changes (details below).

## How the switches work

A feature is on for an outlet only when all of these are true:

| Layer | Who controls it | What it does |
| --- | --- | --- |
| Platform kill switch | Super admin | Turns a broken feature off for everyone |
| Entitlement | Plan, paid add-on, or admin override with expiry and reason | Decides what the restaurant is allowed to use |
| Restaurant and outlet switch | Your team only; the restaurant can request changes | Matches what they chose at onboarding |
| Dependencies | The system | Loyalty needs customer profiles; token display needs counter mode |

Role permissions then decide which staff can use it.

### What to build

- **One feature registry in code.** Each entry has a key, name, module, dependencies, level (restaurant or outlet), default, offline behaviour and what happens when turned off.
- **Database:** `plan_features`, `restaurant_addons`, `feature_overrides` and `feature_settings`, with the same row-level security as your other tenant tables.
- **One check everywhere.** The API refuses with `403 feature_off` or `plan_feature`, and the UI hides the menu item, button and shortcut. Hiding alone is not enough.
- **Offline hub:** sync a signed snapshot of entitlements and keep honouring it for a set period (say 14 days) without internet.
- **Limits join the same system.** Outlets, staff and tills become entitlements with a number, so plans are edited in one place.
- **Screens:** a Features tab with switches on the admin restaurant page, and a read-only Features page for owners with a Request button.

### Rules that stop switches breaking things

- Turning a feature off hides it but never deletes its data. History stays readable and exportable.
- Block switching off while something is open, such as unsettled credit accounts, pending QR orders or prepaid balances.
- Never reject a bill the hub already accepted offline because a switch changed before sync.
- A downgrade or expiry never stops staff closing bills that are already open.
- Existing restaurants keep everything they have today when the system ships.
- **Not switchable:** Billing (GST regular, composition or unregistered is a setting), invoice numbering, activity log, security, backups, data export, and FSSAI printing once configured.

### Presets

Extend your five templates (cafe, dhaba, fine dining, QSR, bar) to include a feature preset, so onboarding starts with a sensible set and your team adjusts it with the owner. A dhaba should not see reservations or alcohol VAT on day one.

### Onboarding and requests

1. Your team shows the owner every feature, grouped by module, with the preset already ticked.
2. Together you adjust the small switches, and your team saves them.
3. The owner sees what is on and what else exists, but cannot change the switches.
4. The owner taps **Request** on a feature. It lands in your admin inbox.
5. You quote the new monthly price or usage rate, and switch it on once the owner agrees.

Every change and request is logged. Daily controls such as out-of-stock, prices and menu edits stay with the restaurant.

## Customer presets and pricing

Each restaurant gets two choices at onboarding: its **business type** (cafe, dhaba, fine dining, QSR, bar) sets the menu and layout, and its **level** below sets the features. Each level includes the one above it.

| Level | Typical customer | How they work | Switched on |
| --- | --- | --- | --- |
| 1. Basic | Stall, chai or snack counter | Take order, send it to the kitchen as a printed slip or by voice, take cash or UPI, mark paid by hand | Menu, orders, manual cash and UPI, simple bill, daily sales |
| 2. Counter | Cafe, bakery, QSR | Pay first, token number, printed kitchen ticket | Tokens, parcel, variants and add-ons, bill-specific UPI QR, shifts, petty cash |
| 3. Dine-in | Family restaurant, dhaba | Waiters take orders at tables | Tables, waiter phones, split bill, discounts with PIN, staff roles |
| 4. Smart | Busy or full-service restaurant | Guests order by QR, kitchen works from screens | KDS, QR ordering, call staff, stock, expenses, P&L |
| 5. Automated | High-volume or growth-focused | Payments, messages and stock update themselves | Payment auto-confirm, WhatsApp, recipes, aggregators |

Multiple outlets and alcohol billing are separate packs that fit any level. The Cafe Experience pack (QR ordering and loyalty) can be added from level 2 up.

**Basic must work with tables, KDS, shifts and printer all switched off.** Test that path first, because the current build is shaped around tables and tickets.

### Pricing rules

- **No setup fee.** Adding a feature pack raises the monthly subscription.
- **Price packs, not small switches.** Minor options inside a pack change nothing on the bill.
- **Usage add-ons are billed by use:** WhatsApp messages, AI photo reads and similar. Show a live count, a monthly cap and an alert before the cap.
- **Mid-month changes:** charge additions pro rata, and apply removals from the next cycle.
- **Owner approval:** show the new monthly price or usage rate and record their yes before switching on.

## Every feature switch

**From** is the lowest preset that has the feature on. **Optional** starts off everywhere. **Built** means it is on main today.

**Always on, no switch:** billing, invoice numbering, staff sign-in and PINs, activity log, security, backups, data export, and FSSAI printing once entered.

### Orders and billing

| Switch | From | Status |
| --- | --- | --- |
| Menu and order taking | 1 | Built |
| Mark cash or UPI paid by hand | 1 | Built |
| Card payment record | 1 | Built |
| Split payment | 1 | Built |
| Void and refund | 1 | Built |
| Order notes | 1 | Built |
| Cancel kitchen ticket | 1 | Built |
| Out-of-stock flag | 1 | Built |
| Variants and add-ons | 2 | Built |
| Discounts with PIN | 2 | Built |
| Token numbers | 2 | New |
| Pay first, then kitchen | 2 | New |
| Parcel and packing charge | 2 | New |
| Hold order | 2 | New |
| Complimentary and staff meals | 3 | New |
| Split bill by item | 3 | New |
| Combos and thalis | Optional | New |
| Time-based menus | Optional | New |
| Coupons and happy hour | Optional | New |
| Tips | Optional | New |
| Service charge, voluntary | Optional | New |
| Tax-inclusive prices | Optional | New |
| Business customer GSTIN | Optional | New |
| Credit accounts | Optional | New |
| Delivery and phone orders | Optional | New |

### Tables and staff

| Switch | From | Status |
| --- | --- | --- |
| Tables, move and merge | 3 | Built |
| Waiter phones | 3 | Built |
| Staff roles | 3 | Built |
| Floor sections | Optional | New |
| Guest count | Optional | New |
| Waitlist | Optional | New |
| Attendance and salary record | 4 | New |
| Staff performance | 4 | New |

### Kitchen, printing and cash

| Switch | From | Status |
| --- | --- | --- |
| Printed bill | 1, can be off | Built |
| Printed kitchen ticket | 2, optional at 1 | Built |
| Network printer | 2 | Built |
| USB or Bluetooth printer | Optional | New |
| 58 mm paper | Optional | New |
| Cash drawer kick | Optional | New |
| Cash shifts | 2 | Built |
| Petty cash | 2 | New |
| Blind shift close | Optional | New |
| Bill-specific UPI QR | 2 | New |
| Kitchen screen and stations | 4 | Built |
| Multiple printer routing | 4 | New |
| Customer token screen | Optional | New |
| Regional-language tickets | Optional | New |

### Guest QR, customers and loyalty

| Switch | From | Status |
| --- | --- | --- |
| QR menu and ordering | 4 or Cafe pack | Built |
| Themed menu | Cafe pack | New |
| Live order tracker | Cafe pack | New |
| Call waiter, water, bill | 4 or Cafe pack | New |
| Diet filters and badges | Cafe pack | New |
| Ratings and feedback | Cafe pack | New |
| Digital stamp card | Cafe pack | New |
| The usual, shared cart, suggestions | Optional | New |
| Scratch rewards and birthday treats | Optional | New |
| Customer profiles | Cafe pack or 5 | New |
| Points, tiers, prepaid credit | 5 | New |

### Owner, stock and integrations

| Switch | From | Status |
| --- | --- | --- |
| Daily sales summary | 1 | Built |
| Full reports | 2 | Built |
| Expenses and vendor dues | 4 | New |
| Profit and loss | 4 | New |
| GSTR-1 and Tally export | Optional | New |
| Stock quantities and wastage | 4 | New |
| Recipes and auto-deduct | 5 | New |
| Offline Windows app | Optional | Built |
| Photo menu import | Usage add-on | Built |
| Email summary | Optional | Built |
| WhatsApp messages | Usage add-on | New |
| Payment auto-confirm | 5 | New |
| Swiggy, Zomato, ONDC | 5 | New |
| Card machine link | Optional | New |
| E-invoicing | Optional | New |
| Multiple outlets | Outlet pack | Built |
| Alcohol billing | Bar pack | New |

## The presets

| Preset | Adds to the one before | Hardware needed |
| --- | --- | --- |
| 1. Basic | Orders, hand-marked payments, simple bill, daily sales | One phone or PC |
| 2. Counter | Tokens, pay first, parcel, UPI QR, kitchen tickets, shifts | Plus a printer |
| 3. Dine-in | Tables, waiter phones, roles, split bill | Plus waiter phones |
| 4. Smart | Kitchen screen, QR ordering, expenses, P&L, stock | Plus a kitchen screen |
| 5. Automated | Payment auto-confirm, recipes, points, aggregators | Plus provider accounts |

Business type then adjusts the preset:

| Type | Also switch on |
| --- | --- |
| Cafe | Cafe Experience pack |
| Dhaba | Parcel, credit accounts |
| Fine dining | Floor sections, guest count, waitlist, service charge |
| QSR | Combos, customer token screen |
| Bar | Bar pack, time-based menus |

## Cafe Experience pack

This is the showpiece for aesthetic and new-age cafes. Guest ordering and waiter phones already work, so the new work is the look, the loyalty card and the delight.

**The guest's visit:** scan a designed table card, browse a menu in the cafe's own style, order, watch it being made, pay, and see a stamp land on their card.

| Feature | What the guest or owner sees | Build |
| --- | --- | --- |
| Themed QR menu | Cafe logo, colours, fonts and food photos; a few ready themes | First |
| QR ordering with waiter backup | Guest orders alone, or taps **Call waiter**, **Water** or **Bill** | First |
| Live order tracker | Received, preparing, ready, with a small animation | First |
| Digital stamp card | A cup that fills with each visit, tied to phone number, opened as a web page | First |
| Designed table cards | Print-ready QR stands matching the menu theme | First |
| The usual | Returning guests reorder their last order in one tap | Next |
| Pairs well with | Suggestions based on the cafe's own past bills | Next |
| Shared table cart | Friends add to one order from their own phones | Next |
| Surprise reward | A scratch card after some bills, with odds and budget set by the owner | Later |
| Birthday treat | A free item in the guest's birthday week, with consent | Later |
| Token and menu screen | A branded TV showing ready tokens and today's specials | Later |

### Loyalty card rules

- The owner picks the card design, the number of stamps and the reward.
- No app to install. The guest's phone number is the card.
- A guest verifies by OTP before redeeming, and staff cannot stamp their own number.
- WhatsApp delivery is a usage-billed add-on. The web card works without it.

### Keep it fast and reliable

- Keep the order page light: compressed photos that load as the guest scrolls, and simple animations.
- Guest QR ordering needs internet. If it drops, waiters take orders on their phones over the cafe's Wi-Fi.

**Timing:** build the items marked First in Wave 2, including the basic stamp card moved up from Wave 3. Show it to a few cafe owners before building the rest.

## Better ways for the proposed features

| Proposed | Problem | Do this instead |
| --- | --- | --- |
| Send 4–5 stars to Google, 1–3 to the owner | Google's review policy bans this kind of filtering and can remove reviews | Show every guest both the Google link and a private feedback box |
| Soundbox or webhook closes bills | A soundbox is not an integration by itself, and offline tills cannot verify payment | Free tier: bill-specific UPI QR and cashier confirms. Add-on: payment aggregator QR with webhook |
| UPI link with any VPA | Some UPI apps refuse prefilled payments to non-merchant IDs | Require a merchant VPA and test on the main UPI apps |
| WhatsApp stamp cards and alerts | Automatic sending needs the paid Cloud API, approved templates and opt-in | Start with manual `wa.me` text links; sell automation as an add-on |
| Web push and Apple or Google Wallet | More work, little reach; iPhone push needs the page added to home screen | Keep the web card, drop both for now |
| Offline loyalty | Two offline tills could spend the same balance twice | Earn stamps offline; redeem prepaid credit only online |
| Daily "Asli Profit" | Rent and salary lumps make single days misleading | Spread fixed costs by day and label it an estimate |
| AI expense capture | A misread handwritten bill corrupts vendor dues | Reuse your review screen; nothing saves unchecked |
| Salary management | Payroll rules are a product of their own | Attendance, salary figure and export only |
| Swiggy and Zomato sync | Needs partner approval or a paid middleware provider | Start with settlement-file reconciliation; apply for access early |
| Card machine bridge | Each provider is a separate integration | Build one when a paying customer asks |
| Tax-inclusive prices, then alcohol VAT later | Both rewrite billing maths twice | Add one tax-class model now (GST, VAT, exempt, inclusive or exclusive) |
| Regional-language KOTs | Many thermal printers cannot print Indian scripts as text | Print those lines as images and test on cheap printers |
| Guest pays online from QR | Depends on a payment gateway you do not have yet | Ship pay at table or counter first |

## Revised build order

| Wave | Goal | Contents |
| --- | --- | --- |
| 0: Foundation | Safe to extend | Merge PR #20, feature registry and entitlements, Features screens, tax-class model, signed hub auto-updater |
| 1: First paid outlets | Run a real counter | Counter mode and tokens, parcel, petty cash, blind close, NC bills, USB printer and drawer, UPI QR, GSTR-1 Excel, SaaS billing, in-app help and support inbox |
| 2: Reasons to choose you | Demo and owner value | Cafe Experience pack (themed QR menu, live status, call staff, stamp card), diet filters, reviews and feedback, expenses, vendor dues, P&L, usage health, onboarding board and welcome kit |
| 3: Retention | Bring guests back | Points, tiers and prepaid credit, coupons, WhatsApp add-on |
| 4: Scale | Chains and bars | Alcohol billing, inventory and recipes, aggregators, card machine, e-invoicing, more languages |

Items not listed (floor sections, combos, delivery, split bill, service charge) can go into whichever wave your first customers ask for.

## Done means

A feature ships only when it has:

- a registry entry, plan assignment and role permissions;
- tests with the switch both on and off;
- defined behaviour offline, on downgrade and with old data;
- customer data handling that follows the DPDP Act, with consent for marketing and a way to delete.

## Still to decide

1. The monthly price of each level and pack.
2. Which level your first five customers are likely to need.
