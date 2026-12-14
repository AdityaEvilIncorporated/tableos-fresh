-- rollback: ALTER TABLE restaurants DROP COLUMN tax_regime; ALTER TABLE menu_items DROP COLUMN tax_class; ALTER TABLE order_items DROP COLUMN tax_class; ALTER TABLE bills DROP COLUMN tax_regime, DROP COLUMN vat_paise; ALTER TABLE bill_lines DROP COLUMN tax_class, DROP COLUMN vat_paise.
-- Tax-class model (Wave 0 task 0.5, src/core/tax.ts): GST regime per restaurant, a tax class per menu item and per
-- order and bill line, and state VAT on bills. NULL tax_class means GST at gst_rate, exactly as before, so every
-- existing restaurant, item and bill keeps its meaning. The class code carries its rate (gst_5, vat_2000, exempt).
-- safe-with-previous-app: yes (nullable columns and columns with defaults; the previous app never writes them)

-- regular: GST charged on a tax invoice. composition and unregistered: bill of supply, no GST on the bill.
-- Existing restaurants stay regular (their bills do not change); the setup wizard and the control center set it.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS tax_regime text NOT NULL DEFAULT 'regular'
  CHECK (tax_regime IN ('regular', 'composition', 'unregistered'));

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS tax_class text
  CHECK (tax_class IS NULL OR tax_class ~ '^(gst_(0|5|12|18)|vat_[1-9][0-9]{0,3})(_incl)?$|^exempt$');
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS tax_class text
  CHECK (tax_class IS NULL OR tax_class ~ '^(gst_(0|5|12|18)|vat_[1-9][0-9]{0,3})(_incl)?$|^exempt$');

ALTER TABLE bills ADD COLUMN IF NOT EXISTS tax_regime text NOT NULL DEFAULT 'regular'
  CHECK (tax_regime IN ('regular', 'composition', 'unregistered'));
ALTER TABLE bills ADD COLUMN IF NOT EXISTS vat_paise bigint NOT NULL DEFAULT 0 CHECK (vat_paise >= 0);

ALTER TABLE bill_lines ADD COLUMN IF NOT EXISTS tax_class text
  CHECK (tax_class IS NULL OR tax_class ~ '^(gst_(0|5|12|18)|vat_[1-9][0-9]{0,3})(_incl)?$|^exempt$');
ALTER TABLE bill_lines ADD COLUMN IF NOT EXISTS vat_paise bigint NOT NULL DEFAULT 0 CHECK (vat_paise >= 0);
