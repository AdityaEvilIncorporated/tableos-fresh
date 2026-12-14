# Tax-class model (Wave 0 task 0.5)

One bill engine for every tax a restaurant bill can carry. Code: `src/core/tax.ts`. Migrations: PostgreSQL and SQLite `070_tax_classes.sql`.

## Tax classes

A class code carries its own rate, so a stored code never changes meaning.

| Code | Meaning | Offered today |
|---|---|---|
| `gst_0`, `gst_5`, `gst_12`, `gst_18` | GST at that rate, added to the price | Yes (menu GST rate) |
| `exempt` | No tax | Yes (menu `taxClass: "exempt"`) |
| `gst_<rate>_incl` | GST already inside the price | No: refused until tax-inclusive prices ship |
| `vat_<basis points>` | State VAT, e.g. `vat_2000` is 20 % (alcohol) | No: refused until alcohol billing ships (Wave 4) |
| `vat_<basis points>_incl` | State VAT inside the price | No |

`tax_class` is NULL on every item and line made before this change, and NULL means GST at `gst_rate`, so existing data keeps its meaning. New bill lines store their class. Order lines copy the item's class when ordered; an outlet's GST override on a chain item wins over the chain item's class.

## GST regime (restaurant setting)

| Regime | Bill heading | GST on the bill | GSTIN printed |
|---|---|---|---|
| `regular` | TAX INVOICE (BILL OF SUPPLY if no GSTIN, as before) | Yes, CGST + SGST per rate | Yes |
| `composition` | BILL OF SUPPLY + "Composition taxable person, not eligible to collect tax on supplies" | No | Yes |
| `unregistered` | BILL OF SUPPLY | No | No |

State VAT does not depend on the GST regime. Restaurants supply within their own state, so there is no IGST.

Set by the owner in the setup wizard (Tax step: "Not registered for GST", "Composition scheme") or by a super admin: `GET|PUT /api/admin/restaurants/:id/tax` with `{ taxRegime, reason, gstin? }` (audited as `restaurant.tax_regime`). New bills use the new regime at once (the hub at its next sync); issued bills keep the regime they were issued under. Every restaurant that existed before this change stays `regular`.

## Arithmetic

All paise; rates in basis points.
- Discount: as before, spread over the lines on the printed price.
- Exclusive GST: each half = taxable × rate / 20000, rounded half up (identical to the GST-only code).
- Inclusive GST: each half = gross × rate / (2 × (10000 + rate)), rounded half up; taxable = gross minus both halves, so the line adds up to the printed price.
- VAT: taxable × rate / 10000 rounded half up; inclusive: taxable = gross × 10000 / (10000 + rate) rounded half up, VAT = the rest.
- Total: taxable + CGST + SGST + VAT, rounded to the rupee.

## Bills, receipts and reports

- Bills: `tax_regime`, `vat_paise`; lines: `tax_class`, `vat_paise`. API adds `taxRegime`, `vat`, `vatTotals` and per line `taxClass`.
- Receipts print VAT rows after GST rows. GST-only bills print byte for byte as before.
- Reports: GST rows (`taxTotals`, `taxByOutlet`) come only from GST lines on tax invoices; `vatTotals` and a daily `vat` column are added; the day summary's tax includes VAT.
- Integrity check: totals add up with VAT and tax inside inclusive prices.

## Golden tests

`src/core/tax-golden.test.ts` (411 bills: totals and receipt bytes) and `src/api/tax-golden.test.ts` (a GST day through the API: bills, invoice numbers, printed receipts, bills list, daily report, day summary) were recorded from the GST-only code before the change. Regenerate only on purpose with `GOLDEN_WRITE=1`.

## Still to build on this model

- Alcohol billing (Wave 4): offer `vat_<rate>` classes on the menu behind `alcohol_billing`, state VAT rates per outlet's state, and decide whether liquor goes on a separate bill (many states require one).
- Tax-inclusive prices: offer `_incl` classes behind `tax_inclusive_prices`.
- Admin screen for the regime (the API is there); GSTIN per outlet for chains across states.
- GSTR-1 export (1.4) reads GST rows by rate; composition and unregistered bills are bills of supply.
