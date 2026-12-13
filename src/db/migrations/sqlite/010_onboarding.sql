-- Numbered 010 to leave room for other v2 hub migrations. Same columns as PostgreSQL 011_onboarding_plans.sql on the tables the hub keeps.
ALTER TABLE restaurants ADD COLUMN city TEXT;
ALTER TABLE restaurants ADD COLUMN owner_name TEXT;
ALTER TABLE restaurants ADD COLUMN owner_phone TEXT;
ALTER TABLE restaurants ADD COLUMN owner_email TEXT;
ALTER TABLE restaurants ADD COLUMN gst_registered INTEGER NOT NULL DEFAULT 1;
ALTER TABLE restaurants ADD COLUMN service_charge_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE restaurants ADD COLUMN packaging_charge_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bills ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0;
