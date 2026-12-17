-- pgTAP tests: atomic document replacement and selective cache invalidation.
BEGIN;
SET LOCAL search_path = public, extensions;

SELECT plan(16);

-- Use disposable IDs: sequence increments on the real sequence would not roll back.
CREATE SEQUENCE public.pgtap_cronix_stats_ids MINVALUE -9100 START WITH -9100;
GRANT USAGE ON SEQUENCE public.pgtap_cronix_stats_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id
  SET DEFAULT nextval('public.pgtap_cronix_stats_ids');

DELETE FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json';
INSERT INTO public.documents (content, embedding, metadata)
VALUES
  ('old Cronix stats', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"cronix-stats.json","lang":"en"}'),
  ('unrelated document', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"pgtap-cronix-unrelated"}');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES
  ('pgtap-cronix-only', 'en', 'old stats answer', '["cronix-stats.json"]', public.get_cronix_cache_generation()),
  ('pgtap-cronix-mixed', 'es', 'old mixed answer', '["profile-overview", "cronix-stats.json"]', public.get_cronix_cache_generation()),
  ('pgtap-cronix-other', 'en', 'unrelated answer', '["profile-overview"]', NULL),
  ('pgtap-cronix-empty', 'en', 'answer without sources', '[]', NULL),
  ('pgtap-cronix-similar', 'en', 'answer citing a different source', '["old-cronix-stats.json"]', NULL);

SELECT has_function('public', 'replace_cronix_stats', ARRAY['jsonb']);
SELECT ok(
  (SELECT NOT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog']
    FROM pg_proc WHERE oid = to_regprocedure('public.replace_cronix_stats(jsonb)')),
  'replacement uses invoker privileges and pins the search path'
);
SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.replace_cronix_stats(jsonb)'), 'EXECUTE'),
  'anon cannot execute the replacement'
);
SELECT ok(
  NOT has_function_privilege('authenticated', to_regprocedure('public.replace_cronix_stats(jsonb)'), 'EXECUTE'),
  'authenticated cannot execute the replacement'
);
SELECT ok(
  has_function_privilege('service_role', to_regprocedure('public.replace_cronix_stats(jsonb)'), 'EXECUTE'),
  'service_role can execute the replacement'
);

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_cronix_stats('[]')$$,
  '22023', NULL, 'an empty payload cannot clear the source'
);
SELECT throws_ok(
  $$SELECT public.replace_cronix_stats('[{"content":" ","embedding":[]}]')$$,
  '22023', NULL, 'a blank chunk cannot clear the source'
);
SELECT lives_ok(
  $$SELECT public.replace_cronix_stats(jsonb_build_array(
    jsonb_build_object('content', 'new first chunk', 'embedding', array_fill(2::real, ARRAY[384])),
    jsonb_build_object('content', 'new second chunk', 'embedding', array_fill(3::real, ARRAY[384]))
  ))$$,
  'service_role replaces the entire source and invalidates its cache in one call'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT content, embedding::text, metadata->>'lang', metadata->'chunk_index',
           (metadata->>'created_at')::timestamptz = created_at
    FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json'
    ORDER BY metadata->'chunk_index'$$,
  $$VALUES
    ('new first chunk', array_fill(2::real, ARRAY[384])::vector(384)::text, 'en', '0'::jsonb, true),
    ('new second chunk', array_fill(3::real, ARRAY[384])::vector(384)::text, 'en', '1'::jsonb, true)$$,
  'only the new chunks remain with correct embeddings, ordinal indexes, language and dates'
);
SELECT is(
  (SELECT count(*) FROM public.documents
   WHERE metadata->>'source' = 'pgtap-cronix-unrelated' AND content = 'unrelated document'),
  1::bigint, 'replacement preserves the unrelated document'
);
SELECT results_eq(
  $$SELECT cache_key FROM public.chat_cache WHERE cache_key LIKE 'pgtap-cronix-%' ORDER BY cache_key$$,
  $$VALUES ('pgtap-cronix-empty'), ('pgtap-cronix-other'), ('pgtap-cronix-similar')$$,
  'only cached answers citing Cronix are invalidated, including mixed sources'
);

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-cronix-rollback', 'en', 'keep on failure', '["cronix-stats.json"]', public.get_cronix_cache_generation());

CREATE TEMP TABLE expected_cronix_docs AS
SELECT id, content, embedding::text, metadata, created_at
FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json';

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_cronix_stats(jsonb_build_array(
    jsonb_build_object('content', 'valid first chunk', 'embedding', array_fill(4::real, ARRAY[384])),
    jsonb_build_object('content', 'invalid second chunk', 'embedding', ARRAY[1::real])
  ))$$,
  '22000', NULL, 'an invalid second embedding fails the replacement'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT id, content, embedding::text, metadata, created_at
    FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json' ORDER BY id$$,
  $$SELECT id, content, embedding, metadata, created_at FROM expected_cronix_docs ORDER BY id$$,
  'the previous documents survive an invalid embedding'
);

CREATE FUNCTION pg_temp.reject_cronix_cache_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fixture cache deletion denied';
END;
$$;

CREATE TRIGGER pgtap_reject_cronix_cache_delete
  BEFORE DELETE ON public.chat_cache
  FOR EACH ROW WHEN (OLD.cache_key = 'pgtap-cronix-rollback')
  EXECUTE FUNCTION pg_temp.reject_cronix_cache_delete();

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_cronix_stats(jsonb_build_array(
    jsonb_build_object('content', 'new chunk that must roll back', 'embedding', array_fill(4::real, ARRAY[384]))
  ))$$,
  'P0001', 'fixture cache deletion denied', 'a cache deletion error fails the replacement'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT id, content, embedding::text, metadata, created_at
    FROM public.documents WHERE metadata->>'source' = 'cronix-stats.json' ORDER BY id$$,
  $$SELECT id, content, embedding, metadata, created_at FROM expected_cronix_docs ORDER BY id$$,
  'the previous documents survive a cache deletion error'
);
SELECT is(
  (SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-cronix-rollback'),
  'keep on failure', 'the matching cached answer survives the failure'
);

SELECT * FROM finish();
ROLLBACK;
