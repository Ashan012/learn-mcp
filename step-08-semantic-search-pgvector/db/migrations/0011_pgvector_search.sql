-- Search by meaning (book lessons 19.13 to 19.16). Passages and their
-- embeddings live in the same Neon database, under the same forced
-- row-level security, as every other business table. There is no separate
-- vector database with its own copy of each company's documents.
--
-- The vector extension adds the `vector` type and the cosine distance
-- operator `<=>`. The column size (1024) must match the model that makes the
-- embeddings, bge-m3 on Workers AI; a vector of another length is refused.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document a company has loaded, so a citation can name it and a
-- new version can replace the old one.
CREATE TABLE public.policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (org_id, document_id)
);

-- One rule per passage: the smallest piece that makes sense alone, stored
-- with its document and line number so every answer can cite exactly where
-- it came from. The company is in the key, as in every business table.
CREATE TABLE public.policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL CHECK (line BETWEEN 1 AND 1000),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 2000),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a plain description and its embedding, so find_products can
-- search the catalog by meaning. The descriptions are part of the sample
-- data, written here the same way the products were.
ALTER TABLE public.products ADD COLUMN description text;
ALTER TABLE public.products ADD COLUMN description_embedding vector(1024);

UPDATE public.products
SET description = CASE name
  WHEN 'Office Chair' THEN
    'A padded swivel chair on wheels, adjustable for height, for sitting at a desk all day.'
  WHEN 'Desk Lamp' THEN
    'A small lamp that lights a desk for reading and writing.'
  WHEN 'Standing Desk' THEN
    'A height-adjustable desk that lets you work standing up or sitting down.'
  WHEN 'Filing Cabinet' THEN
    'A lockable steel cabinet with drawers for storing paper files and records.'
  WHEN 'Ergonomic Keyboard' THEN
    'A curved keyboard designed to keep wrists and hands comfortable during long typing sessions.'
  WHEN 'Wireless Mouse' THEN
    'A battery-powered mouse that connects to a computer without a cable.'
  WHEN 'Notebook Pack' THEN
    'A pack of lined paper notebooks for writing notes by hand.'
  WHEN 'Gel Pen Box' THEN
    'A box of smooth-writing ink pens for everyday office writing.'
  WHEN 'Monitor Stand' THEN
    'A raised stand that holds a computer screen at eye level and frees space below it.'
  WHEN 'Whiteboard' THEN
    'A wall-mounted board for writing notes with dry-erase markers in meetings.'
  ELSE NULL
END
WHERE name IN (
  'Office Chair', 'Desk Lamp', 'Standing Desk', 'Filing Cabinet',
  'Ergonomic Keyboard', 'Wireless Mouse', 'Notebook Pack', 'Gel Pen Box',
  'Monitor Stand', 'Whiteboard'
);

-- Row-level security, exactly as migration 0006 set it for the earlier
-- tables: ENABLE turns the policies on, FORCE makes them apply to the owner
-- too, and one FOR ALL TO PUBLIC policy checks the company in USING and in
-- WITH CHECK. current_setting(..., true) returns NULL when no company is set,
-- and org_id = NULL is never true, so a query without a company sees nothing.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents,
  public.policy_passages
TO app_connector;

-- TRUNCATE ignores row-level security, so nobody may have it (as in 0007).
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.relname AS table_name,
           pg_get_userbyid(c.relowner) AS owner_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('policy_documents', 'policy_passages')
  LOOP
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, app_connector, %I',
      target.table_name, target.owner_name
    );
  END LOOP;
END
$$;

-- Migration 0008 revoked EXECUTE on new functions from PUBLIC, which also
-- covers the functions the vector extension adds (`<=>` calls one of them).
-- The connector needs them to run a similarity search, so grant them back to
-- app_connector only.
DO $$
DECLARE
  fn record;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS signature
    FROM pg_proc p
    JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
    JOIN pg_extension e ON e.oid = d.refobjid
    WHERE e.extname = 'vector'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_connector', fn.signature);
  END LOOP;
END
$$;
