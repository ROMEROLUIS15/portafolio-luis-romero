-- Keep the strongest cosine candidate available to the answer gate without
-- changing RRF order or the number of returned rows.
CREATE OR REPLACE FUNCTION match_documents_hybrid(
  query_embedding  vector(384),
  query_text       text,
  query_lang       text,
  match_count      int DEFAULT 6
)
RETURNS TABLE (
  id          bigint,
  content     text,
  source      text,
  lang        text,
  similarity  float,
  fts_rank    float,
  rrf_score   float
)
LANGUAGE plpgsql
AS $$
DECLARE
  ts_cfg       regconfig;
  raw_plain    text;
  or_query     tsquery;
  result_limit int;
  pool_limit   int;
BEGIN
  ts_cfg := CASE
    WHEN query_lang = 'es' THEN 'spanish'::regconfig
    ELSE 'english'::regconfig
  END;

  result_limit := GREATEST(COALESCE(match_count, 6), 0);
  pool_limit := GREATEST(COALESCE(match_count, 6) * 3, 18);

  IF length(btrim(COALESCE(query_text, ''))) > 0 THEN
    raw_plain := NULLIF(plainto_tsquery(ts_cfg, query_text)::text, '');
    IF raw_plain IS NOT NULL THEN
      or_query := regexp_replace(raw_plain, ''' & ''', ''' | ''', 'g')::tsquery;
    END IF;
  END IF;

  RETURN QUERY
  WITH eligible AS (
    SELECT
      d.id,
      d.content,
      (d.metadata->>'source')::text AS source,
      (d.metadata->>'lang')::text   AS lang,
      (1 - (d.embedding <=> query_embedding))::float AS similarity,
      d.embedding,
      d.fts
    FROM documents d
    WHERE d.metadata->>'lang' = query_lang
       OR d.metadata->>'source' = 'cronix-stats.json'
  ),
  vec_candidates AS (
    SELECT
      e.id,
      row_number() OVER (ORDER BY e.embedding <=> query_embedding ASC, e.id ASC) AS rank_vec
    FROM eligible e
    ORDER BY e.embedding <=> query_embedding ASC, e.id ASC
    LIMIT pool_limit
  ),
  fts_candidates AS (
    SELECT
      e.id,
      ts_rank_cd(e.fts, or_query, 32)::float AS fts_rank,
      row_number() OVER (
        ORDER BY ts_rank_cd(e.fts, or_query, 32) DESC,
                 e.embedding <=> query_embedding ASC,
                 e.id ASC
      ) AS rank_fts
    FROM eligible e
    WHERE or_query IS NOT NULL
      AND e.fts @@ or_query
    ORDER BY fts_rank DESC, e.embedding <=> query_embedding ASC, e.id ASC
    LIMIT pool_limit
  ),
  fused AS (
    SELECT
      COALESCE(v.id, f.id) AS id,
      v.rank_vec,
      COALESCE(f.fts_rank, 0.0)::float AS fts_rank,
      (
        COALESCE(1.0 / (60.0 + v.rank_vec), 0.0) +
        COALESCE(1.0 / (60.0 + f.rank_fts), 0.0)
      )::float AS rrf_score
    FROM vec_candidates v
    FULL OUTER JOIN fts_candidates f ON v.id = f.id
  ),
  selected AS (
    SELECT e.id, e.content, e.source, e.lang, e.similarity, fused.fts_rank, fused.rrf_score
    FROM fused
    JOIN eligible e ON e.id = fused.id
    -- Reserve one slot for the top vector result only for multi-result requests.
    ORDER BY (result_limit > 1 AND fused.rank_vec IS NOT DISTINCT FROM 1) DESC,
             fused.rrf_score DESC, e.similarity DESC, e.id ASC
    LIMIT result_limit
  )
  SELECT
    selected.id, selected.content, selected.source, selected.lang,
    selected.similarity, selected.fts_rank, selected.rrf_score
  FROM selected
  ORDER BY selected.rrf_score DESC, selected.similarity DESC, selected.id ASC;
END;
$$;
