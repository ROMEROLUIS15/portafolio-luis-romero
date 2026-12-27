/**
 * Seed script: how this portfolio's chat works
 * Inserts what the agent knows about itself (ES + EN) into the `documents`
 * vector store. No other source describes it: asked "how does this chatbot
 * work?", the agent answered with Luis's work methodology.
 *
 * Every statement has to be true of the deployed code. Change this text when
 * the pipeline changes, and re-run it after the deploy.
 *
 * Idempotent: deletes any prior rows for this source before inserting, and
 * clears the cached answers that cited it.
 *
 * Usage:
 *   npm run seed:chat
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { CHAT_SOURCE } from '../supabase/functions/chat/lib.ts';
import { clearCachedAnswers } from './cached-answers.ts';

const SOURCE = CHAT_SOURCE;

export const CONTENT: Record<'es' | 'en', string[]> = {
  es: [
    'Cómo funciona este chat del portafolio (este chatbot, asistente o agente de IA) y su arquitectura. ' +
    'Es un RAG (Retrieval-Augmented Generation) real que Luis Romero diseñó y construyó, no respuestas fijas: ' +
    'cada respuesta se genera a partir de lo que encuentra en su base de conocimiento. ' +
    'Flujo: 1) la pregunta se convierte en un vector con el modelo gte-small (384 dimensiones); ' +
    '2) una búsqueda híbrida en PostgreSQL combina similitud semántica (pgvector, índice HNSW) y búsqueda de texto ' +
    'con Reciprocal Rank Fusion y trae 18 fragmentos; ' +
    '3) un modelo de re-ranqueo (rerank-3) los ordena por relevancia y pasan los 6 mejores; ' +
    '4) un LLM (gpt-oss-120b en Groq, con OpenRouter como respaldo, temperatura 0,1) redacta la respuesta y cita sus fuentes. ' +
    'Stack de este chat: TypeScript y Deno en Supabase Edge Functions, PostgreSQL con pgvector y un widget en ' +
    'JavaScript sin frameworks. El pipeline está escrito a mano, sin LangChain ni LlamaIndex. ' +
    'Tiene memoria de la conversación: si la pregunta depende de lo anterior, un modelo la reescribe como ' +
    'pregunta completa antes de buscar.',
    'Cómo se evalúa este chat del portafolio (este agente, asistente o chatbot) y cómo evita inventar datos o respuestas. ' +
    'Si ningún fragmento supera el umbral de similitud, responde que no tiene el dato sin llamar al modelo. ' +
    'El modelo debe citar los fragmentos que usó, y el código rechaza una respuesta sin citas o con una cita que no existe. ' +
    'Si un proveedor falla o llega a su límite, pasa al siguiente. ' +
    'Observabilidad: cada pregunta queda registrada con su resultado, modelo, citas y tiempos, y las trazas van a Langfuse. ' +
    'Evaluación: preguntas etiquetadas en español e inglés miden la búsqueda y las respuestas, y cada cambio se compara ' +
    'con una línea base. En la medición del 26 de diciembre de 2026, el re-ranqueo subió del 67,5 % al 97,5 % las veces ' +
    'en que el fragmento correcto queda primero (40 preguntas). ' +
    'El código es público en github.com/ROMEROLUIS15/portafolio-luis-romero.',
  ],
  en: [
    'How this portfolio chat (this chatbot, assistant or AI agent) works, and its architecture. ' +
    'It is a real RAG (Retrieval-Augmented Generation) system that Luis Romero designed and built, not canned answers: ' +
    'every answer is generated from what it finds in its knowledge base. ' +
    'Flow: 1) the question becomes a vector with the gte-small model (384 dimensions); ' +
    '2) a hybrid search in PostgreSQL combines semantic similarity (pgvector, HNSW index) and full-text search ' +
    'with Reciprocal Rank Fusion and returns 18 chunks; ' +
    '3) a re-ranking model (rerank-3) sorts them by relevance and the best 6 go on; ' +
    '4) an LLM (gpt-oss-120b on Groq, with OpenRouter as fallback, temperature 0.1) writes the answer and cites its sources. ' +
    'Stack of this chat: TypeScript and Deno on Supabase Edge Functions, PostgreSQL with pgvector, and a ' +
    'framework-free JavaScript widget. The pipeline is hand-written, without LangChain or LlamaIndex. ' +
    'It has conversation memory: if a question depends on what came before, a model rewrites it as a ' +
    'complete question before searching.',
    'How this portfolio chat (this agent, assistant or chatbot) is evaluated, and how it avoids making things up. ' +
    'If no chunk passes the similarity threshold, it says it does not have the detail without calling the model. ' +
    'The model must cite the chunks it used, and the code rejects an answer with no citation or with one that does not exist. ' +
    'If a provider fails or reaches its limit, the next one takes over. ' +
    'Observability: every question is logged with its outcome, model, citations and timings, and traces go to Langfuse. ' +
    'Evaluation: labelled questions in Spanish and English measure the search and the answers, and every change is compared ' +
    'with a baseline. In the measurement of December 26, 2026, re-ranking raised how often the right chunk comes first ' +
    'from 67.5% to 97.5% (40 questions). ' +
    'The code is public at github.com/ROMEROLUIS15/portafolio-luis-romero.',
  ],
};

async function main(): Promise<void> {
  const env = (name: string) => {
    const value = Deno.env.get(name);
    if (!value) throw new Error(`Missing env var: ${name}`);
    return value;
  };
  const url     = env('SUPABASE_URL');
  const anonKey = env('SUPABASE_ANON_KEY');
  const supabase = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'));

  const rows = [];
  for (const lang of ['es', 'en'] as const) {
    for (const [chunk_index, content] of CONTENT[lang].entries()) {
      const res = await fetch(`${url}/functions/v1/embed`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ input: content }),
      });
      if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
      const { embedding } = await res.json();
      rows.push({ content, embedding, metadata: { source: SOURCE, lang, chunk_index, created_at: new Date().toISOString() } });
    }
  }

  // Embedded first, so a failed request leaves the previous rows in place.
  const del = await supabase.from('documents').delete().eq('metadata->>source', SOURCE);
  if (del.error) throw new Error(`delete failed: ${del.error.message}`);
  const { error } = await supabase.from('documents').insert(rows);
  if (error) throw new Error(`insert failed: ${error.message}`);
  const cacheError = await clearCachedAnswers(supabase, SOURCE);
  if (cacheError) throw new Error(`rows inserted, but clearing cached answers failed: ${cacheError}`);
  console.log(`[seed] Inserted ${rows.length} "${SOURCE}" rows and cleared the cached answers that cited it.`);
}

if (import.meta.main) {
  await main();
}
