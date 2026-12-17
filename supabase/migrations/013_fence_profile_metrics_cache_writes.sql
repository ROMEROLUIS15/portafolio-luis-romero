-- Fence late writes from answers retrieved before a committed profile metrics refresh.
-- Keep acquisition, DDL and the one-time purge in the same transaction.
DO $migration$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(1380009808, 3);

  CREATE TABLE public.profile_metrics_cache_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation uuid NOT NULL
  );
  ALTER TABLE public.profile_metrics_cache_state ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE public.profile_metrics_cache_state FROM PUBLIC, anon, authenticated, service_role;
  GRANT SELECT, UPDATE (generation) ON TABLE public.profile_metrics_cache_state TO service_role;
  INSERT INTO public.profile_metrics_cache_state (generation) VALUES (pg_catalog.gen_random_uuid());

  CREATE FUNCTION public.get_profile_metrics_cache_generation()
  RETURNS uuid
  LANGUAGE sql
  STABLE
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $getter$
    SELECT generation FROM public.profile_metrics_cache_state WHERE singleton;
  $getter$;
  REVOKE ALL ON FUNCTION public.get_profile_metrics_cache_generation() FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.get_profile_metrics_cache_generation() TO service_role;

  ALTER TABLE public.chat_cache ADD COLUMN profile_metrics_generation uuid;
  DELETE FROM public.chat_cache WHERE sources @> '["profile-metrics.json"]'::jsonb;

  CREATE FUNCTION public.fence_profile_metrics_cache_write()
  RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $fence$
  DECLARE
    current_generation uuid;
  BEGIN
    IF NOT (NEW.sources @> '["profile-metrics.json"]'::jsonb) THEN
      RETURN NEW;
    END IF;
    IF NEW.profile_metrics_generation IS NULL OR current_setting('transaction_isolation') <> 'read committed' THEN
      RETURN NULL;
    END IF;

    -- INSERT runs before a conflict row lock. UPDATE may already hold a row
    -- needed by the refresh, so skip rather than wait for the exclusive lock.
    IF TG_OP = 'INSERT' THEN
      PERFORM pg_advisory_xact_lock_shared(1380009808, 3);
    ELSIF NOT pg_try_advisory_xact_lock_shared(1380009808, 3) THEN
      RETURN NULL;
    END IF;

    -- VOLATILE + READ COMMITTED give this query a fresh snapshot after any wait.
    SELECT generation INTO current_generation FROM public.profile_metrics_cache_state WHERE singleton;
    IF NEW.profile_metrics_generation IS DISTINCT FROM current_generation THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END;
  $fence$;
  REVOKE ALL ON FUNCTION public.fence_profile_metrics_cache_write() FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.fence_profile_metrics_cache_write() TO service_role;

  -- PostgreSQL runs triggers of the same kind in name order. For mixed
  -- citations, acquire Cronix (resource 2) before profile metrics (resource 3)
  -- on both the INSERT and conflict UPDATE paths.
  CREATE TRIGGER fence_profile_metrics_cache_write
    BEFORE INSERT OR UPDATE ON public.chat_cache
    FOR EACH ROW EXECUTE FUNCTION public.fence_profile_metrics_cache_write();

  CREATE FUNCTION public.replace_profile_metrics(chunks jsonb)
  RETURNS void
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog
  AS $replace$
  BEGIN
    -- After waiting on the lock, DELETE must see any preceding replacement.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'Profile metrics replacement requires READ COMMITTED isolation'
        USING ERRCODE = '25000';
    END IF;

    IF jsonb_typeof(chunks) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Profile metrics replacement requires an array of chunks'
        USING ERRCODE = '22023';
    END IF;

    IF jsonb_array_length(chunks) = 0 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(chunks) AS chunk
      WHERE jsonb_typeof(chunk) IS DISTINCT FROM 'object'
         OR chunk->>'source' IS DISTINCT FROM 'profile-metrics.json'
         OR chunk->>'lang' IS NULL
         OR chunk->>'lang' NOT IN ('en', 'es')
         OR jsonb_typeof(chunk->'content') IS DISTINCT FROM 'string'
         OR chunk->>'content' !~ '[^[:space:]]'
         OR jsonb_typeof(chunk->'embedding') IS DISTINCT FROM 'array'
    ) OR (
      SELECT count(DISTINCT chunk->>'lang') FROM jsonb_array_elements(chunks) AS chunk
    ) <> 2 THEN
      RAISE EXCEPTION 'Profile metrics replacement requires valid English and Spanish profile metrics chunks'
        USING ERRCODE = '22023';
    END IF;

    -- Serialize only profile metrics replacements (project namespace RAGP, resource 3).
    PERFORM pg_advisory_xact_lock(1380009808, 3);

    DELETE FROM public.documents WHERE metadata->>'source' = 'profile-metrics.json';

    -- The vector(384) assignment cast validates dimensions and finite elements.
    INSERT INTO public.documents (content, embedding, metadata)
    SELECT item.chunk->>'content',
           ARRAY(SELECT jsonb_array_elements_text(item.chunk->'embedding')::real),
           jsonb_build_object(
             'source', 'profile-metrics.json', 'lang', item.chunk->>'lang',
             'chunk_index', item.ordinal - 1, 'created_at', now()
           )
    FROM jsonb_array_elements(chunks) WITH ORDINALITY AS item(chunk, ordinal);

    UPDATE public.profile_metrics_cache_state SET generation = pg_catalog.gen_random_uuid() WHERE singleton;
    DELETE FROM public.chat_cache WHERE sources @> '["profile-metrics.json"]'::jsonb;
  END;
  $replace$;
  REVOKE ALL ON FUNCTION public.replace_profile_metrics(jsonb) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.replace_profile_metrics(jsonb) TO service_role;
END;
$migration$;
