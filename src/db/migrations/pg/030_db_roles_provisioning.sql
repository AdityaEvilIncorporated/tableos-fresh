-- Database management C1: control center role, support read role, idempotent tenant provisioning.
-- rollback: DROP FUNCTION provision_restaurant(uuid, jsonb), tableos_ensure_role_access(); DROP TABLE provisioning_requests;
-- rollback: DROP POLICY admin_all / readonly_tenant on every table; DROP ROLE tableos_admin, tableos_readonly (asAdmin() then falls back to the owner role).
-- safe-with-previous-app: yes (adds roles, a table and functions; changes no existing column)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableos_admin') THEN
    CREATE ROLE tableos_admin NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableos_readonly') THEN
    CREATE ROLE tableos_readonly NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  -- The owner switches into these roles with SET LOCAL ROLE (see 004 for why SET is granted explicitly on 16+).
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE format('GRANT tableos_admin TO %I WITH INHERIT FALSE, SET TRUE', current_user);
    EXECUTE format('GRANT tableos_readonly TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  ELSE
    IF NOT pg_has_role(current_user, 'tableos_admin', 'MEMBER') THEN EXECUTE format('GRANT tableos_admin TO %I', current_user); END IF;
    IF NOT pg_has_role(current_user, 'tableos_readonly', 'MEMBER') THEN EXECUTE format('GRANT tableos_readonly TO %I', current_user); END IF;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO tableos_admin, tableos_readonly;
GRANT EXECUTE ON FUNCTION app_restaurant_id() TO tableos_readonly;

-- Global record of provisioning calls, so a retried create returns the first restaurant.
CREATE TABLE IF NOT EXISTS provisioning_requests (
  request_id uuid PRIMARY KEY,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS provisioning_requests_restaurant_idx ON provisioning_requests(restaurant_id);
ALTER TABLE provisioning_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE provisioning_requests FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'provisioning_requests'::regclass AND polname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON provisioning_requests TO tableos_app USING (restaurant_id = app_restaurant_id()) WITH CHECK (restaurant_id = app_restaurant_id());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'provisioning_requests'::regclass AND polname = 'owner_all') THEN
    EXECUTE format('CREATE POLICY owner_all ON provisioning_requests TO %I USING (true) WITH CHECK (true)', current_user);
  END IF;
END $$;
REVOKE ALL ON provisioning_requests FROM tableos_app;

/*
 * Called by the migration runner after every run, so tables added by any later migration are covered:
 * - tableos_admin (control center): read and write every table, through an admin_all policy where RLS is on;
 *   insert-only on audit tables; read-only on schema_migrations; no DDL (it owns nothing).
 * - tableos_readonly (support queries): SELECT on tenant tables, limited to app.restaurant_id.
 */
CREATE OR REPLACE FUNCTION tableos_ensure_role_access() RETURNS void
  LANGUAGE plpgsql
  AS $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname, c.relrowsecurity,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'restaurant_id' AND NOT a.attisdropped) AS tenant
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF t.relname = 'schema_migrations' THEN
      EXECUTE format('GRANT SELECT ON %I TO tableos_admin', t.relname);
    ELSIF t.relname IN ('audit_log', 'admin_audit_log') THEN
      EXECUTE format('GRANT SELECT, INSERT ON %I TO tableos_admin', t.relname);
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM tableos_admin', t.relname);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO tableos_admin', t.relname);
    END IF;
    IF t.relrowsecurity THEN
      IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t.relname)::regclass AND polname = 'admin_all') THEN
        EXECUTE format('CREATE POLICY admin_all ON %I TO tableos_admin USING (true) WITH CHECK (true)', t.relname);
      END IF;
      IF t.tenant AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', t.relname)::regclass AND polname = 'readonly_tenant') THEN
        EXECUTE format('CREATE POLICY readonly_tenant ON %I FOR SELECT TO tableos_readonly USING (restaurant_id = app_restaurant_id())', t.relname);
      END IF;
      IF t.tenant THEN
        EXECUTE format('GRANT SELECT ON %I TO tableos_readonly', t.relname);
      END IF;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.restaurants'::regclass AND polname = 'readonly_tenant') THEN
    CREATE POLICY readonly_tenant ON restaurants FOR SELECT TO tableos_readonly USING (id = app_restaurant_id());
  END IF;
  GRANT SELECT ON restaurants TO tableos_readonly;
  EXECUTE 'GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO tableos_admin';
END $$;
REVOKE ALL ON FUNCTION tableos_ensure_role_access() FROM PUBLIC;
SELECT tableos_ensure_role_access();

/*
 * Create a restaurant with everything it needs to start, in the caller's transaction.
 * Idempotent on p_request_id: a retry returns the first restaurant's id and creates nothing.
 * Payload (camelCase): name, address, gstin, fssai, outletCode, outletName?, ownerEmail?, existingOwner?, inviteTokenHash?,
 * inviteExpiresAt?, tables?: [{label, seats?}], categories?: [{name, items: [{name, pricePaise, gstRate, description?}]}].
 * Raises SQLSTATE 23505 with a hint naming the clash (outlet_code_taken, gstin_taken, email_taken).
 */
CREATE OR REPLACE FUNCTION provision_restaurant(p_request_id uuid, p jsonb) RETURNS uuid
  LANGUAGE plpgsql
  AS $$
DECLARE
  rid uuid;
  oid_ uuid;
  v_code text := upper(p->>'outletCode');
  cat jsonb;
  item jsonb;
  tbl jsonb;
  cid uuid;
  pos int;
  ipos int;
BEGIN
  IF p_request_id IS NULL THEN RAISE EXCEPTION 'request id is required' USING ERRCODE = '22004'; END IF;
  -- Two calls with the same request id wait for each other; two with the same outlet code too.
  PERFORM pg_advisory_xact_lock(hashtext('provision:' || p_request_id::text));
  SELECT restaurant_id INTO rid FROM provisioning_requests WHERE request_id = p_request_id;
  IF FOUND THEN RETURN rid; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('outlet-code:' || coalesce(v_code, '')));

  IF EXISTS (SELECT 1 FROM outlets WHERE outlets.code = v_code) THEN
    RAISE EXCEPTION 'Outlet code % is already in use. Choose another.', v_code USING ERRCODE = '23505', HINT = 'outlet_code_taken';
  END IF;
  IF EXISTS (SELECT 1 FROM restaurants WHERE gstin = upper(p->>'gstin')) THEN
    RAISE EXCEPTION 'A restaurant with this GSTIN already exists.' USING ERRCODE = '23505', HINT = 'gstin_taken';
  END IF;
  -- An existing owner may take on another restaurant when the admin says so (existingOwner).
  IF p ? 'ownerEmail' AND EXISTS (SELECT 1 FROM "user" WHERE lower(email) = lower(p->>'ownerEmail')
       AND NOT (coalesce((p->>'existingOwner')::boolean, false) AND "user".role = 'owner')) THEN
    RAISE EXCEPTION 'An account with this email already exists. Use another email for the owner.' USING ERRCODE = '23505', HINT = 'email_taken';
  END IF;

  INSERT INTO restaurants(name, address, gstin, fssai)
    VALUES (p->>'name', p->>'address', upper(p->>'gstin'), p->>'fssai') RETURNING id INTO rid;
  INSERT INTO outlets(restaurant_id, code, name)
    VALUES (rid, v_code, coalesce(nullif(p->>'outletName', ''), p->>'name')) RETURNING id INTO oid_;

  IF p ? 'inviteTokenHash' THEN
    INSERT INTO invitations(restaurant_id, email, token_hash, expires_at)
      VALUES (rid, lower(p->>'ownerEmail'), p->>'inviteTokenHash', (p->>'inviteExpiresAt')::timestamptz);
  END IF;

  pos := 0;
  FOR tbl IN SELECT * FROM jsonb_array_elements(coalesce(p->'tables', '[]'::jsonb)) LOOP
    pos := pos + 1;
    INSERT INTO tables(restaurant_id, outlet_id, label, seats, code, position)
      VALUES (rid, oid_, tbl->>'label', coalesce((tbl->>'seats')::int, 4), v_code || '-' || upper(tbl->>'label'), pos);
  END LOOP;

  pos := 0;
  FOR cat IN SELECT * FROM jsonb_array_elements(coalesce(p->'categories', '[]'::jsonb)) LOOP
    pos := pos + 1;
    INSERT INTO menu_categories(restaurant_id, outlet_id, name, position) VALUES (rid, oid_, cat->>'name', pos) RETURNING id INTO cid;
    ipos := 0;
    FOR item IN SELECT * FROM jsonb_array_elements(coalesce(cat->'items', '[]'::jsonb)) LOOP
      ipos := ipos + 1;
      INSERT INTO menu_items(restaurant_id, outlet_id, category_id, name, description, price_paise, gst_rate, position)
        VALUES (rid, oid_, cid, item->>'name', coalesce(item->>'description', ''), (item->>'pricePaise')::bigint, (item->>'gstRate')::int, ipos);
    END LOOP;
  END LOOP;

  INSERT INTO provisioning_requests(request_id, restaurant_id) VALUES (p_request_id, rid);
  RETURN rid;
END $$;
REVOKE ALL ON FUNCTION provision_restaurant(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION provision_restaurant(uuid, jsonb) TO tableos_admin;
