-- Read-only chat health queries over public.chat_logs (run them in the Supabase SQL editor).
-- Each covers the last 24 hours; change the interval for a longer range.
-- Rows written before migration 014 have null attempts and phase times.

-- Rejected model attempts by provider, upstream host, outcome and reason.
SELECT a.attempt->>'provider' AS provider,
       a.attempt->>'upstream' AS upstream,
       a.attempt->>'outcome'  AS outcome,
       a.attempt->>'reason'   AS reason,
       count(*)               AS attempts
FROM public.chat_logs AS l
CROSS JOIN LATERAL jsonb_array_elements(l.attempts) AS a(attempt)
WHERE l.created_at >= now() - interval '24 hours'
  AND a.attempt->>'outcome' NOT IN ('answered', 'abstained')
GROUP BY 1, 2, 3, 4
ORDER BY attempts DESC, provider, upstream, outcome, reason;

-- Share of generated responses answered by each step of the chain (null step: no step answered).
SELECT a.step,
       a.attempt->>'provider' AS provider,
       a.attempt->>'model'    AS model,
       count(*)               AS responses,
       round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS share_pct
FROM public.chat_logs AS l
LEFT JOIN LATERAL jsonb_array_elements(l.attempts) WITH ORDINALITY AS a(attempt, step)
  ON a.attempt->>'outcome' IN ('answered', 'abstained')
WHERE l.created_at >= now() - interval '24 hours'
  AND l.attempts IS NOT NULL
GROUP BY 1, 2, 3
ORDER BY a.step NULLS LAST, provider, model;

-- Busy rate: share of logged responses that ended rate limited.
SELECT count(*) AS responses,
       count(*) FILTER (WHERE outcome = 'rate_limited') AS busy,
       round(100.0 * count(*) FILTER (WHERE outcome = 'rate_limited') / nullif(count(*), 0), 1) AS busy_pct
FROM public.chat_logs
WHERE created_at >= now() - interval '24 hours';

-- p50 and p95 per phase, in milliseconds; total is the whole response.
SELECT p.phase,
       count(p.ms) AS samples,
       round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY p.ms)::numeric, 1) AS p50_ms,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY p.ms)::numeric, 1) AS p95_ms
FROM public.chat_logs AS l
CROSS JOIN LATERAL (VALUES
  ('embedding',  l.embedding_ms),
  ('retrieval',  l.retrieval_ms),
  ('generation', l.generation_ms),
  ('total',      l.response_time_ms)
) AS p(phase, ms)
WHERE l.created_at >= now() - interval '24 hours'
GROUP BY p.phase
ORDER BY p.phase;

-- Reported cost per UTC day (only OpenRouter reports one).
SELECT (l.created_at AT TIME ZONE 'UTC')::date AS day,
       count(*) AS paid_attempts,
       sum((a.attempt->>'costUsd')::numeric) AS cost_usd
FROM public.chat_logs AS l
CROSS JOIN LATERAL jsonb_array_elements(l.attempts) AS a(attempt)
WHERE l.created_at >= now() - interval '24 hours'
  AND a.attempt->>'costUsd' IS NOT NULL
GROUP BY 1
ORDER BY 1;
