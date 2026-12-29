-- pgTAP tests: retrieval trace, text versions, atomic source replacement and health counts (migration 017).
BEGIN;
SET LOCAL search_path = public, extensions;

SELECT plan(38);

-- Use disposable IDs: sequence increments on the real sequence would not roll back.
CREATE SEQUENCE public.pgtap_trace_ids MINVALUE -9300 START WITH -9300;
GRANT USAGE ON SEQUENCE public.pgtap_trace_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id SET DEFAULT nextval('public.pgtap_trace_ids');

SELECT col_type_is('public', 'chat_logs', 'retrieval', 'jsonb', 'retrieval is jsonb');
SELECT col_type_is('public', 'chat_logs', 'stage', 'text', 'stage is text');
SELECT col_type_is('public', 'chat_logs', 'code_version', 'text', 'code_version is text');
SELECT col_type_is('public', 'chat_logs', 'corpus_version', 'text', 'corpus_version is text');
SELECT col_is_null('public', 'chat_logs', 'retrieval', 'retrieval is nullable');
SELECT col_is_null('public', 'chat_logs', 'corpus_version', 'corpus_version is nullable');

SELECT has_table('public'::name, 'corpus_versions'::name);
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.corpus_versions'::regclass),
  'corpus_versions has RLS');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'corpus_versions'), 0,
  'corpus_versions has no policies');
SELECT ok(NOT has_table_privilege('anon', 'public.corpus_versions', 'SELECT, INSERT, UPDATE, DELETE')
  AND NOT has_table_privilege('authenticated', 'public.corpus_versions', 'SELECT, INSERT, UPDATE, DELETE'),
  'visitors have no privilege on corpus_versions');

SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['public.document_fingerprint(text)', 'public.current_corpus_version()',
      'public.record_corpus_version(text,jsonb)', 'public.replace_document_source(text,jsonb)',
      'public.chat_health(integer)']) AS f(name)
    WHERE has_function_privilege('anon', f.name, 'EXECUTE')
       OR has_function_privilege('authenticated', f.name, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f.name, 'EXECUTE')
  ),
  'every function is for service_role only'
);
SELECT ok(
  (SELECT bool_and(NOT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog']) AND count(*) = 5
   FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('document_fingerprint',
     'current_corpus_version', 'record_corpus_version', 'replace_document_source', 'chat_health')),
  'every function is invoker with a pinned search path'
);

-- The same constant as supabase/functions/chat/chat.test.ts: both sides must agree.
SELECT is(public.document_fingerprint('Mérida — ¿añadió pruebas? 🚀'), '1f9b3995087b',
  'the fingerprint of a non-ASCII text');

DELETE FROM public.documents;
INSERT INTO public.documents (content, embedding, metadata) VALUES
  ('old text', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"pgtap.md","lang":"es"}'),
  ('other text', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"pgtap-other","lang":"en"}');

CREATE TEMP TABLE seen (step text, version text);
GRANT ALL ON seen TO service_role;
SET LOCAL ROLE service_role;
INSERT INTO seen VALUES ('first', public.current_corpus_version());
SELECT matches((SELECT version FROM seen), '^[0-9a-f]{12}$', 'the version is 12 hex');
SELECT is(public.current_corpus_version(), (SELECT version FROM seen), 'the version is stable');
SELECT is(public.record_corpus_version('pgtap.md', '{"hit6":1}'), (SELECT version FROM seen),
  'recording returns the current version');
SELECT results_eq(
  $$SELECT source, chunks, evaluation, fingerprints FROM public.corpus_versions ORDER BY id DESC LIMIT 1$$,
  $$SELECT 'pgtap.md', 2, '{"hit6":1}'::jsonb, jsonb_build_array(
      jsonb_build_object('source', 'pgtap-other', 'lang', 'en', 'hash', public.document_fingerprint('other text')),
      jsonb_build_object('source', 'pgtap.md', 'lang', 'es', 'hash', public.document_fingerprint('old text')))$$,
  'the row holds the sorted fingerprints and the evaluation'
);
SELECT lives_ok($$SELECT public.record_corpus_version('pgtap.md')$$, 'the evaluation is optional');

SELECT lives_ok(
  $$SELECT public.replace_document_source('pgtap.md', jsonb_build_array(
    jsonb_build_object('content', 'new text', 'embedding', array_fill(2::real, ARRAY[384]),
      'metadata', '{"source":"pgtap.md","lang":"es","chunk_index":0}'::jsonb)))$$,
  'service_role replaces a source'
);
SELECT results_eq(
  $$SELECT content, metadata FROM public.documents WHERE metadata->>'source' = 'pgtap.md'$$,
  $$VALUES ('new text', '{"source":"pgtap.md","lang":"es","chunk_index":0}'::jsonb)$$,
  'only the new rows remain, with their metadata'
);
SELECT is((SELECT count(*)::int FROM public.documents WHERE metadata->>'source' = 'pgtap-other'), 1,
  'other sources stay');
SELECT isnt(public.current_corpus_version(), (SELECT version FROM seen), 'a changed text changes the version');

-- The text form PostgREST returns for a vector is accepted, so a backup can be restored.
SELECT lives_ok(
  $$SELECT public.replace_document_source('pgtap.md', jsonb_build_array(
    jsonb_build_object('content', 'old text', 'embedding', array_fill(1::real, ARRAY[384]),
      'metadata', '{"source":"pgtap.md","lang":"es"}'::jsonb)))$$,
  'the old rows go back'
);
SELECT is(public.current_corpus_version(), (SELECT version FROM seen), 'the same texts give the same version');

SELECT throws_ok($$SELECT public.replace_document_source('pgtap.md', '[]')$$, '22023', NULL,
  'an empty array is rejected');
SELECT throws_ok($$SELECT public.replace_document_source(' ', '[{}]')$$, '22023', NULL,
  'a blank source is rejected');
SELECT throws_ok(
  $$SELECT public.replace_document_source('pgtap.md', jsonb_build_array(
    jsonb_build_object('content', 'x', 'embedding', array_fill(1::real, ARRAY[384]),
      'metadata', '{"source":"pgtap-other"}'::jsonb)))$$,
  '22023', NULL, 'a row of another source is rejected'
);
SELECT throws_ok(
  $$SELECT public.replace_document_source('pgtap.md', jsonb_build_array(
    jsonb_build_object('content', 'good', 'embedding', array_fill(4::real, ARRAY[384]),
      'metadata', '{"source":"pgtap.md"}'::jsonb),
    jsonb_build_object('content', 'short vector', 'embedding', ARRAY[1::real],
      'metadata', '{"source":"pgtap.md"}'::jsonb)))$$,
  '22023', NULL, 'a vector that is not 384 is rejected'
);
SELECT results_eq(
  $$SELECT content FROM public.documents WHERE metadata->>'source' = 'pgtap.md'$$,
  $$VALUES ('old text')$$, 'a bad row leaves the old rows'
);

-- Cronix and profile metrics keep their cache fences when restored through this function.
RESET ROLE;
CREATE TEMP TABLE generations AS
  SELECT public.get_cronix_cache_generation() AS cronix, public.get_profile_metrics_cache_generation() AS metrics;
GRANT ALL ON generations TO service_role;
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation)
VALUES ('pgtap-trace-cronix', 'en', 'old figures', '["cronix-stats.json"]', public.get_cronix_cache_generation());
SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$SELECT public.replace_document_source(name, jsonb_build_array(
    jsonb_build_object('content', 'restored', 'embedding', array_fill(1::real, ARRAY[384]),
      'metadata', jsonb_build_object('source', name, 'lang', 'en'))))
    FROM unnest(ARRAY['cronix-stats.json', 'profile-metrics.json']) AS t(name)$$,
  'the fenced sources can be replaced'
);
SELECT ok(public.get_cronix_cache_generation() <> (SELECT cronix FROM generations)
  AND public.get_profile_metrics_cache_generation() <> (SELECT metrics FROM generations),
  'their generations move, so late cache writes are refused');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.chat_cache WHERE cache_key = 'pgtap-trace-cronix'), 0,
  'cached answers citing the fenced source are cleared');

-- Health counts: visitor traffic of the window only.
DELETE FROM public.chat_logs;
INSERT INTO public.chat_logs
  (session_token, traffic, outcome, response_time_ms, code_version, created_at, lang, message_hash, chunks_retrieved)
SELECT gen_random_uuid(), r.traffic, r.outcome, r.ms, r.code_version, now() - r.age, 'es', 'pgtap', 0
FROM (VALUES
  ('visitor', 'answered', 100, 'v1', interval '0'),
  ('visitor', 'abstained', 200, 'v1', interval '0'),
  ('visitor', 'no_evidence', 300, NULL, interval '0'),
  ('visitor', 'rate_limited', 400, 'v1', interval '0'),
  ('visitor', 'provider_error', 500, 'v1', interval '0'),
  ('visitor', 'client_timeout', 0, NULL, interval '0'),
  ('eval', 'unhandled_error', 9000, NULL, interval '0'),
  ('visitor', 'retrieval_error', 9000, NULL, interval '25 hours')
) AS r(traffic, outcome, ms, code_version, age);
SET LOCAL ROLE service_role;
SELECT results_eq(
  $$SELECT questions, errors, busy, client_reports, no_answer, without_code_version, p95_ms
    FROM public.chat_health(24)$$,
  $$VALUES (5::bigint, 1::bigint, 1::bigint, 1::bigint, 2::bigint, 1::bigint, 480::numeric)$$,
  'one row of counts for the window'
);
SELECT is((SELECT errors FROM public.chat_health(48)), 2::bigint, 'the window is a parameter');
SELECT results_eq(
  $$SELECT questions, p95_ms FROM public.chat_health(1) WHERE false$$,
  $$SELECT 0::bigint, 0::numeric WHERE false$$, 'the columns are typed'
);
SELECT throws_ok($$SELECT * FROM public.chat_health(0)$$, '22023', NULL, 'the window must be positive');
RESET ROLE;

SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT * FROM public.corpus_versions$$, '42501', NULL, 'anon cannot read versions');
SELECT throws_ok($$SELECT public.current_corpus_version()$$, '42501', NULL, 'anon cannot run the functions');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
