-- Fence late writes from answers retrieved before a committed Cronix refresh.
-- Keep acquisition, DDL and the one-time purge in the same transaction.
DO $migration$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(1380009808, 2);

  CREATE TABLE public.cronix_cache_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation uuid NOT NULL
  );
  ALTER TABLE public.cronix_cache_state ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE public.cronix_cache_state FROM PUBLIC, anon, authenticated, service_role;
  GRANT SELECT, UPDATE (generation) ON TABLE public.cronix_cache_state TO service_role;
  INSERT INTO public.cronix_cache_state (generation) VALUES (pg_catalog.gen_random_uuid());

  CREATE FUNCTION public.get_cronix_cache_generation()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $getter$
    SELECT generation FROM public.cronix_cache_state WHERE singleton;
  $getter$;
  REVOKE ALL ON FUNCTION public.get_cronix_cache_generation() FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.get_cronix_cache_generation() TO service_role;

  ALTER TABLE public.chat_cache ADD COLUMN cronix_generation uuid;
  DELETE FROM public.chat_cache WHERE sources @> '["cronix-stats.json"]'::jsonb;

  CREATE FUNCTION public.fence_cronix_cache_write()
  RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $fence$
  DECLARE
    current_generation uuid;
  BEGIN
    IF NOT (NEW.sources @> '["cronix-stats.json"]'::jsonb) THEN
      RETURN NEW;
    END IF;
    IF NEW.cronix_generation IS NULL OR current_setting('transaction_isolation') <> 'read committed' THEN
      RETURN NULL;
    END IF;

    -- INSERT runs before a conflict row lock. UPDATE may already hold a row
    -- needed by the refresh, so skip rather than wait for the exclusive lock.
    IF TG_OP = 'INSERT' THEN
      PERFORM pg_advisory_xact_lock_shared(1380009808, 2);
    ELSIF NOT pg_try_advisory_xact_lock_shared(1380009808, 2) THEN
      RETURN NULL;
    END IF;

    -- VOLATILE + READ COMMITTED give this query a fresh snapshot after any wait.
    SELECT generation INTO current_generation FROM public.cronix_cache_state WHERE singleton;
    IF NEW.cronix_generation IS DISTINCT FROM current_generation THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END;
  $fence$;
  REVOKE ALL ON FUNCTION public.fence_cronix_cache_write() FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.fence_cronix_cache_write() TO service_role;

  CREATE TRIGGER fence_cronix_cache_write
    BEFORE INSERT OR UPDATE ON public.chat_cache
    FOR EACH ROW EXECUTE FUNCTION public.fence_cronix_cache_write();

  CREATE OR REPLACE FUNCTION public.replace_cronix_stats(chunks jsonb)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $replace$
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

    UPDATE public.cronix_cache_state SET generation = pg_catalog.gen_random_uuid() WHERE singleton;
    DELETE FROM public.chat_cache WHERE sources @> '["cronix-stats.json"]'::jsonb;
  END;
  $replace$;

END;
$migration$;
