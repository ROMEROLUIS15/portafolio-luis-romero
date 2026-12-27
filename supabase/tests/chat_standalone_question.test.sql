-- pgTAP tests: the standalone question of a follow-up and its retention (migration 016).
BEGIN;

SELECT plan(8);

SELECT col_type_is('public', 'chat_logs', 'standalone_question', 'text', 'standalone_question is text');
SELECT col_is_null('public', 'chat_logs', 'standalone_question', 'standalone_question is nullable');

SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$INSERT INTO public.chat_logs (session_token, outcome, question, standalone_question, created_at) VALUES
    (gen_random_uuid(), 'client_timeout', 'pgtap old follow-up', 'pgtap old standalone', now() - interval '91 days'),
    (gen_random_uuid(), 'client_network', 'pgtap recent follow-up', 'pgtap recent standalone',
     now() - interval '89 days')$$,
  'service_role can store a standalone question'
);
SELECT lives_ok($$SELECT * FROM public.cleanup_expired_chat_state()$$, 'service_role can run the cleanup');
SELECT is(
  (SELECT count(*)::bigint FROM public.chat_logs
   WHERE created_at < now() - interval '90 days' AND question IS NULL AND standalone_question IS NULL),
  1::bigint, 'both texts older than 90 days are erased and the row is kept'
);
SELECT is(
  (SELECT standalone_question FROM public.chat_logs WHERE standalone_question LIKE 'pgtap %'),
  'pgtap recent standalone', 'a recent standalone question stays'
);

RESET ROLE;
SET LOCAL ROLE anon;
SELECT is((SELECT count(standalone_question)::bigint FROM public.chat_logs), 0::bigint,
  'anon cannot read any standalone question');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(standalone_question)::bigint FROM public.chat_logs), 0::bigint,
  'authenticated cannot read any standalone question');

SELECT * FROM finish();
ROLLBACK;
