-- pgTAP tests: language priority for the canonical Cronix statistics source.
BEGIN;

SELECT plan(3);

-- Shadow the production table so seeded documents cannot affect this ranking.
CREATE TEMP TABLE documents (LIKE public.documents INCLUDING DEFAULTS);

INSERT INTO pg_temp.documents (id, content, embedding, metadata)
SELECT
  i,
  'Spanish profile document ' || i,
  (ARRAY[0.6::real, 0.8::real] || array_fill(0::real, ARRAY[382]))::vector(384),
  '{"source":"profile-es","lang":"es"}'::jsonb
FROM generate_series(1, 6) AS i;

INSERT INTO pg_temp.documents (id, content, embedding, metadata)
SELECT
  id,
  source,
  (ARRAY[x, y] || array_fill(0::real, ARRAY[382]))::vector(384),
  jsonb_build_object('source', source, 'lang', 'en')
FROM (VALUES
  (7, 'cronix-stats.json', 0.9::real, 0.4::real),
  (8, 'profile-en', 1::real, 0::real),
  (9, 'cronix-stats-copy.json', 0.99::real, 0.1::real)
) AS fixture(id, source, x, y);

SELECT is(
  ARRAY(
    SELECT source
    FROM public.match_documents((ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'es', 6)
      WITH ORDINALITY
    ORDER BY ordinality
  ),
  ARRAY['cronix-stats.json', 'profile-es', 'profile-es', 'profile-es', 'profile-es', 'profile-es'],
  'Canonical Cronix stats enter the Spanish top six without promoting other English sources'
);

SELECT is(
  ARRAY(
    SELECT source
    FROM public.match_documents((ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'en', 3)
      WITH ORDINALITY
    ORDER BY ordinality
  ),
  ARRAY['profile-en', 'cronix-stats-copy.json', 'cronix-stats.json'],
  'English requests retain the English ranking by cosine distance'
);

SELECT is(
  (
    SELECT lang
    FROM public.match_documents((ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'en', 3)
    WHERE source = 'cronix-stats.json'
  ),
  'en',
  'The RPC preserves the stored language of the Cronix statistics'
);

SELECT * FROM finish();
ROLLBACK;
