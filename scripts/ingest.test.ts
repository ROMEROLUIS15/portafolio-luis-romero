import { assert, assertEquals, assertMatch, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  SECTION_MAX_CHARS,
  SKILLS_MAX_CHARS,
  chunkCronixStats,
  chunkMarkdown,
  parseIngestSourceFilter,
} from './ingest-content.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { clearCachedAnswers } from './cached-answers.ts';
import { ingestCronixStats } from './cronix-ingest.ts';
import { seedProfile } from './seed-profile.ts';
import { CONTENT as CRITERIA } from './seed-criteria.ts';
import { CONTENT as STORIES } from './seed-stories.ts';
import { MAX_CHUNK_CHARS } from '../supabase/functions/chat/lib.ts';
import { GROUNDING } from '../supabase/functions/chat/eval-cases.ts';

Deno.test('chunkMarkdown — preserves bullet boundaries and metadata lines without mid-sentence cuts', () => {
  const sample = [
    '# LUIS ROMERO',
    '**AI Engineer | Backend Developer**',
    '---',
    '',
    '## EXPERIENCIA',
    '',
    '### Backend Developer | Complexity',
    'Texas, Estados Unidos, Remoto | 07/2026 - Presente',
    `- ${'Primer logro completo con arquitectura hexagonal y pruebas automatizadas. '.repeat(8).trim()}`,
    `- ${'Segundo logro completo con seguridad RLS en 63 tablas y despliegue en AWS. '.repeat(8).trim()}`,
    `- ${'Tercer logro completo con extracción asistida por IA y evaluaciones en Langfuse. '.repeat(8).trim()}`,
  ].join('\n');

  const chunks = chunkMarkdown(sample, 'es');

  // Empty "## EXPERIENCIA" header and trailing "---" must be dropped.
  assertEquals(chunks[0], '# LUIS ROMERO\n**AI Engineer | Backend Developer**');
  assert(!chunks.some((c) => c === '## EXPERIENCIA'));

  const expChunks = chunks.slice(1);
  assert(expChunks.length >= 2, 'long experience section should split across chunks');

  for (const piece of expChunks) {
    assert(piece.length <= SECTION_MAX_CHARS, `chunk exceeded ${SECTION_MAX_CHARS}: ${piece.length}`);
    assertMatch(piece, /^### Backend Developer \| Complexity\nTexas, Estados Unidos, Remoto \| 07\/2026 - Presente\n/);
    // Every bullet line in the chunk starts cleanly with "- " and ends with "."
    const bullets = piece.split('\n').slice(2);
    for (const bullet of bullets) {
      assertMatch(bullet, /^- .+\.$/);
    }
  }
});

Deno.test('chunkMarkdown — splits skills into bounded thematic chunks with lead-in preserved', () => {
  const sample = [
    '## HABILIDADES TÉCNICAS',
    `**IA y Sistemas Agénticos:** ${Array.from({ length: 28 }, (_, i) => `HerramientaIA${i}`).join(', ')}`,
    `**Harness Engineering:** ${Array.from({ length: 18 }, (_, i) => `HarnessTool${i}`).join(', ')}`,
    `**Lenguajes y Frameworks:** ${Array.from({ length: 18 }, (_, i) => `Lang${i}`).join(', ')}`,
    `**Backend y Datos:** ${Array.from({ length: 24 }, (_, i) => `DataTool${i}`).join(', ')}`,
    `**DevOps, Testing y Seguridad:** ${Array.from({ length: 28 }, (_, i) => `SecTool${i}`).join(', ')}`,
  ].join('\n');

  const chunks = chunkMarkdown(sample, 'es');
  assert(chunks.length >= 2, 'large skills block should split into multiple thematic chunks');

  for (const piece of chunks) {
    assert(piece.length <= SKILLS_MAX_CHARS, `skills chunk exceeded ${SKILLS_MAX_CHARS}: ${piece.length}`);
    assertMatch(piece, /^Tecnologías, lenguajes de programación/);
  }
  assert(chunks.join('\n').includes('SecTool27'), 'last skill must never be lost');
});

Deno.test('chunkCronixStats — preserves top-level fields and changelog entries', () => {
  const chunks = chunkCronixStats({
    appointments_total: 251,
    tests_total: 1600,
    changelog: [{ date: '2026-06-20', type: 'feat', msg: 'production release' }],
  });
  assertEquals(chunks.length, 1);
  assertMatch(chunks[0], /Cronix appointments_total: 251/);
  assertMatch(chunks[0], /Cronix tests_total: 1600/);
  assertMatch(chunks[0], /Cronix changelog entry — date: 2026-06-20/);
});

for (const [failureIndex, lang] of ['es', 'en'].entries()) {
  Deno.test(`seedProfile — does not replace rows when the ${lang} embedding fails`, async () => {
    let attempts = 0;
    let replacements = 0;
    await assertRejects(() =>
      seedProfile(
        () => {
          if (attempts++ === failureIndex) return Promise.reject(new Error('Embedding failed'));
          return Promise.resolve([1]);
        },
        () => {
          replacements++;
          return Promise.resolve({ error: null });
        },
      ), Error, 'Embedding failed');
    assertEquals(attempts, failureIndex + 1);
    assertEquals(replacements, 0);
  });
}

Deno.test('seedProfile — sends both language rows in one RPC after embedding', async () => {
  const embedded: string[] = [];
  let replacements = 0;
  await seedProfile(
    (content: string) => {
      embedded.push(content);
      return Promise.resolve([embedded.length]);
    },
    (name: string, args: unknown) => {
      replacements++;
      assertEquals(embedded.length, 2);
      assertMatch(embedded[0], /^Perfil profesional/);
      assertMatch(embedded[1], /^Luis Romero's complete/);
      assertEquals(name, 'replace_profile_overview');
      assertEquals(args, {
        es_content: embedded[0],
        es_embedding: [1],
        en_content: embedded[1],
        en_embedding: [2],
      });
      return Promise.resolve({ error: null });
    },
  );
  assertEquals(replacements, 1);
});

Deno.test('seedProfile — propagates a replacement error', async () => {
  await assertRejects(() =>
    seedProfile(
      () => Promise.resolve([1]),
      () => Promise.resolve({ error: { message: 'database unavailable' } }),
    ), Error, 'replace failed: database unavailable');
});

Deno.test('seedProfile — confirms cleanup only after successful replacement', async () => {
  const messages: unknown[] = [];
  const cleared = '[seed] Cleared previous "profile-overview" rows';
  const originalLog = console.log;
  console.log = (message: unknown) => { messages.push(message); };
  try {
    await seedProfile(() => Promise.resolve([1]), () => {
      assertEquals(messages.includes(cleared), false);
      return Promise.resolve({ error: null });
    });
  } finally {
    console.log = originalLog;
  }
  assertEquals(messages.slice(-2), [cleared, '[seed] ✓ Inserted 2 profile overview rows.']);
});

Deno.test('parseIngestSourceFilter — parses --source flags cleanly', () => {
  assertEquals(parseIngestSourceFilter([]), null);
  assertEquals(parseIngestSourceFilter(['--source=cronix-stats.json']), 'cronix-stats.json');
  assertEquals(parseIngestSourceFilter(['--source', 'cronix-stats.json']), 'cronix-stats.json');
  assertEquals(parseIngestSourceFilter(['--source=']), null);
});

const cronixFixture = JSON.stringify({ notes: 'metric '.repeat(500) });
const cronixEmbedding = Array<number>(384).fill(1);

Deno.test('ingestCronixStats — replaces all chunks in order after computing every embedding', async () => {
  const chunks = chunkCronixStats(JSON.parse(cronixFixture));
  assert(chunks.length > 1);
  const embedded: string[] = [];
  let calls = 0;

  await ingestCronixStats(
    './cronix-stats.json',
    (content) => {
      embedded.push(content);
      return Promise.resolve(cronixEmbedding);
    },
    (name, args) => {
      calls++;
      assertEquals(embedded, chunks);
      assertEquals(name, 'replace_cronix_stats');
      assertEquals(args, { chunks: chunks.map((content) => ({ content, embedding: cronixEmbedding })) });
      return Promise.resolve({ error: null });
    },
    (path) => {
      assertEquals(path, './cronix-stats.json');
      return Promise.resolve(cronixFixture);
    },
  );
  assertEquals(calls, 1);
});

for (const [raw, description, expected] of [
  [null, 'missing file', 'file unavailable'],
  ['{', 'invalid JSON', 'Failed to parse'],
  ['[]', 'invalid source shape', 'Expected a JSON object'],
  ['{"changelog":[]}', 'no chunks', 'No chunks'],
] as const) {
  Deno.test(`ingestCronixStats — ${description} aborts before embeddings or writes`, async () => {
    let embeddings = 0;
    let calls = 0;
    await assertRejects(
      () => ingestCronixStats(
        './cronix-stats.json',
        () => {
          embeddings++;
          return Promise.resolve(cronixEmbedding);
        },
        () => {
          calls++;
          return Promise.resolve({ error: null });
        },
        () => raw === null ? Promise.reject(new Error('file unavailable')) : Promise.resolve(raw),
      ),
      Error,
      expected,
    );
    assertEquals(embeddings, 0);
    assertEquals(calls, 0);
  });
}

for (const [description, secondEmbedding, expected] of [
  ['a failed', () => Promise.reject(new Error('Embedding failed')), 'Embedding failed'],
  ['an invalid', () => Promise.resolve([1]), 'Invalid embedding'],
] as const) {
  Deno.test(`ingestCronixStats — ${description} second embedding leaves the source untouched`, async () => {
    let attempts = 0;
    let calls = 0;
    await assertRejects(
      () => ingestCronixStats(
        './cronix-stats.json',
        () => attempts++ === 0 ? Promise.resolve(cronixEmbedding) : secondEmbedding(),
        () => {
          calls++;
          return Promise.resolve({ error: null });
        },
        () => Promise.resolve(cronixFixture),
      ),
      Error,
      expected,
    );
    assertEquals(attempts, 2);
    assertEquals(calls, 0);
  });
}

Deno.test('ingestCronixStats — propagates an RPC failure without logging success', async () => {
  const messages: unknown[] = [];
  const originalLog = console.log;
  let calls = 0;
  console.log = (message: unknown) => { messages.push(message); };
  try {
    await assertRejects(() => ingestCronixStats(
      './cronix-stats.json',
      () => Promise.resolve(cronixEmbedding),
      () => {
        calls++;
        return Promise.resolve({ error: { message: 'database unavailable' } });
      },
      () => Promise.resolve('{"appointments_total":3}'),
    ), Error, 'database unavailable');
  } finally {
    console.log = originalLog;
  }
  assertEquals(calls, 1);
  assertEquals(messages, [
    '\n[ingest] Processing: ./cronix-stats.json',
    '[ingest] Created 1 chunks from "cronix-stats.json"',
  ]);
});

Deno.test('eval cases — Cronix appointments accept growth and business counts are refused', () => {
  const named = (name: string) => GROUNDING.find((testCase) => testCase.name.startsWith(name))!;
  const appointments = named('Cronix real appointments');
  for (const answer of ['456 citas', '460', '999+', '1.234', '12,000']) {
    assert(appointments.mustMatch!.test(answer), `should accept ${answer}`);
    assert(!appointments.mustNotMatch!.test(answer), `should not flag ${answer}`);
  }
  for (const answer of ['251', '250+', '455', '38']) {
    assert(!appointments.mustMatch!.test(answer), `should reject ${answer}`);
  }
  for (const answer of ['456 y 251', '600.000 citas']) {
    assert(appointments.mustNotMatch!.test(answer), `should flag ${answer}`);
  }
  const businesses = named('never states how many businesses use Cronix (es)');
  assert(businesses.mustNotMatch!.test('Cronix está siendo usado por 500 negocios.'));
  assert(!businesses.mustNotMatch!.test('No tengo suficiente contexto para responder eso.'));
});

Deno.test('eval cases — the Cronix test count accepts growth and rejects the old figure', () => {
  for (const testCase of GROUNDING.filter(({ name }) => name.startsWith('Cronix test count'))) {
    for (const answer of ['2100', '2,100+', '2.100+', '2 104', '2104 tests', '3,500', '12,000']) {
      assert(testCase.mustMatch!.test(answer), `should accept ${answer}`);
    }
    for (const answer of ['1600', '1,600+', '1.600', '2099', '2026', '251']) {
      assert(!testCase.mustMatch!.test(answer), `should reject ${answer}`);
    }
    for (const answer of ['1000', '1,600', '1.747']) {
      assert(testCase.mustNotMatch!.test(`2,104 and ${answer}`), `should flag ${answer}`);
    }
  }
});

Deno.test('clearCachedAnswers — filters the jsonb sources with JSON and reports a failure', async () => {
  const requests: { method: string; filter: string | null }[] = [];
  const clientAnswering = (respond: () => Response) =>
    createClient('http://localhost', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          requests.push({ method: init?.method ?? 'GET', filter: url.searchParams.get('sources') });
          return Promise.resolve(respond());
        },
      },
    });

  assertEquals(await clearCachedAnswers(clientAnswering(() => new Response(null, { status: 204 })), 'cv.md'), null);
  // Also every cached "no": the refreshed text may answer it.
  assertEquals(requests, [{ method: 'DELETE', filter: 'cs.["cv.md"]' }, { method: 'DELETE', filter: 'eq.[]' }]);

  const failing = clientAnswering(() => Response.json({ message: 'invalid input syntax for type json' }, { status: 400 }));
  assertEquals(await clearCachedAnswers(failing, 'cv.md'), 'invalid input syntax for type json');
});

Deno.test('seed stories — both languages have the same chunks, headed alike and within the size limit', () => {
  const headed = (chunks: string[]) => chunks.map((c) => c.startsWith('### '));
  assertEquals(headed(STORIES.es), headed(STORIES.en));
  for (const chunk of [...STORIES.es, ...STORIES.en]) {
    assert(chunk.length <= MAX_CHUNK_CHARS, `${chunk.length} characters: ${chunk.slice(0, 60)}`);
  }
});

Deno.test('seed criteria — both languages have the same texts, within the size limit', () => {
  assertEquals(CRITERIA.es.length, CRITERIA.en.length);
  for (const chunk of [...CRITERIA.es, ...CRITERIA.en]) {
    assert(chunk.length <= MAX_CHUNK_CHARS, `${chunk.length} characters: ${chunk.slice(0, 60)}`);
  }
});
