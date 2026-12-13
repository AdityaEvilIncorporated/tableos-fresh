-- Same columns as PostgreSQL 060_feature_switches.sql. The hub gets its features from a signed snapshot (Wave 0 task 0.3).
ALTER TABLE restaurants ADD COLUMN business_type TEXT;
ALTER TABLE restaurants ADD COLUMN level_id TEXT;
ALTER TABLE restaurants ADD COLUMN feature_version INTEGER NOT NULL DEFAULT 0;
