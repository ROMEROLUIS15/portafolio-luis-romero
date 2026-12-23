-- pgTAP tests: attempt and phase-time columns on chat_logs (migration 014).
BEGIN;

SELECT plan(13);

SELECT col_type_is('public', 'chat_logs', 'diagnostic_id', 'uuid', 'diagnostic_id is uuid');
SELECT col_type_is('public', 'chat_logs', 'attempts', 'jsonb', 'attempts is jsonb');
SELECT col_type_is('public', 'chat_logs', 'embedding_ms', 'integer', 'embedding_ms is int');
SELECT col_type_is('public', 'chat_logs', 'retrieval_ms', 'integer', 'retrieval_ms is int');
SELECT col_type_is('public', 'chat_logs', 'generation_ms', 'integer', 'generation_ms is int');
SELECT col_is_null('public', 'chat_logs', 'diagnostic_id', 'diagnostic_id is nullable');
SELECT col_is_null('public', 'chat_logs', 'attempts', 'attempts is nullable');

SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.chat_logs'::regclass),
  'RLS stays enabled on chat_logs'
);
SELECT policies_are('public', 'chat_logs', ARRAY['service_role_insert_only'], 'chat_logs policies are unchanged');

SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, lang, message_hash, chunks_retrieved, response_time_ms)
    VALUES (gen_random_uuid(), 'en', 'pgtap-old-row', 1, 1)$$,
  'a row without the new columns is still valid'
);
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, lang, message_hash, chunks_retrieved, response_time_ms,
      diagnostic_id, attempts, embedding_ms, retrieval_ms, generation_ms)
    VALUES (gen_random_uuid(), 'en', 'pgtap-new-row', 1, 1,
      gen_random_uuid(), '[{"provider":"groq","outcome":"answered"}]', 1, 2, 3)$$,
  'service_role can store attempts and phase times'
);

RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, lang, message_hash, chunks_retrieved, response_time_ms, attempts)
    VALUES (gen_random_uuid(), 'en', 'pgtap-anon', 1, 1, '[]')$$,
  '42501', NULL,
  'anon cannot insert attempts'
);
SELECT is((SELECT count(*)::bigint FROM public.chat_logs), 0::bigint, 'anon sees no chat_logs rows');

SELECT * FROM finish();
ROLLBACK;
