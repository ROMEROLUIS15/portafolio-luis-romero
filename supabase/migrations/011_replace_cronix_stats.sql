-- Atomically replace Cronix documents and invalidate only answers citing them.
CREATE FUNCTION public.replace_cronix_stats(chunks jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  -- After waiting on the lock, DELETE must see any preceding replacement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Cronix stats replacement requires READ COMMITTED isolation'
      USING ERRCODE = '25000';
  END IF;

  IF jsonb_typeof(chunks) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Cronix stats replacement requires an array of chunks'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(chunks) = 0 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(chunks) AS chunk
    WHERE jsonb_typeof(chunk) IS DISTINCT FROM 'object'
       OR jsonb_typeof(chunk->'content') IS DISTINCT FROM 'string'
       OR chunk->>'content' !~ '[^[:space:]]'
       OR jsonb_typeof(chunk->'embedding') IS DISTINCT FROM 'array'
  ) THEN
    RAISE EXCEPTION 'Cronix stats replacement requires nonempty chunks with content and embeddings'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize only Cronix replacements (project namespace RAGP, resource 2).
  PERFORM pg_advisory_xact_lock(1380009808, 2);

  DELETE FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json';

  -- The vector(384) assignment cast validates dimensions and finite elements.
  INSERT INTO public.documents (content, embedding, metadata)
  SELECT item.chunk->>'content',
         ARRAY(SELECT jsonb_array_elements_text(item.chunk->'embedding')::real),
         jsonb_build_object(
           'source', 'cronix-stats.json', 'lang', 'en',
           'chunk_index', item.ordinal - 1, 'created_at', now()
         )
  FROM jsonb_array_elements(chunks) WITH ORDINALITY AS item(chunk, ordinal);

  DELETE FROM public.chat_cache WHERE sources @> '["cronix-stats.json"]'::jsonb;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.replace_cronix_stats(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_cronix_stats(jsonb) TO service_role;
