-- Exercise the service-role replacement and the real cache triggers together.
BEGIN;
SET LOCAL search_path = public, extensions;
SELECT plan(24);

SELECT has_table('public', 'profile_metrics_cache_state', 'profile metrics has independent generation state');
SELECT has_function('public', 'get_profile_metrics_cache_generation', ARRAY[]::name[], 'profile generation RPC exists');
SELECT has_function('public', 'replace_profile_metrics', ARRAY['jsonb']::name[], 'profile replacement RPC exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.profile_metrics_cache_state'::regclass),
  'generation table has RLS');
SELECT ok(NOT has_function_privilege(role, 'public.get_profile_metrics_cache_generation()', 'EXECUTE')
          AND NOT has_function_privilege(role, 'public.replace_profile_metrics(jsonb)', 'EXECUTE')
          AND NOT has_table_privilege(role, 'public.profile_metrics_cache_state', 'SELECT')
          AND NOT has_column_privilege(role, 'public.profile_metrics_cache_state', 'generation', 'UPDATE'),
  role || ' cannot read or modify profile generation or call replacement')
FROM (VALUES ('anon'), ('authenticated')) AS roles(role);

CREATE SEQUENCE public.pgtap_metrics_ids MINVALUE -9400 START WITH -9400;
GRANT USAGE ON SEQUENCE public.pgtap_metrics_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id SET DEFAULT nextval('public.pgtap_metrics_ids');

CREATE FUNCTION pg_temp.profile_metrics_chunks(label text, es_dimensions int DEFAULT 384)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    jsonb_build_object('content', label || ' en', 'lang', 'en', 'source', 'profile-metrics.json',
      'embedding', array_fill(1::real, ARRAY[384])),
    jsonb_build_object('content', label || ' es', 'lang', 'es', 'source', 'profile-metrics.json',
      'embedding', array_fill(1::real, ARRAY[es_dimensions]))
  );
$$;

SET LOCAL ROLE service_role;
DO $$ BEGIN
  PERFORM set_config('test.profile_before', public.get_profile_metrics_cache_generation()::text, true);
  PERFORM set_config('test.cronix_before_profile', public.get_cronix_cache_generation()::text, true);
END $$;
SELECT ok(public.get_profile_metrics_cache_generation() IS NOT NULL, 'service role can read the profile generation');
INSERT INTO public.documents (content, embedding, metadata)
VALUES
  ('old profile', array_fill(1::real, ARRAY[384]), '{"source":"profile-metrics.json","lang":"en"}'),
  ('keep Cronix', array_fill(1::real, ARRAY[384]), '{"source":"cronix-stats.json","lang":"en"}'),
  ('keep overview', array_fill(1::real, ARRAY[384]), '{"source":"profile-overview","lang":"es"}');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
VALUES
  ('pgtap-metrics-mixed', 'en', 'old mixed', '["cronix-stats.json", "profile-metrics.json"]',
    public.get_cronix_cache_generation(), public.get_profile_metrics_cache_generation()),
  ('pgtap-metrics-profile', 'es', 'old profile', '["profile-metrics.json"]', NULL, public.get_profile_metrics_cache_generation()),
  ('pgtap-metrics-cronix', 'en', 'keep Cronix', '["cronix-stats.json"]', public.get_cronix_cache_generation(), NULL),
  ('pgtap-metrics-overview', 'es', 'keep overview', '["profile-overview"]', NULL, NULL);
SELECT is((SELECT count(*) FROM public.chat_cache WHERE cache_key LIKE 'pgtap-metrics-%'),
  4::bigint, 'current profile, mixed, Cronix and unrelated writes are accepted');

SELECT throws_ok($$SELECT public.replace_profile_metrics('[]')$$, '22023', NULL, 'empty replacement is rejected');
SELECT throws_ok($$SELECT public.replace_profile_metrics(jsonb_build_array(pg_temp.profile_metrics_chunks('ignored')->0))$$,
  '22023', NULL, 'a single-language replacement is rejected');
SELECT throws_ok($$SELECT public.replace_profile_metrics(jsonb_set(pg_temp.profile_metrics_chunks('wrong source'),
  '{0,source}', '"cronix-stats.json"'))$$, '22023', NULL, 'a foreign source is rejected');
SELECT lives_ok($$SELECT public.replace_profile_metrics(pg_temp.profile_metrics_chunks('current profile'))$$,
  'service role can atomically replace the bilingual source');
SELECT isnt(public.get_profile_metrics_cache_generation()::text, current_setting('test.profile_before'),
  'replacement advances only the profile generation');
SELECT is(public.get_cronix_cache_generation()::text, current_setting('test.cronix_before_profile'),
  'replacement preserves the Cronix generation');
SELECT results_eq(
  $$SELECT content, metadata->>'source', metadata->>'lang' FROM public.documents
    WHERE id BETWEEN -9400 AND -9300 ORDER BY content$$,
  $$VALUES ('current profile en', 'profile-metrics.json', 'en'), ('current profile es', 'profile-metrics.json', 'es'),
    ('keep Cronix', 'cronix-stats.json', 'en'), ('keep overview', 'profile-overview', 'es')$$,
  'replacement stores both languages and leaves unrelated documents intact');
SELECT results_eq(
  $$SELECT cache_key FROM public.chat_cache WHERE cache_key LIKE 'pgtap-metrics-%' ORDER BY cache_key$$,
  $$VALUES ('pgtap-metrics-cronix'), ('pgtap-metrics-overview')$$,
  'replacement evicts profile-only and mixed cache, not Cronix-only or unrelated cache');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
VALUES
  ('pgtap-metrics-stale', 'es', 'old profile', '["profile-metrics.json"]', NULL, current_setting('test.profile_before')::uuid),
  ('pgtap-metrics-untagged', 'en', 'legacy profile', '["profile-metrics.json"]', NULL, NULL),
  ('pgtap-metrics-stale-cronix', 'en', 'old mixed', '["profile-metrics.json","cronix-stats.json"]',
    gen_random_uuid(), public.get_profile_metrics_cache_generation()),
  ('pgtap-metrics-stale-profile', 'es', 'old mixed', '["profile-metrics.json","cronix-stats.json"]',
    public.get_cronix_cache_generation(), current_setting('test.profile_before')::uuid)
ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer;
SELECT is((SELECT count(*) FROM public.chat_cache WHERE cache_key LIKE 'pgtap-metrics-stale%'
  OR cache_key = 'pgtap-metrics-untagged'), 0::bigint, 'either stale token or a missing profile token prevents upsert');

INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
VALUES ('pgtap-metrics-mixed', 'en', 'new mixed', '["profile-metrics.json","cronix-stats.json"]',
  public.get_cronix_cache_generation(), public.get_profile_metrics_cache_generation());
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
VALUES ('pgtap-metrics-mixed', 'en', 'updated mixed', '["profile-metrics.json","cronix-stats.json"]',
  public.get_cronix_cache_generation(), public.get_profile_metrics_cache_generation())
ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer,
  profile_metrics_generation = excluded.profile_metrics_generation, cronix_generation = excluded.cronix_generation;
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-metrics-mixed'),
  'updated mixed', 'a mixed upsert with both current tokens updates existing cache');

UPDATE public.chat_cache SET answer = 'stale update', profile_metrics_generation = NULL
WHERE cache_key = 'pgtap-metrics-mixed';
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-metrics-mixed'),
  'updated mixed', 'UPDATE without a profile token cannot overwrite cache');

DO $$ BEGIN
  PERFORM set_config('test.profile_after', public.get_profile_metrics_cache_generation()::text, true);
END $$;
SELECT throws_ok($$SELECT public.replace_profile_metrics(pg_temp.profile_metrics_chunks('bad vector', 3))$$,
  '22000', NULL, 'pgvector rejects an invalid replacement dimension');

RESET ROLE;
CREATE FUNCTION pg_temp.fail_profile_metrics_cache_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fixture profile cache purge failed';
END;
$$;
CREATE TRIGGER pgtap_fail_profile_metrics_cache_delete BEFORE DELETE ON public.chat_cache
FOR EACH ROW WHEN (OLD.cache_key = 'pgtap-metrics-mixed')
EXECUTE FUNCTION pg_temp.fail_profile_metrics_cache_delete();

SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT public.replace_profile_metrics(pg_temp.profile_metrics_chunks('rolled back profile'))$$,
  'P0001', 'fixture profile cache purge failed', 'a purge failure rolls back the whole replacement');
SELECT is(public.get_profile_metrics_cache_generation()::text, current_setting('test.profile_after'),
  'failed replacements preserve the profile generation');
SELECT results_eq(
  $$SELECT content FROM public.documents WHERE id BETWEEN -9400 AND -9300
    AND metadata->>'source' = 'profile-metrics.json' ORDER BY content$$,
  $$VALUES ('current profile en'), ('current profile es')$$, 'failed replacements preserve both previous documents');
SELECT is((SELECT answer FROM public.chat_cache WHERE cache_key = 'pgtap-metrics-mixed'),
  'updated mixed', 'failed replacements preserve previous cache');

RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
