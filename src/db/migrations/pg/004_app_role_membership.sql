-- PostgreSQL 16 gives a role's creator ADMIN but not SET on it, so withTenant()'s
-- SET LOCAL ROLE tableos_app would fail on managed databases (Cloud SQL). Grant SET explicitly.
DO $$
BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE format('GRANT tableos_app TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  ELSIF NOT pg_has_role(current_user, 'tableos_app', 'MEMBER') THEN
    EXECUTE format('GRANT tableos_app TO %I', current_user);
  END IF;
END $$;
