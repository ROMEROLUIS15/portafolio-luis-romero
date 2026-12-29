-- pgTAP tests: the decision of each question (migration 018).
BEGIN;
SET LOCAL search_path = public, extensions;

SELECT plan(9);

SELECT col_type_is('public', 'chat_logs', 'decision', 'jsonb', 'decision is jsonb');
SELECT col_is_null('public', 'chat_logs', 'decision', 'decision is nullable');
SELECT ok(
  (SELECT NOT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog'] FROM pg_proc
   WHERE oid = 'public.cleanup_expired_chat_state(integer,integer)'::regprocedure),
  'the cleanup is still invoker with a pinned search path'
);

DELETE FROM public.chat_logs;
SET LOCAL ROLE service_role;
-- Widget reports need the fewest columns; the old row holds a decision and no question.
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome, decision, created_at) VALUES
    (gen_random_uuid(), 'client_timeout', '{"reply":"pgtap old"}', now() - interval '91 days'),
    (gen_random_uuid(), 'client_network', '{"reply":"pgtap recent"}', now() - interval '89 days')$$,
  'service_role stores a decision'
);
SELECT lives_ok($$SELECT * FROM public.cleanup_expired_chat_state()$$, 'service_role runs the cleanup');
SELECT results_eq(
  $$SELECT outcome, decision FROM public.chat_logs ORDER BY created_at$$,
  $$VALUES ('client_timeout', NULL::jsonb), ('client_network', '{"reply":"pgtap recent"}'::jsonb)$$,
  'an old decision is erased with its row kept, and a recent one stays'
);

RESET ROLE;
SELECT function_privs_are('public', 'cleanup_expired_chat_state', ARRAY['integer', 'integer'], 'anon',
  ARRAY[]::text[], 'anon still cannot run the cleanup');

SET LOCAL ROLE anon;
SELECT is((SELECT count(decision)::bigint FROM public.chat_logs), 0::bigint, 'anon cannot read any decision');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(decision)::bigint FROM public.chat_logs), 0::bigint,
  'authenticated cannot read any decision');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
