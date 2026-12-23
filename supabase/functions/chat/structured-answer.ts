import {
  buildSystemPrompt,
  callLlmWithFallback,
  FALLBACK,
  GROQ_MODELS,
  InvalidLlmResponseError,
  stripMarkdown,
  stripMetaPrefix,
  type ChunkResult,
  type JsonSchemaResponseFormat,
  type Lang,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
  OPENROUTER_MODELS,
} from './lib.ts';

const RULES: Record<Lang, string> = {
  en: `For project metrics, prefer an explicit total when the data provides one. Never add counts unless the evidence establishes that they do not overlap. Supported approximations are valid unless the visitor asks for an exact figure.
Return only a JSON object with status, answer, and sourceIds. For a supported answer, set status to "answered", put the visitor-facing text in answer, and put only the exact chunk IDs that support that text in sourceIds. If you cannot answer from the available facts, set status to "abstained", answer to "", and sourceIds to [].`,
  es: `Para las métricas de los proyectos, preferí un total explícito cuando los datos lo indiquen. No sumes cifras salvo que la evidencia establezca que no se superponen. Las aproximaciones respaldadas son válidas salvo que el visitante pida una cifra exacta.
Devolvé únicamente un objeto JSON con status, answer y sourceIds. Para una respuesta respaldada, usá status "answered", poné el texto para el visitante en answer y únicamente los IDs exactos de los fragmentos que lo respaldan en sourceIds. Si no podés responder con los datos disponibles, usá status "abstained", answer "" y sourceIds [].`,
};

const EXPLICIT_REFUSALS = [
  /^(?:No dispongo de ese dato|I don['’]t have that detail on hand)(?:[.!?]|$)/i,
  /^(?:No tengo (?:ese detalle(?: a la mano)?|esa información|suficiente (?:información|contexto)(?: para responder(?: a)?(?: eso)?)?))(?:[.!?](?:\s|$)|$)/i,
  /^(?:No cuento con (?:esa información|ese dato|suficiente (?:información|contexto)(?: para responder(?: a)?(?: eso)?)?))(?:[.!?](?:\s|$)|$)/i,
  /^(?:Solo puedo ayudar con información sobre Luis(?: Romero)?(?: y su trabajo)?|Solo hablo sobre Luis(?: Romero)?)(?:[.,!?](?:\s|$)|$)/i,
  /^I don['’]t have (?:that information|enough (?:information|context)(?: to answer (?:that|this))?)(?:[.!?](?:\s|$)|$)/i,
  /^I (?:can only|only) (?:help|talk|answer)(?: with| about)? (?:information about )?Luis(?: Romero)?(?: and his work)?(?:[.,!?](?:\s|$)|$)/i,
  /^I (?:cannot|can['’]t) answer(?: (?:that|this))?(?: from (?:the )?available (?:facts|information))?(?:[.!?]|$)/i,
  /^No puedo responder(?: (?:a )?(?:eso|(?:esta|esa) pregunta))?(?: con (?:los (?:datos|hechos) disponibles|la información disponible))?(?:[.!?]|$)/i,
];

/**
 * Unwraps an outer markdown JSON code fence (common on models that do not
 * enforce a schema) without accepting surrounding free-form prose.
 */
export function unwrapJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  return match ? match[1].trim() : trimmed;
}

interface StructuredChatAnswer {
  outcome: 'answered' | 'abstained';
  answer: string;
  sources: string[];
  citedCount: number;
}

function parseAnswer(raw: string, sourceById: ReadonlyMap<string, string>, lang: Lang): StructuredChatAnswer {
  let value: unknown;
  try {
    value = JSON.parse(unwrapJsonFence(raw));
  } catch {
    throw new InvalidLlmResponseError('invalid_output', 'invalid_json');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  const { status, answer, sourceIds } = value as Record<string, unknown>;
  if ((status !== 'answered' && status !== 'abstained') || typeof answer !== 'string'
    || Object.keys(value).some(key => key !== 'status' && key !== 'answer' && key !== 'sourceIds')) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  if (!Array.isArray(sourceIds)) throw new InvalidLlmResponseError('invalid_evidence', 'missing_source_ids');
  if (status === 'abstained') return { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0 };

  const text = stripMarkdown(stripMetaPrefix(answer)).trim();
  if (!text) throw new InvalidLlmResponseError('invalid_output', 'empty_answer');
  if (EXPLICIT_REFUSALS.some(pattern => pattern.test(text))) {
    throw new InvalidLlmResponseError('invalid_output', 'refusal_text');
  }
  const cited = new Set<string>();
  const sources = new Set<string>();
  for (const id of sourceIds) {
    const source = typeof id === 'string' ? sourceById.get(id) : undefined;
    if (!source) throw new InvalidLlmResponseError('invalid_evidence', 'unknown_source_id');
    cited.add(id);
    sources.add(source);
  }
  if (!cited.size) throw new InvalidLlmResponseError('invalid_evidence', 'no_citation');
  return { outcome: 'answered', answer: text, sources: [...sources], citedCount: cited.size };
}

export async function generateStructuredChatAnswer(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: {
    providers: LlmProvider[];
    fetchImpl?: typeof fetch;
    observeAttempt?: (event: LlmAttempt) => void;
    clock?: LlmClock;
  },
): Promise<StructuredChatAnswer> {
  const sourceById = new Map<string, string>();
  const promptChunks = chunks.map((chunk, index) => {
    const id = `chunk-${index + 1}`;
    sourceById.set(id, chunk.source);
    return { ...chunk, source: `${id} | ${chunk.source}` };
  });
  const responseFormat: JsonSchemaResponseFormat = {
    type: 'json_schema',
    json_schema: {
      name: 'portfolio_chat_answer',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'answer', 'sourceIds'],
        properties: {
          status: { type: 'string', enum: ['answered', 'abstained'] },
          answer: { type: 'string' },
          sourceIds: { type: 'array', items: { type: 'string', enum: [...sourceById.keys()] } },
        },
      },
    },
  };
  return await callLlmWithFallback(`${buildSystemPrompt(promptChunks, lang)}\n\n${RULES[lang]}`, message, {
    ...opts,
    protocol: { responseFormat, observeAttempt: opts.observeAttempt, decode: raw => parseAnswer(raw, sourceById, lang) },
  });
}

interface ChatTelemetry {
  route: 'cache' | 'retrieval' | 'generation';
  outcome: 'cache_hit' | 'no_evidence' | 'retrieval_error' | 'answered' | 'abstained'
    | 'invalid_output' | 'invalid_evidence' | 'rate_limited' | 'provider_error';
  cache: 'hit' | 'miss';
  retrievedCount: number;
  citedCount: number | null;
  elapsedMs: number;
  diagnosticId?: string;
  retryDecision?: 'offered' | 'suppressed_unusable_hint' | 'suppressed_incomplete_chain' | 'not_needed' | 'not_eligible';
  retryAfterSeconds?: number;
}

export function emitChatTelemetry(input: ChatTelemetry, write: (line: string) => void = console.info): void {
  const { route, outcome, cache, retrievedCount, citedCount, elapsedMs, diagnosticId,
    retryDecision, retryAfterSeconds } = input;
  try {
    write(JSON.stringify({ event: 'chat_response', route, outcome, cache, retrievedCount, citedCount, elapsedMs,
      diagnosticId, retryDecision, retryAfterSeconds }));
  } catch {
    // Console failures must not affect a response.
  }
}

export function emitChatModelAttempt(
  input: LlmAttempt & { diagnosticId?: string },
  write: (line: string) => void = console.info,
): void {
  const { provider, upstream, model, outcome, reason, httpStatus, latencyMs, promptTokens, completionTokens,
    costUsd, retryAfterClass, retryAfterRange, diagnosticId } = input;
  if (!(provider === 'groq' && GROQ_MODELS.some(id => id === model))
    && !(provider === 'openrouter' && OPENROUTER_MODELS.some(id => id === model))) return;
  try {
    write(JSON.stringify({ event: 'chat_model_attempt', provider, upstream, model, outcome, reason, httpStatus,
      latencyMs, promptTokens, completionTokens, costUsd, retryAfterClass, retryAfterRange, diagnosticId }));
  } catch {
    // Console failures must not affect model fallback.
  }
}
