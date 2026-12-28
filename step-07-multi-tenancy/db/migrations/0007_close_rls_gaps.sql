-- Lesson 19.10: close the gaps row-level security does not cover by itself.
--
-- 1. TRUNCATE is not filtered by row-level security, so neither role may have
--    it: revoke it from the connector and from each table's owner. The owner
--    has every table privilege by default, so revoking from the owner too is
--    what makes the rule real (and a test checks the catalog afterwards).
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT n.nspname AS schema_name,
           c.relname AS table_name,
           pg_get_userbyid(c.relowner) AS owner_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE %I.%I FROM PUBLIC, app_connector, %I',
      target.schema_name, target.table_name, target.owner_name
    );
  END LOOP;
END
$$;

-- 2. A SECURITY DEFINER function runs with its owner's rights and skips the
--    caller's row-level security. New functions give EXECUTE to PUBLIC by
--    default, so revoke it from PUBLIC and app_connector in both business
--    schemas, and make the same rule apply to functions created later by the
--    owner. Built-in helpers such as current_setting live in pg_catalog and
--    stay available.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC, app_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- 3. A plain view runs with its owner's rights by default and skips the
--    caller's row-level security; a materialized view stores its rows and has
--    no policies at all. The connector needs neither, so revoke every
--    privilege on every view and materialized view from PUBLIC and
--    app_connector, and make any existing ordinary view run as its caller
--    (security_invoker = true) as a second guard.
DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT n.nspname AS schema_name, c.relname AS relation_name, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relkind IN ('v', 'm')
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE %I.%I FROM PUBLIC, app_connector',
      relation.schema_name, relation.relation_name
    );
    IF relation.relkind = 'v' THEN
      EXECUTE format(
        'ALTER VIEW %I.%I SET (security_invoker = true)',
        relation.schema_name, relation.relation_name
      );
    END IF;
  END LOOP;
END
$$;
