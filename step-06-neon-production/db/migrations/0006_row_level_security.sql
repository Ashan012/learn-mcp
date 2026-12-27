-- Row-level security (book lessons 19.8 and 19.9). These policies are the
-- second guard behind the tools' own org_id filters: even if a query forgets
-- its company filter, Postgres returns only the current company's rows.
--
-- ENABLE turns the policies on. FORCE makes them apply to the table's owner
-- too, so the owner role cannot read or write every company's rows by
-- accident and every role must set the company for its transaction.
--
-- Each policy is FOR ALL TO PUBLIC, so it covers every role, not only
-- app_connector: a policy written for one role would leave every other role
-- unfiltered.
--
-- The company comes from app.tenant_id, set for one transaction at a time
-- with set_config('app.tenant_id', $1, true). current_setting(..., true)
-- returns NULL when no company is set, and org_id = NULL is never true, so a
-- query with no company set sees no rows and writes no rows.
--
-- The same expression in USING and WITH CHECK does two jobs: USING filters
-- which rows a query may read, change or delete, and WITH CHECK refuses any
-- new or changed row that belongs to another company.

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- staging.flat_sales still holds each company's imported spreadsheet rows,
-- which compare_designs reads, so it is company data too. staging.sales_1nf
-- and public.schema_migrations stay owner-only and the connector has no
-- privilege on them.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
