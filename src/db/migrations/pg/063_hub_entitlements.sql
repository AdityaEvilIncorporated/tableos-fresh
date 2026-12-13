-- rollback: DROP INDEX IF EXISTS feature_snapshots_terminal_idx; ALTER TABLE feature_snapshots DROP COLUMN terminal_id, DROP COLUMN key_id, DROP COLUMN payload_text;
-- Hub entitlement snapshot (docs/features/feature-switches-spec.md section 5, Wave 0 task 0.3): which Windows app a
-- snapshot was signed for, the id of the public key that signs it, and the exact signed text (jsonb would re-encode it).
-- safe-with-previous-app: yes (nullable columns on a table nothing wrote before)
ALTER TABLE feature_snapshots ADD COLUMN IF NOT EXISTS terminal_id uuid REFERENCES terminals(id);
ALTER TABLE feature_snapshots ADD COLUMN IF NOT EXISTS key_id text;
ALTER TABLE feature_snapshots ADD COLUMN IF NOT EXISTS payload_text text;
CREATE INDEX IF NOT EXISTS feature_snapshots_terminal_idx ON feature_snapshots(terminal_id, issued_at DESC);
