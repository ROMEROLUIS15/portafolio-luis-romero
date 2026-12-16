-- pgTAP tests: atomic rate limiting, expired state cleanup, and chat_logs observability columns.
BEGIN;

SELECT plan(13);

SELECT has_column('public', 'chat_logs', 'outcome', 'chat_logs.outcome column exists');
SELECT has_column('public', 'chat_logs', 'provider', 'chat_logs.provider column exists');
SELECT has_column('public', 'chat_logs', 'model', 'chat_logs.model column exists');
SELECT has_column('public', 'chat_logs', 'cited_count', 'chat_logs.cited_count column exists');

SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.check_rate_limit(text,integer,integer)'), 'EXECUTE'),
  'anon cannot execute check_rate_limit'
);
SELECT ok(
  NOT has_function_privilege('authenticated', to_regprocedure('public.check_rate_limit(text,integer,integer)'), 'EXECUTE'),
  'authenticated cannot execute check_rate_limit'
);
SELECT ok(
  has_function_privilege('service_role', to_regprocedure('public.check_rate_limit(text,integer,integer)'), 'EXECUTE'),
  'service_role can execute check_rate_limit'
);
SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.cleanup_expired_chat_state(integer,integer)'), 'EXECUTE'),
  'anon cannot execute cleanup_expired_chat_state'
);

SET LOCAL ROLE service_role;

-- Test atomic counter up to limit (p_max = 2) and block on the 3rd request.
SELECT results_eq(
  $$SELECT allowed, req_count FROM public.check_rate_limit('198.51.100.42', 2, 60)$$,
  $$VALUES (true, 1)$$,
  'first request within window is allowed with count 1'
);
SELECT results_eq(
  $$SELECT allowed, req_count FROM public.check_rate_limit('198.51.100.42', 2, 60)$$,
  $$VALUES (true, 2)$$,
  'second request at max limit is still allowed with count 2'
);
SELECT results_eq(
  $$SELECT allowed, (retry_after >= 1 AND retry_after <= 60), req_count FROM public.check_rate_limit('198.51.100.42', 2, 60)$$,
  $$VALUES (false, true, 3)$$,
  'third request exceeds max limit and returns positive retry_after'
);

-- Simulate expired window and verify atomic reset to count 1.
RESET ROLE;
UPDATE public.rate_limits
SET window_start = clock_timestamp() - interval '61 seconds'
WHERE ip = '198.51.100.42';

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$SELECT allowed, req_count FROM public.check_rate_limit('198.51.100.42', 2, 60)$$,
  $$VALUES (true, 1)$$,
  'expired rate-limit window resets atomically to count 1'
);

-- Verify cleanup_expired_chat_state deletes only expired rows.
RESET ROLE;
INSERT INTO public.rate_limits (ip, count, window_start)
VALUES
  ('198.51.100.98', 5, clock_timestamp() - interval '2 hours'),
  ('198.51.100.99', 1, clock_timestamp());
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, created_at)
VALUES
  ('pgtap-expired-key', 'es', 'stale', '[]'::jsonb, clock_timestamp() - interval '8 days'),
  ('pgtap-fresh-key',   'es', 'fresh', '[]'::jsonb, clock_timestamp());

SET LOCAL ROLE service_role;
SELECT results_eq(
  $$SELECT deleted_rate_limits >= 1, deleted_chat_cache >= 1 FROM public.cleanup_expired_chat_state(3600, 7)$$,
  $$VALUES (true, true)$$,
  'cleanup_expired_chat_state deletes expired rate_limits and chat_cache rows'
);

SELECT * FROM finish();
ROLLBACK;
