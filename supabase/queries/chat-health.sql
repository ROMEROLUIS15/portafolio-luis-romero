-- Read-only chat health queries over public.chat_logs (run them in the Supabase SQL editor).
-- Each covers the last 24 hours unless it says otherwise; change the interval for another range.
-- Rows written before migration 014 have null attempts and phase times.
-- traffic is 'visitor' or 'eval' (our evaluation). Rows written before migration 015 read as
-- 'visitor' and have no question. Outcomes starting with client_ are failures the widget reported.

-- Rejected model attempts by provider, upstream host, outcome and reason.
SELECT l.traffic,
       a.attempt->>'provider' AS provider,
       a.attempt->>'upstream' AS upstream,
       a.attempt->>'outcome'  AS outcome,
       a.attempt->>'reason'   AS reason,
       count(*)               AS attempts
FROM public.chat_logs AS l
CROSS JOIN LATERAL jsonb_array_elements(l.attempts) AS a(attempt)
WHERE l.created_at >= now() - interval '24 hours'
  AND a.attempt->>'outcome' NOT IN ('answered', 'abstained')
GROUP BY 1, 2, 3, 4, 5
ORDER BY traffic, attempts DESC, provider, upstream, outcome, reason;

-- Share of generated responses answered by each step of the chain (null step: no step answered).
SELECT l.traffic,
       a.step,
       a.attempt->>'provider' AS provider,
       a.attempt->>'model'    AS model,
       count(*)               AS responses,
       round(100.0 * count(*) / sum(count(*)) OVER (PARTITION BY l.traffic), 1) AS share_pct
FROM public.chat_logs AS l
LEFT JOIN LATERAL jsonb_array_elements(l.attempts) WITH ORDINALITY AS a(attempt, step)
  ON a.attempt->>'outcome' IN ('answered', 'abstained')
WHERE l.created_at >= now() - interval '24 hours'
  AND l.attempts IS NOT NULL
GROUP BY 1, 2, 3, 4
ORDER BY l.traffic, a.step NULLS LAST, provider, model;

-- Busy rate: share of logged responses that ended rate limited (widget reports are not responses).
SELECT traffic,
       count(*) AS responses,
       count(*) FILTER (WHERE outcome = 'rate_limited') AS busy,
       round(100.0 * count(*) FILTER (WHERE outcome = 'rate_limited') / nullif(count(*), 0), 1) AS busy_pct
FROM public.chat_logs
WHERE created_at >= now() - interval '24 hours'
  AND NOT coalesce(starts_with(outcome, 'client_'), false)
GROUP BY traffic
ORDER BY traffic;

-- p50 and p95 per phase, in milliseconds; total is the whole response.
SELECT l.traffic,
       p.phase,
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
  AND NOT coalesce(starts_with(l.outcome, 'client_'), false)
GROUP BY l.traffic, p.phase
ORDER BY l.traffic, p.phase;

-- Reported cost per UTC day (only OpenRouter reports one).
SELECT l.traffic,
       (l.created_at AT TIME ZONE 'UTC')::date AS day,
       count(*) AS paid_attempts,
       sum((a.attempt->>'costUsd')::numeric) AS cost_usd
FROM public.chat_logs AS l
CROSS JOIN LATERAL jsonb_array_elements(l.attempts) AS a(attempt)
WHERE l.created_at >= now() - interval '24 hours'
  AND a.attempt->>'costUsd' IS NOT NULL
GROUP BY 1, 2
ORDER BY 1, 2;

-- What failed, how often, when and to whom. One row per request: the widget retries a 5xx twice,
-- so sessions is closer to the number of people affected. also_on_server counts widget HTTP error
-- reports whose failure the server already stored; do not add those to the server count.
SELECT l.traffic,
       CASE WHEN starts_with(l.outcome, 'client_') THEN 'widget' ELSE 'server' END AS seen_by,
       l.outcome,
       count(*)                        AS failures,
       count(DISTINCT l.session_token) AS sessions,
       count(*) FILTER (WHERE l.outcome = 'client_http_error' AND EXISTS (
         SELECT 1 FROM public.chat_logs AS s
         WHERE s.session_token = l.session_token
           AND s.outcome IN ('retrieval_error', 'provider_error', 'unhandled_error')
           AND s.created_at BETWEEN l.created_at - interval '2 minutes' AND l.created_at
       )) AS also_on_server,
       min(l.created_at) AS first_at,
       max(l.created_at) AS last_at
FROM public.chat_logs AS l
WHERE l.created_at >= now() - interval '24 hours'
  AND (starts_with(l.outcome, 'client_') OR l.outcome IN ('retrieval_error', 'provider_error',
       'unhandled_error', 'rate_limited', 'invalid_output', 'invalid_evidence'))
GROUP BY 1, 2, 3
ORDER BY l.traffic DESC, failures DESC, l.outcome;

-- Questions that got no answer, newest first (last 7 days). An HTTP error the server already
-- stored is listed once, as the server row.
SELECT l.created_at,
       l.lang,
       l.traffic,
       l.outcome,
       l.question
FROM public.chat_logs AS l
WHERE l.created_at >= now() - interval '7 days'
  AND (starts_with(l.outcome, 'client_') OR l.outcome IN ('abstained', 'no_evidence', 'invalid_output',
       'invalid_evidence', 'rate_limited', 'retrieval_error', 'provider_error', 'unhandled_error'))
  AND NOT (l.outcome = 'client_http_error' AND EXISTS (
    SELECT 1 FROM public.chat_logs AS s
    WHERE s.session_token = l.session_token
      AND s.outcome IN ('retrieval_error', 'provider_error', 'unhandled_error')
      AND s.created_at BETWEEN l.created_at - interval '2 minutes' AND l.created_at
  ))
ORDER BY l.created_at DESC
LIMIT 200;

-- Most repeated questions over everything still stored (text is kept 90 days), ignoring case and
-- surrounding spaces. Widget reports are left out so one question is not counted twice.
SELECT lower(btrim(question)) AS question,
       traffic,
       count(*)                      AS times,
       count(DISTINCT session_token) AS sessions,
       count(*) FILTER (WHERE outcome IN ('answered', 'cache_hit')) AS answered,
       max(created_at)               AS last_at
FROM public.chat_logs
WHERE question IS NOT NULL
  AND created_at >= now() - interval '90 days'
  AND NOT coalesce(starts_with(outcome, 'client_'), false)
GROUP BY 1, 2
ORDER BY times DESC, last_at DESC
LIMIT 50;

-- One evaluation run, by the session token its report prints (replace the zeros): who answered
-- each question and why attempts were rejected. A cache_hit row means the deployed function does
-- not know the cache-skip header yet, and that run measured stored answers.
SELECT l.created_at, l.outcome, l.question, l.response_time_ms,
       a.step,
       a.attempt->>'provider' AS provider,
       a.attempt->>'upstream' AS upstream,
       a.attempt->>'model'    AS model,
       a.attempt->>'outcome'  AS attempt_outcome,
       a.attempt->>'reason'   AS reason
FROM public.chat_logs AS l
LEFT JOIN LATERAL jsonb_array_elements(l.attempts) WITH ORDINALITY AS a(attempt, step) ON true
WHERE l.session_token = '00000000-0000-4000-8000-000000000000'
ORDER BY l.created_at, a.step;

-- The queries below need migration 017.

-- What the search did for one question (replace the zeros with its diagnostic_id, or filter by id):
-- each candidate and who dropped it. `text` is null when that wording is no longer stored.
SELECT l.created_at, l.outcome, l.stage, l.question, l.retrieval->>'topScore' AS top_score,
       (c.entry->>'search')::int AS search,
       (c.entry->>'rerank')::int AS rerank,
       c.entry->>'score'         AS score,
       CASE
         WHEN (c.entry->>'cited')::boolean    THEN 'none: cited'
         WHEN (c.entry->>'approved')::boolean THEN 'writer: approved, not cited'
         WHEN c.entry ? 'approved'            THEN 'grader'
         WHEN l.stage IN ('similarity', 'rerank_cut') THEN l.stage
         WHEN c.entry ? 'rerank'              THEN 're-ranker'
         ELSE 'search'
       END AS dropped_by,
       c.entry->>'source' AS source,
       c.entry->>'hash'   AS hash,
       (SELECT left(d.content, 120) FROM public.documents AS d
        WHERE public.document_fingerprint(d.content) = c.entry->>'hash' LIMIT 1) AS text
FROM public.chat_logs AS l
CROSS JOIN LATERAL jsonb_array_elements(l.retrieval->'candidates') AS c(entry)
WHERE l.diagnostic_id = '00000000-0000-4000-8000-000000000000'
ORDER BY rerank NULLS LAST, search;

-- Abstentions by the step that decided them, per code and text version (last 7 days).
SELECT traffic, stage, code_version, corpus_version,
       count(*) AS abstentions,
       min(created_at) AS first_at,
       max(created_at) AS last_at
FROM public.chat_logs
WHERE created_at >= now() - interval '7 days'
  AND outcome IN ('abstained', 'no_evidence', 'invalid_output', 'invalid_evidence')
GROUP BY 1, 2, 3, 4
ORDER BY traffic DESC, last_at DESC, abstentions DESC;

-- The same question across versions (replace the text; case and surrounding spaces are ignored).
-- A cached reply has no text version: it was written by an earlier one.
SELECT created_at, traffic, outcome, stage, cited_count, retrieval->>'topScore' AS top_score,
       code_version, corpus_version,
       (SELECT string_agg(c.entry->>'hash', ' ' ORDER BY c.entry->>'hash')
        FROM jsonb_array_elements(retrieval->'candidates') AS c(entry)
        WHERE (c.entry->>'cited')::boolean) AS cited_texts
FROM public.chat_logs
WHERE lower(btrim(question)) = lower(btrim('¿Dónde vives?'))
ORDER BY created_at DESC
LIMIT 50;

-- What changed between two text versions (replace both; see SELECT * FROM public.corpus_versions).
WITH texts AS (
  SELECT DISTINCT ON (v.version, f.entry) v.version, f.entry
  FROM public.corpus_versions AS v
  CROSS JOIN LATERAL jsonb_array_elements(v.fingerprints) AS f(entry)
  WHERE v.version IN ('000000000000', '111111111111')
),
before AS (SELECT entry FROM texts WHERE version = '000000000000'),
after AS (SELECT entry FROM texts WHERE version = '111111111111')
SELECT CASE WHEN b.entry IS NULL THEN 'added' ELSE 'removed' END AS change,
       coalesce(a.entry, b.entry)->>'source' AS source,
       coalesce(a.entry, b.entry)->>'lang'   AS lang,
       coalesce(a.entry, b.entry)->>'hash'   AS hash
FROM before AS b
FULL JOIN after AS a ON a.entry = b.entry
WHERE a.entry IS NULL OR b.entry IS NULL
ORDER BY source, lang, change;

-- The query below needs migration 018.

-- The whole decision of one question (replace the zero with its id, or filter by diagnostic_id as
-- above): the reply, what the grader said, what was written and, per statement of each check, the
-- quotes and the rule that dropped it. Texts are erased after 90 days with the question.
SELECT id, created_at, outcome, stage, question, jsonb_pretty(decision) AS decision
FROM public.chat_logs
WHERE id = 0;
