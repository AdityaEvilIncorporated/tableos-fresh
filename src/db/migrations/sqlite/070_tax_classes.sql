-- Same columns as PostgreSQL 070_tax_classes.sql (tax-class model, src/core/tax.ts). NULL tax_class = GST at gst_rate.
ALTER TABLE restaurants ADD COLUMN tax_regime TEXT NOT NULL DEFAULT 'regular' CHECK (tax_regime IN ('regular', 'composition', 'unregistered'));
ALTER TABLE menu_items ADD COLUMN tax_class TEXT;
ALTER TABLE order_items ADD COLUMN tax_class TEXT;
ALTER TABLE bills ADD COLUMN tax_regime TEXT NOT NULL DEFAULT 'regular' CHECK (tax_regime IN ('regular', 'composition', 'unregistered'));
ALTER TABLE bills ADD COLUMN vat_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bill_lines ADD COLUMN tax_class TEXT;
ALTER TABLE bill_lines ADD COLUMN vat_paise INTEGER NOT NULL DEFAULT 0;
