import { assert, assertEquals, assertMatch } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  SECTION_MAX_CHARS,
  SKILLS_MAX_CHARS,
  chunkCronixStats,
  chunkMarkdown,
} from './ingest-content.ts';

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
