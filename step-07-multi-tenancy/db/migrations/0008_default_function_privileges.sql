-- The per-schema ALTER DEFAULT PRIVILEGES in 0007 could not remove PUBLIC's
-- built-in EXECUTE on functions: a schema-level default ACL starts empty and
-- only adds grants. The global default privilege is the one to revoke, and it
-- covers every schema the owner creates functions in (public, staging and
-- any added later), so a new function is never executable by PUBLIC or, as a
-- result, by app_connector.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
