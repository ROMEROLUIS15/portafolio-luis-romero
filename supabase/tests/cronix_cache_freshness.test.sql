-- The real refresh and cache upsert share a transaction-scoped fence.
BEGIN;
SET LOCAL search_path = public, extensions;
SELECT plan(17);

CREATE SEQUENCE public.pgtap_cronix_freshness_ids MINVALUE -9200 START WITH -9200;
GRANT USAGE ON SEQUENCE public.pgtap_cronix_freshness_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id SET DEFAULT nextval('public.pgtap_cronix_freshness_ids');

SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.cronix_cache_state'::regclass),
  'the generation table has RLS');
SELECT ok(NOT has_function_privilege('anon', 'public.get_cronix_cache_generation()', 'EXECUTE'),
  'anon cannot fetch the generation');
SELECT ok(NOT has_function_privilege('authenticated', 'public.get_cronix_cache_generation()', 'EXECUTE'),
  'authenticated cannot fetch the generation');
SELECT ok(NOT has_table_privilege('anon', 'public.cronix_cache_state', 'SELECT')
          AND NOT has_column_privilege('anon', 'public.cronix_cache_state', 'generation', 'UPDATE'),
  'anon has no permission to read or modify the generation table');
SELECT ok(NOT has_table_privilege('authenticated', 'public.cronix_cache_state', 'SELECT')
          AND NOT has_column_privilege('authenticated', 'public.cronix_cache_state', 'generation', 'UPDATE'),
  'authenticated has no permission to read or modify the generation table');

SET LOCAL ROLE service_role;
DO $$ BEGIN
  PERFORM set_config('test.cronix_before', public.get_cronix_cache_generation()::text, true);
END $$;
SELECT ok(public.get_cronix_cache_generation() IS NOT NULL, 'service_role can read the generation');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES
  ('pgtap-fence-mixed', 'en', 'old mixed', '["cronix-stats.json", "profile-overview"]', public.get_cronix_cache_generation()),
  ('pgtap-fence-other', 'en', 'keep other', '["profile-overview"]', NULL);
SELECT is((SELECT count(*) FROM public.chat_cache WHERE cache_key = 'pgtap-fence-mixed'),
  1::bigint, 'a current-generation mixed answer can be cached');

SELECT lives_ok(
  $$SELECT public.replace_cronix_stats(jsonb_build_array(
    jsonb_build_object('content', 'current Cronix', 'embedding', array_fill(1::real, ARRAY[384]))
  ))$$,
  'the actual service-role refresh completes inside the test transaction'
);
SELECT isnt(public.get_cronix_cache_generation()::text, current_setting('test.cronix_before'),
  'successful refresh changes the generation');
SELECT results_eq(
  $$SELECT cache_key FROM public.chat_cache WHERE cache_key LIKE 'pgtap-fence-%' ORDER BY cache_key$$,
  $$VALUES ('pgtap-fence-other')$$, 'refresh invalidates mixed Cronix cache but not unrelated answers'
);

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES
  ('pgtap-fence-mixed', 'en', 'late old payload', '["cronix-stats.json"]', current_setting('test.cronix_before')::uuid),
  ('pgtap-fence-legacy', 'en', 'legacy payload', '["cronix-stats.json"]', NULL)
ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer, cronix_generation = excluded.cronix_generation;
SELECT is((SELECT count(*) FROM public.chat_cache WHERE cache_key IN ('pgtap-fence-mixed', 'pgtap-fence-legacy')),
  0::bigint, 'late and missing-generation upserts cannot recreate purged Cronix cache');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-fence-mixed', 'en', 'current payload', '["cronix-stats.json"]', public.get_cronix_cache_generation());
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-fence-mixed', 'en', 'current refresh', '["cronix-stats.json"]', public.get_cronix_cache_generation())
ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer, cronix_generation = excluded.cronix_generation;
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-fence-mixed'),
  'current refresh', 'a current-generation upsert can update an existing Cronix cache row');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-fence-mixed', 'en', 'stale conflict', '["cronix-stats.json"]', current_setting('test.cronix_before')::uuid)
ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer, cronix_generation = excluded.cronix_generation;
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-fence-mixed'),
  'current refresh', 'a late upsert cannot overwrite current cache');

UPDATE public.chat_cache SET answer = 'unfenced update', cronix_generation = NULL
WHERE cache_key = 'pgtap-fence-mixed';
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-fence-mixed'),
  'current refresh', 'an UPDATE without the generation cannot overwrite current cache');

DO $$ BEGIN
  PERFORM set_config('test.cronix_after', public.get_cronix_cache_generation()::text, true);
END $$;
RESET ROLE;
CREATE FUNCTION pg_temp.fail_cronix_cache_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fixture cache purge failed';
END;
$$;
CREATE TRIGGER pgtap_fail_cronix_cache_delete BEFORE DELETE ON public.chat_cache
FOR EACH ROW WHEN (OLD.cache_key = 'pgtap-fence-mixed')
EXECUTE FUNCTION pg_temp.fail_cronix_cache_delete();

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_cronix_stats(jsonb_build_array(
    jsonb_build_object('content', 'rolled back Cronix', 'embedding', array_fill(1::real, ARRAY[384]))
  ))$$,
  'P0001', 'fixture cache purge failed', 'a purge failure rolls back the refresh'
);
SELECT is(public.get_cronix_cache_generation()::text, current_setting('test.cronix_after'),
  'the previous generation survives the failed refresh');
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-fence-usable', 'en', 'still usable', '["cronix-stats.json"]', current_setting('test.cronix_after')::uuid);
SELECT results_eq(
  $$SELECT cache_key FROM public.chat_cache WHERE cache_key IN ('pgtap-fence-mixed', 'pgtap-fence-usable') ORDER BY cache_key$$,
  $$VALUES ('pgtap-fence-mixed'), ('pgtap-fence-usable')$$,
  'the previous Cronix cache and new writes with its generation remain usable'
);
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
