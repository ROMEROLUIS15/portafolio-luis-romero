-- Atomically replace the Spanish and English profile overview documents.
CREATE FUNCTION public.replace_profile_overview(
  en_content text,
  en_embedding real[],
  es_content text,
  es_embedding real[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  -- After waiting on the lock, DELETE must see any preceding replacement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'profile overview replacement requires READ COMMITTED isolation'
      USING ERRCODE = '25000';
  END IF;

  IF en_content IS NULL OR en_content !~ '[^[:space:]]'
    OR es_content IS NULL OR es_content !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'profile overview requires English and Spanish content'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize only overview replacements (project namespace RAGP, resource 1).
  PERFORM pg_advisory_xact_lock(1380009808, 1);

  DELETE FROM public.documents WHERE metadata->>'source' = 'profile-overview';

  -- The vector(384) column validates both arrays using pgvector's assignment cast.
  INSERT INTO public.documents (content, embedding, metadata)
  VALUES
    (es_content, es_embedding, jsonb_build_object(
      'source', 'profile-overview', 'lang', 'es', 'chunk_index', 0, 'created_at', now()
    )),
    (en_content, en_embedding, jsonb_build_object(
      'source', 'profile-overview', 'lang', 'en', 'chunk_index', 0, 'created_at', now()
    ));
END;
$$;

REVOKE EXECUTE ON FUNCTION public.replace_profile_overview(text, real[], text, real[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_profile_overview(text, real[], text, real[])
  TO service_role;
