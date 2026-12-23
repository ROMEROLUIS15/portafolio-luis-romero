-- Failure capture on chat_logs: who sent the request, what was asked, and rows
-- for failures the browser reports. Additive and safe to repeat: old rows become
-- 'visitor' with no question and stay valid; the RLS and grants are unchanged,
-- so visitors can read none of it.
ALTER TABLE public.chat_logs
  ADD COLUMN IF NOT EXISTS traffic  text NOT NULL DEFAULT 'visitor',
  ADD COLUMN IF NOT EXISTS question text,
  ALTER COLUMN lang             DROP NOT NULL,
  ALTER COLUMN message_hash     DROP NOT NULL,
  ALTER COLUMN chunks_retrieved DROP NOT NULL,
  ALTER COLUMN response_time_ms DROP NOT NULL;

ALTER TABLE public.chat_logs
  DROP CONSTRAINT IF EXISTS chat_logs_traffic_check,
  DROP CONSTRAINT IF EXISTS chat_logs_question_fields_check;

-- Only a widget report (client_*) may omit what describes a question.
ALTER TABLE public.chat_logs
  ADD CONSTRAINT chat_logs_traffic_check CHECK (traffic IN ('visitor', 'eval')),
  ADD CONSTRAINT chat_logs_question_fields_check CHECK (
    coalesce(starts_with(outcome, 'client_'), false)
    OR (lang IS NOT NULL AND message_hash IS NOT NULL
        AND chunks_retrieved IS NOT NULL AND response_time_ms IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS chat_logs_question_age_idx
  ON public.chat_logs (created_at) WHERE question IS NOT NULL;

-- Same cleanup as migration 010, now also erasing question text older than 90
-- days. The row and its figures stay.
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
  SET question = NULL
  WHERE question IS NOT NULL
    AND created_at < (v_now - make_interval(days => 90));

  RETURN QUERY SELECT v_rl_deleted, v_cc_deleted;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_chat_state(int, int)
  TO service_role;

-- Run the cleanup every day, so the 90-day limit the widget promises does not
-- depend on traffic. Scheduling the same name again replaces the job.
CREATE EXTENSION IF NOT EXISTS pg_cron;
SELECT cron.schedule('chat-state-cleanup', '43 5 * * *',
  'SELECT public.cleanup_expired_chat_state()');
