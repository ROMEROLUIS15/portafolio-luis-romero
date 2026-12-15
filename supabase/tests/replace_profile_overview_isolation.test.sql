-- pgTAP tests: replacement rejects a transaction with a fixed snapshot.
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL search_path = public, extensions;

SELECT plan(2);

-- Keep the real sequence unchanged even if the isolation guard regresses.
CREATE SEQUENCE public.pgtap_profile_isolation_ids MINVALUE -9100 START WITH -9100;
GRANT USAGE ON SEQUENCE public.pgtap_profile_isolation_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id
  SET DEFAULT nextval('public.pgtap_profile_isolation_ids');

DELETE FROM public.documents WHERE metadata->>'source' = 'profile-overview';
INSERT INTO public.documents (content, embedding, metadata)
VALUES
  ('prior English overview', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"profile-overview","lang":"en"}'),
  ('prior Spanish overview', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"profile-overview","lang":"es"}');

CREATE TEMP TABLE expected_profile_pair AS
SELECT id, content, embedding::text, metadata, created_at
FROM public.documents WHERE metadata->>'source' = 'profile-overview';

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_profile_overview('new English overview', array_fill(2::real, ARRAY[384]),
                                           'new Spanish overview', array_fill(3::real, ARRAY[384]))$$,
  '25000',
  'profile overview replacement requires READ COMMITTED isolation',
  'service_role cannot replace the overview with a fixed snapshot'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT id, content, embedding::text, metadata, created_at
    FROM public.documents WHERE metadata->>'source' = 'profile-overview' ORDER BY id$$,
  $$SELECT id, content, embedding, metadata, created_at FROM expected_profile_pair ORDER BY id$$,
  'the original rows are unchanged after refusing the isolation level'
);

SELECT * FROM finish();
ROLLBACK;
