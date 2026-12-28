-- The tenant directory (book lessons 19.7 and 19.11). One row per company
-- that needs anything other than the default: which isolation tier it uses
-- and which Hyperdrive binding reaches its database.
--
-- It lives in the shared database and holds routing data only, never a
-- company's business rows, so it has no row-level security. Only the owner
-- role may change it; the connector may read it so the tenant router can pick
-- the right database for a company. A company with no row here is on the
-- shared tier, in the shared database under row-level security.
--
-- Tier:
--   shared      one set of tables for every company, guarded by RLS.
--   enterprise  the company's own Neon database, reached through its own
--               Hyperdrive binding (HYPERDRIVE_ENTERPRISE).
CREATE TABLE public.tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL DEFAULT 'HYPERDRIVE'
    CHECK (database_binding ~ '^[A-Z][A-Z0-9_]*$')
);

COMMENT ON TABLE public.tenants IS
  'Tenant routing: isolation tier and database binding per company. No business data.';

REVOKE ALL ON TABLE public.tenants FROM PUBLIC, app_connector;
GRANT SELECT ON TABLE public.tenants TO app_connector;

-- TRUNCATE ignores row-level security and is not needed by anyone; revoke it
-- from the owner too, as 0007 did for the earlier tables.
DO $$
DECLARE
  owner_name text;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO owner_name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'tenants';

  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.tenants FROM PUBLIC, app_connector, %I',
    owner_name
  );
END
$$;
