-- The whole decision of each question (reply, grade, what was written and what the check did with
-- each statement). Additive and safe to repeat: old rows keep nulls, and the RLS and grants of
-- chat_logs are unchanged, so visitors can read none of it.
-- Apply before deploying the `chat` function that writes it.
ALTER TABLE public.chat_logs
  ADD COLUMN IF NOT EXISTS decision jsonb;

-- Same cleanup as migration 016, now also erasing the decision, which holds the texts. The daily
-- job scheduled by migration 015 keeps calling this function.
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

  UPDATE public.chat_logs
  SET question = NULL, standalone_question = NULL, decision = NULL
  WHERE (question IS NOT NULL OR standalone_question IS NOT NULL OR decision IS NOT NULL)
    AND created_at < (v_now - make_interval(days => 90));

  RETURN QUERY SELECT v_rl_deleted, v_cc_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  TO service_role;
