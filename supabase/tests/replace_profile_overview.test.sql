-- pgTAP tests: atomic replacement of the bilingual profile overview.
BEGIN;
SET LOCAL search_path = public, extensions;

SELECT plan(10);

-- Keep test writes, including generated IDs, inside the rollback boundary.
CREATE SEQUENCE public.pgtap_profile_overview_ids MINVALUE -9000 START WITH -9000;
GRANT USAGE ON SEQUENCE public.pgtap_profile_overview_ids TO service_role;
ALTER TABLE public.documents ALTER COLUMN id
  SET DEFAULT nextval('public.pgtap_profile_overview_ids');

DELETE FROM public.documents WHERE metadata->>'source' = 'profile-overview';
INSERT INTO public.documents (content, embedding, metadata)
VALUES
  ('old English overview', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"profile-overview","lang":"en"}'),
  ('old Spanish overview', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"profile-overview","lang":"es"}'),
  ('unrelated document', array_fill(1::real, ARRAY[384])::vector(384), '{"source":"pgtap-profile-unrelated"}');

SELECT has_function('public', 'replace_profile_overview', ARRAY['text', 'real[]', 'text', 'real[]']);

SELECT ok(
  NOT (SELECT prosecdef FROM pg_proc WHERE oid =
    to_regprocedure('public.replace_profile_overview(text,real[],text,real[])')),
  'replacement uses invoker privileges'
);

SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.replace_profile_overview(text,real[],text,real[])'), 'EXECUTE'),
  'anon cannot execute the replacement'
);
SELECT ok(
  NOT has_function_privilege('authenticated', to_regprocedure('public.replace_profile_overview(text,real[],text,real[])'), 'EXECUTE'),
  'authenticated cannot execute the replacement'
);
SELECT ok(
  has_function_privilege('service_role', to_regprocedure('public.replace_profile_overview(text,real[],text,real[])'), 'EXECUTE'),
  'service_role can execute the replacement'
);

SET LOCAL ROLE service_role;
SELECT lives_ok(
  $$SELECT public.replace_profile_overview('new English overview', array_fill(2::real, ARRAY[384]),
                                           'new Spanish overview', array_fill(3::real, ARRAY[384]))$$,
  'service_role can replace both rows in one call'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT metadata->>'lang', content, embedding::text, metadata->'chunk_index',
           (metadata->>'created_at')::timestamptz = created_at
    FROM public.documents WHERE metadata->>'source' = 'profile-overview'
    ORDER BY metadata->>'lang'$$,
  $$VALUES
    ('en'::text, 'new English overview'::text, array_fill(2::real, ARRAY[384])::vector(384)::text, '0'::jsonb, true),
    ('es'::text, 'new Spanish overview'::text, array_fill(3::real, ARRAY[384])::vector(384)::text, '0'::jsonb, true)$$,
  'exactly one new row per language has the expected embedding and metadata'
);
SELECT is(
  (SELECT count(*) FROM public.documents
   WHERE metadata->>'source' = 'pgtap-profile-unrelated' AND content = 'unrelated document'),
  1::bigint,
  'replacement preserves the unrelated document'
);

CREATE TEMP TABLE expected_profile_pair AS
SELECT id, content, embedding::text, metadata, created_at
FROM public.documents WHERE metadata->>'source' = 'profile-overview';

SET LOCAL ROLE service_role;
SELECT throws_ok(
  $$SELECT public.replace_profile_overview('invalid English overview', ARRAY[1::real],
                                           'attempted Spanish overview', array_fill(4::real, ARRAY[384]))$$,
  '22000',
  NULL,
  'an invalid second embedding causes the replacement to fail'
);
RESET ROLE;

SELECT results_eq(
  $$SELECT id, content, embedding::text, metadata, created_at
    FROM public.documents WHERE metadata->>'source' = 'profile-overview' ORDER BY id$$,
  $$SELECT id, content, embedding, metadata, created_at FROM expected_profile_pair ORDER BY id$$,
  'the entire previous pair survives a failed replacement'
);

SELECT * FROM finish();
ROLLBACK;
