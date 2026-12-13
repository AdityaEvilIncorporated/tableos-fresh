-- Same column as PostgreSQL 012_plan_state.sql: the plan state the cloud sent at the last sync.
ALTER TABLE restaurants ADD COLUMN plan_state TEXT NOT NULL DEFAULT 'active';
