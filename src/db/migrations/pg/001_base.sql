-- Base: extensions and the app login role used for row-level security.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableos_app') THEN
    CREATE ROLE tableos_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

-- Let the owner connection switch to the app role inside withTenant().
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'tableos_app', 'MEMBER') THEN
    EXECUTE format('GRANT tableos_app TO %I', current_user);
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO tableos_app;
