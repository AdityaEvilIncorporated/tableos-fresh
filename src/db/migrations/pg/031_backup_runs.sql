-- Database management C2: one row per backup, export, verify, restore drill, restore and retention run.
-- rollback: DROP TABLE backup_runs;
-- safe-with-previous-app: yes (new global table)
CREATE TABLE IF NOT EXISTS backup_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('automated', 'export', 'verify', 'drill', 'restore', 'retention', 'dr_test', 'integrity')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  size_bytes bigint,
  location text NOT NULL DEFAULT '',
  -- Checks run (verify, drill, integrity): [{name, ok, detail}].
  checks jsonb NOT NULL DEFAULT '[]',
  error text,
  -- Row counts at export, PITR state, RTO seconds for drills, counts removed by retention, etc.
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS backup_runs_kind_started_idx ON backup_runs(kind, started_at DESC);
REVOKE ALL ON backup_runs FROM tableos_app;
