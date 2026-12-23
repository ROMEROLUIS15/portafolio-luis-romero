-- Per-attempt and per-phase chat_logs observability. No question, answer or
-- retrieved content is stored. Additive and safe to repeat: old rows keep nulls,
-- and the RLS and grants from earlier migrations apply to the new columns.
ALTER TABLE public.chat_logs
  ADD COLUMN IF NOT EXISTS diagnostic_id uuid,
  ADD COLUMN IF NOT EXISTS attempts      jsonb,
  ADD COLUMN IF NOT EXISTS embedding_ms  int,
  ADD COLUMN IF NOT EXISTS retrieval_ms  int,
  ADD COLUMN IF NOT EXISTS generation_ms int;
