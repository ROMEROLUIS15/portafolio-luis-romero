/**
 * Labelled questions for the retrieval evaluation (scripts/eval-retrieval.ts).
 *
 * `expected` matches the content of every chunk that is enough on its own to
 * answer the question, in that language (cronix-stats.json counts for both).
 * Labels were decided by reading the chunks, never from search results, and
 * match on the fact: row ids and chunk indexes change on every re-ingest.
 * A passing mention inside an unrelated fact does not count.
 * When a text is added or reworded, add its wording to every case whose fact it
 * states, in both languages: otherwise the evaluation reports a loss that is not one.
 */

export interface RetrievalCase {
  name:     string;
  lang:     'es' | 'en';
  ask:      string;
  expected: RegExp;
}

type Side = [ask: string, expected: RegExp];

function topic(name: string, es: Side, en: Side): RetrievalCase[] {
  return [
    { name, lang: 'es', ask: es[0], expected: es[1] },
    { name, lang: 'en', ask: en[0], expected: en[1] },
  ];
}

export const CASES: RetrievalCase[] = [
  ...topic('current-job',
    ['¿Dónde trabajas actualmente?',
      /(Actualmente|actualmente es|Trabaja como) Backend Developer en Complexity|Backend Developer \| Complexity/],
    ['Where do you work right now?',
      /([Cc]urrently|works as a) Backend Developer at Complexity|Backend Developer \| Complexity/]),
  ...topic('availability',
    ['¿Estás disponible para trabajar?', /Luis está disponible para trabajar/],
    ['Are you available for hire?', /Luis is available for work/]),
  ...topic('location',
    ['¿Dónde vives?', /Mérida, Venezuela \| \+58|Luis vive en Mérida/],
    ['Where are you based?', /Mérida, Venezuela \| \+58|Luis lives in Mérida/]),
  ...topic('linkedin',
    ['¿Cuál es tu LinkedIn?', /linkedin\.com\/in\//],
    ['What is your LinkedIn?', /linkedin\.com\/in\//]),
  ...topic('contact',
    ['¿Cómo te puedo escribir?', /lueduar15@gmail\.com/],
    ['How can I reach you?', /lueduar15@gmail\.com/]),
  ...topic('education',
    ['¿Qué estudiaste?', /Ingeniería en Sistemas Informáticos/],
    ['What did you study?', /Computer Systems Engineering/]),
  ...topic('english',
    ['¿Qué nivel de inglés tienes?', /Inglés: Intermedio/],
    ['What is your English level?', /English: Intermediate/]),
  // General statements of skills count; a single project's stack does not.
  ...topic('ai-skills',
    ['¿Qué herramientas de IA manejas?',
      /\*\*IA y Sistemas Agénticos:\*\*|Luis trabaja con agentes de IA, y los dirige|Stack principal:/],
    ['Which AI tools do you know?',
      /\*\*AI & Agentic Systems:\*\*|Luis works agent-first, and he leads|Core stack:/]),
  ...topic('backend-skills',
    ['¿Qué bases de datos conoces?', /\*\*Backend y Datos:\*\*|Stack principal:/],
    ['Which databases have you worked with?', /\*\*Backend & Data:\*\*|Core stack:/]),
  ...topic('cronix-what',
    ['¿Qué es Cronix?', /SaaS multi-tenant para negocios con citas|Fundó y opera Cronix/],
    ['What is Cronix?', /Multi-tenant SaaS for appointment-based businesses|Founded and operates Cronix/]),
  // Any chunk that explains a concrete control against invented data.
  ...topic('invented-data',
    ['¿Cómo evitas que el agente invente datos?',
      /6 capas de control|Evitó que el asistente inventara respuestas|el código decide cada dato|el código es dueño de los datos|cada dato lleva la cita de su fuente|en lugar de improvisar|Técnicas anti-alucinación de Luis/],
    ['How do you stop the agent from making things up?',
      /6 layers of control|making up answers by keeping the model out|code decides every fact|code owns the facts|every value carries the quote|instead of improvising|anti-hallucination techniques: how he/]),
  ...topic('cronix-payments',
    ['¿Qué métodos de pago integraste en Cronix?', /Integró 4 métodos de pago/],
    ['Which payment methods did you integrate in Cronix?', /Integrated 4 payment methods/]),
  ...topic('voice-agent',
    ['¿Hiciste algún agente de voz?',
      /agentes? de voz|agentes de WhatsApp y voz|agente de llamadas|agentes para WhatsApp, voz|Voice Call Agent/],
    ['Have you built a voice agent?',
      /voice agents?\b|call agent|Voice Call Agent|agents for WhatsApp, voice/i]),
  ...topic('motosmax',
    ['¿Qué hiciste para el taller de motos?',
      /Automatizó la atención al cliente|SaaS multi-tenant que cubre órdenes|ERP para Motosmax|asistente para taller de motos/],
    ['What did you build for the motorcycle workshop?',
      /Automated both customer service|Multi-tenant SaaS covering work orders|workshop system for Motosmax|motorcycle-workshop assistant/]),
  ...topic('hidrobombas-load',
    ['¿Cuántos usuarios simultáneos aguantó el sistema de mantenimiento?', /200 usuarios simultáneos/],
    ['How many concurrent users did the maintenance system handle?', /200 concurrent users/]),
  ...topic('kiura',
    ['¿Trabajaste en algo de salud o teleterapia?', /teleterapia/],
    ['Have you worked in healthcare or teletherapy?', /[Tt]eletherapy/]),
  ...topic('ibime-duration',
    ['¿Cuánto tiempo estuviste en IBIME?', /Duración: 19 meses|IBIME Connect \(01\/2025/],
    ['How long were you at IBIME?', /Duration: 19 months|IBIME Connect \(01\/2025/]),
  // Work done on it; the bare "Row-Level Security" item of the skills list does not count.
  ...topic('rls-security',
    ['¿Qué experiencia tienes con seguridad en PostgreSQL?',
      /seguridad a nivel de fila \(RLS\)|escrituras anónimas en tablas sensibles \(RLS\)|pgTAP sobre 59 políticas|RLS en 63 tablas/],
    ['What is your experience with PostgreSQL security?',
      /row-level security \(RLS\) from 0|anonymous writes on sensitive tables \(RLS\)|pgTAP over 59 isolation policies|RLS across 63 tables/]),
  ...topic('methodology',
    ['¿Cómo trabajas con agentes de IA?',
      /Luis trabaja con agentes de IA, y los dirige|Diseñó el harness de agentes|Trabaja con agentes de IA en Herdr/],
    ['How do you work with AI agents?',
      /Luis works agent-first, and he leads|Designed the AI agent harness|works agent-first in Herdr/]),
  ...topic('adaptability',
    ['¿Se adapta con facilidad a nuevas herramientas y tecnologías?', /aprendió una tecnología nueva/],
    ['Does he adapt easily to new tools and technologies?', /learned a new technology/]),
  ...topic('hackathon',
    ['¿Participaste en algún hackathon?', /Hackathon Frontier/],
    ['Have you taken part in a hackathon?', /BOG26 Hackathon/]),
];

// ─── Multi-fact questions ─────────────────────────────────────────────────────

/** Complete at 6 when every `needs` matches some chunk among the first 6. Labelled as `expected` is. */
export interface CompleteCase {
  name:  string;
  lang:  'es' | 'en';
  ask:   string;
  needs: RegExp[];
}

type FactsSide = [ask: string, needs: RegExp[]];

function facts(name: string, es: FactsSide, en: FactsSide): CompleteCase[] {
  return [
    { name, lang: 'es', ask: es[0], needs: es[1] },
    { name, lang: 'en', ask: en[0], needs: en[1] },
  ];
}

export const COMPLETE_CASES: CompleteCase[] = [
  ...facts('langgraph',
    ['¿Qué experiencia tiene Luis con LangGraph?',
      [/agente LangGraph con estado|grafo de estado en LangGraph/,
        /FastAPI \+ LangGraph|Motosmax Cordialidad usa LangGraph/,
        /LangGraph \+ RAG|varios grafos de LangGraph/]],
    ["What is Luis's experience with LangGraph?",
      [/stateful LangGraph agent|state graph in LangGraph/i,
        /FastAPI \+ LangGraph|Motosmax Cordialidad he uses LangGraph/,
        /LangGraph \+ RAG|several LangGraph graphs/]]),
  ...facts('stack',
    ['¿Cuál es tu stack tecnológico?',
      [/Orquestación Multi-Agente, LangGraph/, /TypeScript, Node\.js, NestJS, Python/, /\*\*Backend y Datos:\*\*/]],
    ['What is your tech stack?',
      [/Multi-Agent Orchestration, LangGraph/, /TypeScript, Node\.js, NestJS, Python/, /\*\*Backend (and|&) Data:\*\*/]]),
  ...facts('rag',
    ['¿Qué experiencia tiene con RAG?',
      [/embeddings Gemini de 768|usa RAG con embeddings en pgvector/,
        /RAG persistido en pgvector|RAG sobre el historial real/]],
    ['What RAG experience does he have?',
      [/768-dimension|uses RAG with embeddings in pgvector/i,
        /RAG persisted on pgvector|RAG over the real history/i]]),
  ...facts('clients',
    ['¿Qué proyectos hizo para clientes?',
      [/### Motosmax|Motosmax Cordialidad/, /### CMMS Hidrobombas|Hidrobombas/]],
    ['What projects has he built for clients?',
      [/### Motosmax|Motosmax Cordialidad/, /### CMMS Hidrobombas|Hidrobombas/]]),
  ...facts('evals',
    ['¿Cómo evalúa la calidad de sus agentes de IA?',
      [/DeepEval y golden|golden conversations, DeepEval y/, /dataset golden/,
        /evals contra la decisión|Complexity mide con evals/]],
    ['How does he evaluate the quality of his AI agents?',
      [/DeepEval evals and golden|golden conversations, DeepEval and/, /golden dataset/i,
        /evals against|Complexity he measures with evals/i]]),
  ...facts('hallucination',
    ['¿Cómo evita que la IA invente datos?',
      [/6 capas de control|Confirmation gate de dos turnos/,
        /modelo fuera del (flujo de decisión|camino crítico)/i,
        /dos modelos deben coincidir|acuerdo entre dos modelos/]],
    ['How does he prevent AI hallucinations?',
      [/6 (control )?layers|six layers|Two-turn confirmation gate/i,
        /model out of the (decision|critical path)/i,
        /two models must agree|agreement between two models/i]]),
  ...facts('security',
    ['¿Qué problemas de seguridad encontró y resolvió?',
      [/13 funciones de base de datos/, /escalada de privilegios/]],
    ['What security problems has he found and fixed?', [/13 database functions/, /privilege escalation/i]]),
  ...facts('legacy',
    ['¿Qué experiencia tiene Luis con sistemas legacy?',
      [/[Aa]uditó (el backend )?al llegar/, /sistema (legacy|antiguo) \(HTML\/CSS\)/]],
    ['What experience does Luis have with legacy systems?',
      [/[Aa]udited (it on arrival|the backend (on arrival|when he joined))/, /legacy HTML\/CSS system/]]),
  ...facts('audits',
    ['¿Qué auditorías ha hecho Luis?',
      [/[Aa]uditó (el backend )?al llegar|auditó el backend/, /[Aa]uditó su propia seguridad/]],
    ['What audits has Luis done?',
      [/[Aa]udited (it on arrival|the backend)/, /[Aa]udited his own security/]]),
  ...facts('load',
    ['¿Hizo pruebas de carga?', [/200 usuarios simultáneos/, /398\.000/]],
    ['Has he done load testing?', [/200 (concurrent|simultaneous) users/i, /398[,.]000|398k/i]]),
  ...facts('python',
    ['¿Qué construyó con Python?', [/Python 3\.12, FastAPI, Deepgram/, /Python \(FastAPI \+ LangGraph/]],
    ['What has he built with Python?',
      [/Python 3\.12, FastAPI, Deepgram/, /Python (microservice )?\(FastAPI \+ LangGraph/]]),
  ...facts('voice',
    ['¿Qué agentes de voz construyó?', [/Pipecat 1\.14/, /agentes de WhatsApp y voz/]],
    ['What voice agents has he built?', [/Pipecat 1\.14/, /WhatsApp and voice agents/i]]),
];
