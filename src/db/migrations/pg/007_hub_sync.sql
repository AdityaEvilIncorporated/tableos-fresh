-- The app role records which pushed hub changes it has applied.
GRANT SELECT, INSERT ON sync_receipts TO tableos_app;
CREATE INDEX IF NOT EXISTS terminals_outlet_kind_idx ON terminals(outlet_id, kind) WHERE revoked_at IS NULL;
