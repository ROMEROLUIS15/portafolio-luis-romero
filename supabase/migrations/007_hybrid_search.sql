-- Phase 3: Hybrid search combining pgvector cosine similarity and PostgreSQL
-- full-text search via Reciprocal Rank Fusion (RRF, k = 60).
-- Keeps the existing match_documents RPC intact as a fallback reference.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS fts tsvector GENERATED ALWAYS AS (
    CASE
      WHEN (metadata->>'source') = 'cronix-stats.json'
        THEN to_tsvector('english'::regconfig, content) || to_tsvector('simple'::regconfig, content)
      WHEN (metadata->>'lang') = 'es'
        THEN to_tsvector('spanish'::regconfig, content)
      ELSE
        to_tsvector('english'::regconfig, content)
    END
  ) STORED;

CREATE INDEX IF NOT EXISTS documents_fts_gin_idx
  ON documents USING gin (fts);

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
  ts_cfg      regconfig;
  raw_plain   text;
  or_query    tsquery;
  pool_limit  int;
BEGIN
  ts_cfg := CASE
    WHEN query_lang = 'es' THEN 'spanish'::regconfig
    ELSE 'english'::regconfig
  END;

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
      COALESCE(f.fts_rank, 0.0)::float AS fts_rank,
      (
        COALESCE(1.0 / (60.0 + v.rank_vec), 0.0) +
        COALESCE(1.0 / (60.0 + f.rank_fts), 0.0)
      )::float AS rrf_score
    FROM vec_candidates v
    FULL OUTER JOIN fts_candidates f ON v.id = f.id
  )
  SELECT
    e.id,
    e.content,
    e.source,
    e.lang,
    e.similarity,
    fused.fts_rank,
    fused.rrf_score
  FROM fused
  JOIN eligible e ON e.id = fused.id
  ORDER BY fused.rrf_score DESC, e.similarity DESC, e.id ASC
  LIMIT GREATEST(COALESCE(match_count, 6), 0);
END;
$$;
