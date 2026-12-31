-- Each company's own settings (book lesson 19.11): its currency, the month
-- its fiscal year starts, and the sales threshold it cares about. This table
-- is created by the same migration in every tenant database, shared and
-- dedicated, and is protected by the same forced row-level security as every
-- other business table.
--
-- The company's rules stay in data, not in code: one server serves every
-- company, and a company's row changes its behaviour without a code change.
-- The settings are cached in Workers KV under org:<orgId>:settings, and the
-- cache entry is cleared whenever this row changes.
CREATE TABLE public.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 7
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO app_connector;

-- TRUNCATE ignores row-level security, so nobody may have it.
DO $$
DECLARE
  owner_name text;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO owner_name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'company_settings';

  EXECUTE format(
    'REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, app_connector, %I',
    owner_name
  );
END
$$;
