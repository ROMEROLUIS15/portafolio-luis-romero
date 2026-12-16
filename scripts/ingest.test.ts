import { assert, assertEquals, assertMatch, assertRejects } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  SECTION_MAX_CHARS,
  SKILLS_MAX_CHARS,
  chunkCronixStats,
  chunkMarkdown,
  parseIngestSourceFilter,
} from './ingest-content.ts';
import { seedProfile } from './seed-profile.ts';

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
