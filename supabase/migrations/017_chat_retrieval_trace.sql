-- Retrieval trace per question, text versions and health counts. Additive and safe to repeat:
-- old rows keep nulls, and the RLS and grants of chat_logs are unchanged.
-- Apply before deploying the `chat` function that writes these columns (otherwise its
-- chat_logs inserts fail and the rows are lost) and before running any load script.
ALTER TABLE public.chat_logs
  ADD COLUMN IF NOT EXISTS retrieval      jsonb,
  ADD COLUMN IF NOT EXISTS stage          text,
  ADD COLUMN IF NOT EXISTS code_version   text,
  ADD COLUMN IF NOT EXISTS corpus_version text;

-- One row per load of texts. `fingerprints` is a sorted array of {source, lang, hash}: no text.
CREATE TABLE IF NOT EXISTS public.corpus_versions (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version      text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  source       text        NOT NULL,
  chunks       int         NOT NULL,
  fingerprints jsonb       NOT NULL,
  evaluation   jsonb
);
ALTER TABLE public.corpus_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.corpus_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.corpus_versions TO service_role;

-- The function (supabase/functions/chat/retrieval-trace.ts) computes the same value.
CREATE OR REPLACE FUNCTION public.document_fingerprint(content text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT left(encode(sha256(convert_to(content, 'UTF8')), 'hex'), 12);
$$;

-- Derived from `documents`, so it is right whoever loaded them.
CREATE OR REPLACE FUNCTION public.current_corpus_version()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT public.document_fingerprint(coalesce(string_agg(line, E'\n' ORDER BY line COLLATE "C"), ''))
  FROM (
    SELECT concat_ws('|', coalesce(metadata->>'source', ''), coalesce(metadata->>'lang', ''),
                     public.document_fingerprint(content)) AS line
    FROM public.documents
  ) AS d;
$$;

CREATE OR REPLACE FUNCTION public.record_corpus_version(p_source text, p_evaluation jsonb DEFAULT NULL)
RETURNS text
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  WITH d AS (
    SELECT coalesce(metadata->>'source', '') AS source,
           coalesce(metadata->>'lang', '')   AS lang,
           public.document_fingerprint(content) AS hash
    FROM public.documents
  )
  -- One statement, so the version and the fingerprints come from the same rows.
  INSERT INTO public.corpus_versions (version, source, chunks, fingerprints, evaluation)
  SELECT public.document_fingerprint(coalesce(string_agg(
           concat_ws('|', source, lang, hash), E'\n' ORDER BY concat_ws('|', source, lang, hash) COLLATE "C"), '')),
         p_source,
         count(*)::int,
         coalesce(jsonb_agg(jsonb_build_object('source', source, 'lang', lang, 'hash', hash)
           ORDER BY concat_ws('|', source, lang, hash) COLLATE "C"), '[]'::jsonb),
         p_evaluation
  FROM d
  RETURNING version;
$$;

-- Replaces every row of one source in one transaction; used by the loader and by its restore.
CREATE OR REPLACE FUNCTION public.replace_document_source(p_source text, p_rows jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  -- Project namespace RAGP. The sources with their own replace function share its lock.
  v_resource int := CASE p_source
    WHEN 'profile-overview' THEN 1
    WHEN 'cronix-stats.json' THEN 2
    WHEN 'profile-metrics.json' THEN 3
    ELSE 4
  END;
BEGIN
  -- After waiting on the lock, DELETE must see any preceding replacement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'document source replacement requires READ COMMITTED isolation'
      USING ERRCODE = '25000';
  END IF;

  IF p_source IS NULL OR p_source !~ '[^[:space:]]' OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'document source replacement requires a source and an array of rows'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_rows) = 0 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) AS r
    WHERE CASE
      WHEN jsonb_typeof(r) IS DISTINCT FROM 'object'
        OR jsonb_typeof(r->'content') IS DISTINCT FROM 'string'
        OR jsonb_typeof(r->'embedding') IS DISTINCT FROM 'array'
        OR jsonb_typeof(r->'metadata') IS DISTINCT FROM 'object' THEN true
      ELSE r->>'content' !~ '[^[:space:]]'
        OR r->'metadata'->>'source' IS DISTINCT FROM p_source
        OR jsonb_array_length(r->'embedding') <> 384
    END
  ) THEN
    RAISE EXCEPTION 'document source replacement requires rows with content, a 384 vector and the source'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(1380009808, v_resource);

  DELETE FROM public.documents WHERE metadata->>'source' = p_source;

  INSERT INTO public.documents (content, embedding, metadata)
  SELECT r->>'content',
         ARRAY(SELECT jsonb_array_elements_text(r->'embedding')::real),
         r->'metadata'
  FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS item(r, ordinal)
  ORDER BY ordinal;

  -- Same fences as replace_cronix_stats and replace_profile_metrics.
  IF p_source = 'cronix-stats.json' THEN
    UPDATE public.cronix_cache_state SET generation = gen_random_uuid() WHERE singleton;
    DELETE FROM public.chat_cache WHERE sources @> '["cronix-stats.json"]'::jsonb;
  ELSIF p_source = 'profile-metrics.json' THEN
    UPDATE public.profile_metrics_cache_state SET generation = gen_random_uuid() WHERE singleton;
    DELETE FROM public.chat_cache WHERE sources @> '["profile-metrics.json"]'::jsonb;
  END IF;
END;
$$;

-- Counts for the alert (scripts/chat-health.ts): visitor traffic only, and no question text.
CREATE OR REPLACE FUNCTION public.chat_health(p_hours int DEFAULT 24)
RETURNS TABLE (
  questions            bigint,
  errors               bigint,
  busy                 bigint,
  client_reports       bigint,
  no_answer            bigint,
  without_code_version bigint,
  p95_ms               numeric
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF p_hours IS NULL OR p_hours < 1 THEN
    RAISE EXCEPTION 'the window must be a positive number of hours' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH w AS (
    SELECT coalesce(l.outcome, '') AS outcome,
           starts_with(coalesce(l.outcome, ''), 'client_') AS report,
           l.code_version,
           l.response_time_ms
    FROM public.chat_logs AS l
    WHERE l.created_at >= now() - make_interval(hours => p_hours)
      AND l.traffic IS DISTINCT FROM 'eval'
  )
  SELECT count(*) FILTER (WHERE NOT w.report),
         count(*) FILTER (WHERE w.outcome IN ('retrieval_error', 'provider_error', 'unhandled_error')),
         count(*) FILTER (WHERE w.outcome = 'rate_limited'),
         count(*) FILTER (WHERE w.report),
         count(*) FILTER (WHERE w.outcome IN ('abstained', 'no_evidence', 'invalid_output', 'invalid_evidence')),
         count(*) FILTER (WHERE NOT w.report AND w.code_version IS NULL),
         (percentile_cont(0.95) WITHIN GROUP (ORDER BY w.response_time_ms) FILTER (WHERE NOT w.report))::numeric
  FROM w;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.document_fingerprint(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.current_corpus_version() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.record_corpus_version(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.replace_document_source(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.chat_health(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.document_fingerprint(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.current_corpus_version() TO service_role;
GRANT EXECUTE ON FUNCTION public.record_corpus_version(text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.replace_document_source(text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.chat_health(int) TO service_role;
