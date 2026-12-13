-- Plans: the effective plan state kept on the restaurant row, so the outlet hub honours read only at its next sync.
-- Rollback: ALTER TABLE restaurants DROP COLUMN plan_state;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS plan_state text NOT NULL DEFAULT 'active'
  CHECK (plan_state IN ('trial', 'active', 'grace', 'read_only'));
