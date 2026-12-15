/**
 * Seed script — Luis Romero's balanced career and project overview
 * Inserts a concise, first-class summary (ES + EN) of Luis Romero's full
 * background (Complexity, IBIME Connect, Kiura, client AI systems, Cronix,
 * engineering methodology, and education) so broad questions ("who is Luis?",
 * "what projects has he built?", "summarize his experience") return his whole
 * profile instead of over-indexing on any single project.
 *
 * Idempotent: deletes any prior rows for this source before inserting.
 *
 * Usage:
 *   npm run seed:profile
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SOURCE = 'profile-overview';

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
    'Perfil profesional y trayectoria completa de Luis Romero (AI Engineer y Backend Developer, graduado en Ingeniería en Sistemas Informáticos en la UPTM Kléber Ramírez, Mérida, Venezuela). ' +
    'Experiencia laboral: actualmente es Backend Developer en Complexity (Texas, EE. UU., remoto desde julio de 2026) en el Proyecto Factory, donde auditó el backend, eliminó 31 dependencias circulares, montó el pipeline de CI/seguridad, RLS en 63 tablas y un motor de extracción con IA; ' +
    'antes fue Coordinador de Desarrollo de Software y desarrollador en IBIME Connect (01/2025–07/2026, plataforma digital y asistente RAG con pgvector y LangGraph); ' +
    'y Backend Developer en Kiura (04/2024–12/2024, teleterapia con pagos MercadoPago, Socket.IO y Agora). ' +
    'Proyectos en producción y retos: sistema multi-agente y ERP para Motosmax Cordialidad, CMMS industrial con asistente RAG para Hidrobombas Mérida, Cronix y su Voice Call Agent en tiempo real, y el motor de búsqueda en Elasticsearch (Advanced Product Search API). ' +
    'Trabaja con agentes de IA en Herdr bajo Spec-Driven Development y arquitecturas anti-alucinación.',
  en:
    "Luis Romero's complete professional profile and career overview (AI Engineer and Backend Developer, Computer Systems Engineering graduate from UPTM Kléber Ramírez, Mérida, Venezuela). " +
    'Work experience: currently Backend Developer at Complexity (Texas, US, remote since July 2026) on Project Factory, where he audited the backend, cut circular dependencies from 31 to 0, built the CI/security pipeline, enforced RLS across 63 tables, and built an AI extraction engine; ' +
    'previously Software Development Lead and developer at IBIME Connect (01/2025–07/2026, digital library platform and RAG assistant with pgvector and LangGraph); ' +
    'and Backend Developer at Kiura (04/2024–12/2024, teletherapy platform with MercadoPago, Socket.IO, and Agora). ' +
    'Production projects and challenges: multi-agent workshop system for Motosmax Cordialidad, industrial CMMS with RAG assistant for Hidrobombas Mérida, Cronix and its real-time Voice Call Agent, and the Elasticsearch Advanced Product Search API. ' +
    'He works agent-first in Herdr using Spec-Driven Development and anti-hallucination architectures.',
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

  console.log(`[seed] ✓ Inserted ${rows.length} profile overview rows.`);
}

if (import.meta.main) {
  await main();
}
