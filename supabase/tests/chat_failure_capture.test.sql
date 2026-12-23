-- pgTAP tests: traffic, widget report rows and question retention (migration 015).
BEGIN;

SELECT plan(24);

SELECT col_type_is('public', 'chat_logs', 'traffic', 'text', 'traffic is text');
SELECT col_not_null('public', 'chat_logs', 'traffic', 'traffic is never null');
SELECT col_default_is('public', 'chat_logs', 'traffic', 'visitor', 'traffic defaults to visitor');
SELECT col_type_is('public', 'chat_logs', 'question', 'text', 'question is text');
SELECT col_is_null('public', 'chat_logs', 'question', 'question is nullable');

SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.chat_logs'::regclass),
  'RLS stays enabled on chat_logs'
);
SELECT policies_are('public', 'chat_logs', ARRAY['service_role_insert_only'], 'chat_logs policies are unchanged');

SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, lang, message_hash, chunks_retrieved, response_time_ms)
    VALUES (gen_random_uuid(), 'en', 'pgtap-old-row', 1, 1)$$,
  'a row without traffic or question is still valid'
);
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome, traffic)
    VALUES (gen_random_uuid(), 'client_timeout', 'visitor')$$,
  'a widget report needs no question fields'
);
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, lang, message_hash, chunks_retrieved, response_time_ms, outcome, traffic)
    VALUES (gen_random_uuid(), 'en', 'pgtap-eval-row', 0, 1, 'retrieval_error', 'eval')$$,
  'an evaluation failure is stored as eval'
);
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome, traffic)
    VALUES (gen_random_uuid(), 'client_network', 'admin')$$,
  '23514', NULL,
  'traffic accepts only visitor or eval'
);
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome) VALUES (gen_random_uuid(), 'answered')$$,
  '23514', NULL,
  'a question row still needs its question fields'
);
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token) VALUES (gen_random_uuid())$$,
  '23514', NULL,
  'a row without an outcome still needs its question fields'
);
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome) VALUES (gen_random_uuid(), 'clientXtimeout')$$,
  '23514', NULL,
  'only the client_ prefix is exempt'
);

-- 90-day retention, through the existing cleanup.
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome, question, created_at) VALUES
    (gen_random_uuid(), 'client_timeout', 'pgtap old question', now() - interval '91 days'),
    (gen_random_uuid(), 'client_network', 'pgtap recent question', now() - interval '89 days')$$,
  'service_role can store a question'
);
SELECT lives_ok($$SELECT * FROM public.cleanup_expired_chat_state()$$, 'service_role can run the cleanup');
SELECT is(
  (SELECT question FROM public.chat_logs WHERE outcome = 'client_timeout' AND created_at < now() - interval '90 days'),
  NULL::text, 'a question older than 90 days is erased'
);
SELECT is(
  (SELECT count(*)::bigint FROM public.chat_logs WHERE created_at < now() - interval '90 days'),
  1::bigint, 'the erased row is kept'
);
SELECT is(
  (SELECT question FROM public.chat_logs WHERE outcome = 'client_network' AND question IS NOT NULL),
  'pgtap recent question', 'a recent question stays'
);

RESET ROLE;
SELECT function_privs_are('public', 'cleanup_expired_chat_state', ARRAY['integer', 'integer'], 'anon',
  ARRAY[]::text[], 'anon still cannot run the cleanup');

SET LOCAL ROLE anon;
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome) VALUES (gen_random_uuid(), 'client_timeout')$$,
  '42501', NULL,
  'anon cannot insert reports'
);
SELECT is((SELECT count(question)::bigint FROM public.chat_logs), 0::bigint, 'anon cannot read any question');

RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(question)::bigint FROM public.chat_logs), 0::bigint, 'authenticated cannot read any question');
SELECT throws_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome) VALUES (gen_random_uuid(), 'client_timeout')$$,
  '42501', NULL,
  'authenticated cannot insert reports'
);

SELECT * FROM finish();
ROLLBACK;
