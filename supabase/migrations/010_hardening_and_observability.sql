-- Phase 4: Atomic rate limiting, expired state cleanup, and non-PII chat_logs
-- observability fields.

-- Persist privacy-safe outcome/provider/model telemetry alongside latency.
ALTER TABLE public.chat_logs
  ADD COLUMN IF NOT EXISTS outcome     text,
  ADD COLUMN IF NOT EXISTS provider    text,
  ADD COLUMN IF NOT EXISTS model       text,
  ADD COLUMN IF NOT EXISTS cited_count int;

CREATE INDEX IF NOT EXISTS chat_logs_created_at_idx
  ON public.chat_logs (created_at DESC);

-- Remove expired rate-limit windows and cached answers past their TTL.
CREATE OR REPLACE FUNCTION public.cleanup_expired_chat_state(
  p_rate_limit_ttl_seconds int DEFAULT 3600,
  p_cache_ttl_days         int DEFAULT 7
)
RETURNS TABLE (
  deleted_rate_limits bigint,
  deleted_chat_cache  bigint
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now         timestamptz := clock_timestamp();
  v_rl_deleted  bigint := 0;
  v_cc_deleted  bigint := 0;
BEGIN
  IF p_rate_limit_ttl_seconds IS NULL OR p_rate_limit_ttl_seconds < 1
     OR p_cache_ttl_days IS NULL OR p_cache_ttl_days < 1 THEN
    RAISE EXCEPTION 'cleanup TTL values must be positive integers'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.rate_limits
  WHERE window_start < (v_now - make_interval(secs => p_rate_limit_ttl_seconds));
  GET DIAGNOSTICS v_rl_deleted = ROW_COUNT;

  DELETE FROM public.chat_cache
  WHERE created_at < (v_now - make_interval(days => p_cache_ttl_days));
  GET DIAGNOSTICS v_cc_deleted = ROW_COUNT;

  RETURN QUERY SELECT v_rl_deleted, v_cc_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  TO service_role;

-- Atomically increment and evaluate the per-IP sliding window in one round trip.
CREATE OR REPLACE FUNCTION public.check_rate_limit(
  p_ip             text,
  p_max            int DEFAULT 10,
  p_window_seconds int DEFAULT 60
)
RETURNS TABLE (
  allowed     boolean,
  retry_after int,
  req_count   int
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_ip       text := COALESCE(NULLIF(btrim(p_ip), ''), 'unknown');
  v_now      timestamptz := clock_timestamp();
  v_cutoff   timestamptz;
  v_count    int;
  v_window   timestamptz;
BEGIN
  IF p_max IS NULL OR p_max < 1 OR p_window_seconds IS NULL OR p_window_seconds < 1 THEN
    RAISE EXCEPTION 'rate limit parameters must be positive integers'
      USING ERRCODE = '22023';
  END IF;

  v_cutoff := v_now - make_interval(secs => p_window_seconds);

  INSERT INTO public.rate_limits AS rl (ip, count, window_start)
  VALUES (v_ip, 1, v_now)
  ON CONFLICT (ip) DO UPDATE
  SET
    count = CASE
      WHEN rl.window_start < v_cutoff THEN 1
      ELSE LEAST(rl.count + 1, p_max + 1)
    END,
    window_start = CASE
      WHEN rl.window_start < v_cutoff THEN v_now
      ELSE rl.window_start
    END
  RETURNING rl.count, rl.window_start INTO v_count, v_window;

  -- Opportunistic bounded maintenance (~2% of calls) so stale rows stay pruned.
  IF random() < 0.02 THEN
    PERFORM public.cleanup_expired_chat_state(3600, 7);
  END IF;

  IF v_count > p_max THEN
    RETURN QUERY SELECT
      false,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM ((v_window + make_interval(secs => p_window_seconds)) - v_now)))::int),
      v_count;
  ELSE
    RETURN QUERY SELECT true, 0, v_count;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.check_rate_limit(text, int, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(text, int, int)
  TO service_role;
