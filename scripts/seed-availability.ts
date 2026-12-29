/**
 * Seed script — Luis Romero's professional situation
 * Inserts an explicit, authoritative statement (ES + EN) into the `documents`
 * vector store so the agent answers "where does he work?" / "is he available?"
 * from fact instead of inferring it from the CV chunks.
 *
 * States that Luis is available for work and open to projects and offers, that
 * he currently works at Complexity, and how to contact him.
 *
 * The city is stated here as well as in the CV, for the same reason the start
 * date is: the CV carries "Mérida, Venezuela" only in its header chunk, which
 * loses the top-6 to a dozen chunks that all score ~0.81 on a location question
 * — "¿dónde vives?" retrieved six chunks, none of them the header, and the
 * agent answered that it did not have the detail. This chunk does rank on every
 * phrasing of that question, so the fact is reachable from here.
 *
 * Idempotent: deletes any prior rows for this source before inserting, so it is
 * safe to re-run and never duplicates rows.
 *
 * Usage:
 *   deno run --allow-net --allow-env scripts/seed-availability.ts
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { clearCachedAnswers } from './cached-answers.ts';

const SOURCE = 'profile-availability';

const ENV = {
  supabaseUrl:        Deno.env.get('SUPABASE_URL')              ?? '',
  supabaseServiceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  supabaseAnonKey:    Deno.env.get('SUPABASE_ANON_KEY')         ?? '',
} as const;

const missing = Object.entries(ENV).filter(([, v]) => !v).map(([k]) => k);
if (missing.length > 0) {
  console.error(`[seed] Missing env vars: ${missing.join(', ')}`);
  Deno.exit(1);
}

const CONTENT: Record<'es' | 'en', string> = {
  es:
    'Situación profesional de Luis Romero. Trabaja como Backend Developer en Complexity ' +
    '(Texas, Estados Unidos, remoto) desde julio de 2026, un equipo con el que está comprometido y donde disfruta lo que hace. ' +
    'Luis vive en Mérida, Venezuela, y trabaja de forma remota; su ubicación, ciudad y país son esos. ' +
    'Su terreno es el desarrollo backend y la integración de IA en producción. ' +
    'Luis está disponible para trabajar y abierto a nuevos proyectos y ofertas, además de su trabajo actual en Complexity; ' +
    'cualquier propuesta o consulta la conversa directamente con quien se la plantea. ' +
    'Si quieres escribirle, puedes hacerlo a lueduar15@gmail.com o por WhatsApp al +58 424 709 2980.',
  en:
    "Luis Romero's professional situation. He works as a Backend Developer at Complexity " +
    '(Texas, United States, remote) since July 2026, a team he is committed to and where he enjoys the work. ' +
    'Luis lives in Mérida, Venezuela, and works remotely; that is his location, his city and his country. ' +
    'His ground is backend development and shipping AI to production. ' +
    'Luis is available for work and open to new projects and offers, alongside his current job at Complexity; ' +
    'any proposal or enquiry is discussed directly with whoever raises it. ' +
    'To write to him: lueduar15@gmail.com or WhatsApp +58 424 709 2980.',
};

async function embed(text: string): Promise<number[]> {
  const res = await fetch(`${ENV.supabaseUrl}/functions/v1/embed`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${ENV.supabaseAnonKey}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify({ input: text }),
  });
  if (!res.ok) throw new Error(`embed HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()).embedding as number[];
}

async function main(): Promise<void> {
  const supabase = createClient(ENV.supabaseUrl, ENV.supabaseServiceKey);

  // Idempotency: clear previous availability rows before re-inserting
  const del = await supabase.from('documents').delete().eq('metadata->>source', SOURCE);
  if (del.error) throw new Error(`delete failed: ${del.error.message}`);
  console.log(`[seed] Cleared previous "${SOURCE}" rows`);

  const now = new Date().toISOString();
  const rows = [];
  for (const lang of ['es', 'en'] as const) {
    const content = CONTENT[lang];
    const embedding = await embed(content);
    rows.push({ content, embedding, metadata: { source: SOURCE, lang, chunk_index: 0, created_at: now } });
    console.log(`[seed] Embedded ${lang} (${embedding.length} dims)`);
  }

  const { error } = await supabase.from('documents').insert(rows);
  if (error) throw new Error(`insert failed: ${error.message}`);
  const cacheError = await clearCachedAnswers(supabase, SOURCE);
  if (cacheError) throw new Error(`rows inserted, but clearing cached answers failed: ${cacheError}`);

  console.log(`[seed] ✓ Inserted ${rows.length} availability rows.`);
}

if (import.meta.main) {
  await main();
}
