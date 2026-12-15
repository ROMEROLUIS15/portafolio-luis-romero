-- pgTAP tests: hybrid search (pgvector + FTS + RRF) and bilingual Cronix stats.
BEGIN;

SELECT plan(12);

SELECT has_column('public', 'documents', 'fts', 'documents.fts generated column exists');
SELECT has_index('public', 'documents', 'documents_fts_gin_idx', 'GIN index on documents.fts exists');

-- Shadow public.documents while preserving the generated fts column expression.
CREATE TEMP TABLE documents (LIKE public.documents INCLUDING DEFAULTS INCLUDING GENERATED);

INSERT INTO pg_temp.documents (id, content, embedding, metadata)
VALUES
  (
    1,
    'Luis Romero es Backend Developer actualmente en Complexity desde julio de 2026.',
    (ARRAY[0.92::real, 0.39::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"complexity-es","lang":"es"}'::jsonb
  ),
  (
    2,
    'Experiencia en optimizacion de bases de datos PostgreSQL e indexacion avanzada.',
    (ARRAY[0.86::real, 0.51::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"db-es","lang":"es"}'::jsonb
  ),
  (
    3,
    'Resumen general de trayectoria profesional en ingenieria de software.',
    (ARRAY[0.95::real, 0.31::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"summary-es","lang":"es"}'::jsonb
  ),
  (
    4,
    'Designed automated testing pipelines and observability workflows.',
    (ARRAY[0.85::real, 0.53::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"testing-en","lang":"en"}'::jsonb
  ),
  (
    5,
    'General overview of software architecture and backend services.',
    (ARRAY[0.96::real, 0.28::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"overview-en","lang":"en"}'::jsonb
  ),
  (
    6,
    E'Cronix appointments_total: 251\nCronix tests_total: 1600\nCronix uptime_pct: 99.8\nCronix active_tenants: 4',
    (ARRAY[0.65::real, 0.76::real] || array_fill(0::real, ARRAY[382]))::vector(384),
    '{"source":"cronix-stats.json","lang":"en"}'::jsonb
  );

SELECT is(
  (
    SELECT source
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
      'optimizando base de datos',
      'es',
      3
    )
    ORDER BY rrf_score DESC, similarity DESC
    LIMIT 1
  ),
  'db-es',
  'Spanish FTS stemming rescues lexical match into #1 via RRF'
);

SELECT is(
  (
    SELECT source
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
      'automation test pipeline',
      'en',
      3
    )
    ORDER BY rrf_score DESC, similarity DESC
    LIMIT 1
  ),
  'testing-en',
  'English FTS stemming rescues lexical match into #1 via RRF'
);

SELECT ok(
  'cronix-stats.json' = ANY(
    ARRAY(
      SELECT source
      FROM public.match_documents_hybrid(
        (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
        'Cuantas citas reales y pruebas tiene Cronix?',
        'es',
        3
      )
    )
  ),
  'Casual Spanish Cronix paraphrase surfaces cronix-stats.json despite lower cosine similarity'
);

SELECT is(
  (
    SELECT source
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
      'Donde trabaja Luis actualmente en Complexity?',
      'es',
      3
    )
    ORDER BY rrf_score DESC, similarity DESC
    LIMIT 1
  ),
  'complexity-es',
  'Work-history query prioritizes Complexity instead of being hijacked by cronix-stats.json'
);

SELECT is(
  (
    SELECT source
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
      '??? --- !!!',
      'es',
      3
    )
    ORDER BY rrf_score DESC, similarity DESC
    LIMIT 1
  ),
  'summary-es',
  'Punctuation-only query falls back safely to pure vector ranking'
);

SELECT ok(
  (
    SELECT max(similarity) < 0.75 AND max(fts_rank) = 0.0
    FROM public.match_documents_hybrid(
      (ARRAY[-1::real] || array_fill(0::real, ARRAY[383]))::vector(384),
      'receta de pasta carbonara',
      'es',
      3
    )
  ),
  'Out-of-domain query preserves low similarity (< 0.75) and zero FTS rank for pre-LLM gate'
);

TRUNCATE pg_temp.documents;

INSERT INTO pg_temp.documents (id, content, embedding, metadata)
SELECT
  fixture.id,
  CASE WHEN fixture.id = 7 THEN 'Trayectoria profesional' ELSE 'Indexacion avanzada' END,
  (
    ARRAY[fixture.cosine, sqrt(1 - fixture.cosine ^ 2)::real] ||
    array_fill(0::real, ARRAY[382])
  )::vector(384),
  '{"source":"hybrid-fixture","lang":"es"}'::jsonb
FROM (VALUES (7, 0.90::real), (8, 0.74), (9, 0.73), (10, 0.72), (11, 0.71), (12, 0.70), (13, 0.69))
  AS fixture(id, cosine);

SELECT is(
  ARRAY(
    SELECT id
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'indexacion', 'es', 6
    ) WITH ORDINALITY
    ORDER BY ordinality
  ),
  ARRAY[8, 9, 10, 11, 12, 7]::bigint[],
  'The strongest cosine evidence replaces only the last result when RRF would exclude it'
);

SELECT is(
  ARRAY(
    SELECT id
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'indexacion', 'es', 7
    ) WITH ORDINALITY
    ORDER BY ordinality
  ),
  ARRAY[8, 9, 10, 11, 12, 13, 7]::bigint[],
  'The original RRF order is unchanged when the strongest cosine result is already included'
);

SELECT is(
  (
    SELECT id
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'indexacion', 'es', 1
    )
  ),
  8::bigint,
  'A single-result request keeps the RRF winner'
);

SELECT is(
  (
    SELECT count(*)
    FROM public.match_documents_hybrid(
      (ARRAY[1::real] || array_fill(0::real, ARRAY[383]))::vector(384), 'indexacion', 'es', 0
    )
  ),
  0::bigint,
  'A zero-result request stays empty'
);

SELECT * FROM finish();
ROLLBACK;
