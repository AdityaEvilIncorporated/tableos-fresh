-- Activity log: the app may add entries and read them, never change or remove them.
REVOKE UPDATE, DELETE ON audit_log FROM tableos_app;
CREATE INDEX IF NOT EXISTS audit_log_outlet_idx ON audit_log(outlet_id, created_at DESC);

-- Safe retries: a request repeated with the same Idempotency-Key gets the first answer again.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id text PRIMARY KEY,
  status integer,
  content_type text,
  body text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idempotency_keys_created_idx ON idempotency_keys(created_at);

-- Outgoing email is retried a few times before it is left with its error.
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS next_try_at timestamptz;
