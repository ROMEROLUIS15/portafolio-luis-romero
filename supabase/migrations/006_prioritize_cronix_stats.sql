-- The canonical Cronix statistics are shared across languages, even though
-- existing ingests store them as English. Leave stored metadata untouched.
CREATE OR REPLACE FUNCTION match_documents(
  query_embedding  vector(384),
  query_lang       text,
  match_count      int DEFAULT 5
)
RETURNS TABLE (
  id          bigint,
  content     text,
  source      text,
  lang        text,
  similarity  float
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    d.id,
    d.content,
    (d.metadata->>'source')::text    AS source,
    (d.metadata->>'lang')::text      AS lang,
    1 - (d.embedding <=> query_embedding) AS similarity
  FROM documents d
  ORDER BY
    CASE
      WHEN d.metadata->>'lang' = query_lang OR d.metadata->>'source' = 'cronix-stats.json' THEN 0
      ELSE 1
    END,
    d.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;
