-- Vector indexes (book lesson 19.14; field guide F4). At bootcamp size
-- Postgres reads the whole table and computes exact cosine distances: EXPLAIN
-- shows a Seq Scan, which is fast (a few milliseconds) and exact. A vector
-- index starts to matter when a company's passages reach the thousands and
-- that scan costs real time. HNSW builds a graph of near neighbours and walks
-- it, so the search finds close passages without reading every row.
--
-- The index is approximate: a very close passage can occasionally be missed.
-- If the retrieval question set shows misses after the table grows, raise
-- hnsw.ef_search. The cosine operator class matches the `<=>` operator our
-- searches use; an index for another operator would never be chosen.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
