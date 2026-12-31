-- Two roles for the database: the owner role that runs migrations, and the
-- connector role the Worker uses. The connector can read and write business
-- rows but cannot change the schema.
--
-- Create the role here, in SQL, never in the Neon console or API: a role
-- made there joins neon_superuser, which carries BYPASSRLS, and a role with
-- BYPASSRLS skips every row-level security policy.
--
-- Neon roles belong to the project, not one branch, so this migration is
-- written to run safely on each branch: it creates the role only if it is
-- missing and grants are repeatable.
--
-- No password is set here, because migration files are committed. Set the
-- password outside Git (Neon SQL editor or psql) before the Worker signs in.

-- A new role starts with every dangerous attribute off: NOSUPERUSER,
-- NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS. Only LOGIN is
-- turned on. The owner role may not ALTER those attributes afterwards,
-- because Postgres reserves them for superusers, and that is fine: the test
-- in test/roles.test.ts fails if the role ever has any of them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    EXECUTE 'CREATE ROLE app_connector LOGIN';
  END IF;
END
$$;

-- The connector may connect to this database and nothing more: no CREATE on
-- the database or on the public schema, so it cannot add objects.
DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM app_connector', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_connector', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO app_connector;
GRANT USAGE ON SCHEMA staging TO app_connector;

-- Business tables: read and write rows. No TRUNCATE, REFERENCES or TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO app_connector;

-- The flat spreadsheet is historical staging data, read by compare_designs
-- only, so the connector may read it but never write it.
GRANT SELECT ON TABLE staging.flat_sales TO app_connector;

-- staging.sales_1nf and public.schema_migrations stay owner-only.
