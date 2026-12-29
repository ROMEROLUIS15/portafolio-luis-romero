import {
  buildSystemPrompt,
  callLlmWithFallback,
  cleanAnswerText,
  CRITERIA_SOURCE,
  FALLBACK,
  GroqRateLimitError,
  GROQ_MODELS,
  InvalidLlmResponseError,
  parseJsonObject,
  withContact,
  type ChatAnswer,
  type ChunkResult,
  type JsonSchemaResponseFormat,
  type Lang,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
  OPENROUTER_MODELS,
  STRUCTURED_CHAIN_DEADLINE_MS,
  STRUCTURED_MIN_ATTEMPT_MS,
  SYSTEM_CLOCK,
  splitSentences,
  type DiscardedReply,
} from './lib.ts';
import { checkStatements, uncheckedAnswer, withoutOpener } from './claim-check.ts';
import type { Evidence } from './decision.ts';
import { gradeSources } from './grader.ts';
import { generateJudgementAnswer } from './judgement-answer.ts';

const RULES: Record<Lang, string> = {
  en: `For project metrics, prefer an explicit total when the data provides one. Never add counts unless the evidence establishes that they do not overlap. Supported approximations are valid unless the visitor asks for an exact figure.
Return only a JSON object with status, needsContact, answer, and sourceIds. Set needsContact to true when the visitor asks whether Luis is available, looking for work or can be hired, or how to contact him; otherwise set it to false. For a supported answer, set status to "answered", put the visitor-facing text in answer, and put only the exact chunk IDs that support that text in sourceIds. If the facts cover only part of the question, answer with that and say which detail you do not have. Write every sentence so that it is understood on its own: it names its subject and its project, and does not lean on the one before ("also", "these techniques"). Only when no fact is related to the question, set status to "abstained", answer to "", and sourceIds to [].`,
  es: `Para las métricas de los proyectos, preferí un total explícito cuando los datos lo indiquen. No sumes cifras salvo que la evidencia establezca que no se superponen. Las aproximaciones respaldadas son válidas salvo que el visitante pida una cifra exacta.
Devolvé únicamente un objeto JSON con status, needsContact, answer y sourceIds. Poné needsContact en true cuando el visitante pregunte si Luis está disponible, si busca trabajo, si se lo puede contratar o cómo contactarlo; en cualquier otro caso, en false. Para una respuesta respaldada, usá status "answered", poné el texto para el visitante en answer y únicamente los IDs exactos de los fragmentos que lo respaldan en sourceIds. Si los datos cubren solo una parte de la pregunta, respondé con eso y aclará qué detalle no tenés. Escribí cada frase de modo que se entienda sola: nombra su sujeto y su proyecto, y no se apoya en la anterior ("además", "estas técnicas"). Solo cuando ningún dato se relacione con la pregunta, usá status "abstained", answer "" y sourceIds [].`,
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

export type { Evidence };

/** needsContact: the details are still to be appended, so that the check never reads them. */
type DraftAnswer = ChatAnswer & { needsContact?: true };

/**
 * gpt-oss sometimes writes the citations and then repeats the key with an empty
 * list, which JSON.parse keeps. Returns the last list that is not empty. Quotes
 * inside the answer text are escaped, so it never matches there.
 */
function repeatedSourceIds(raw: string): unknown[] {
  const lists = [...raw.matchAll(/(?<!\\)"sourceIds"\s*:\s*(\[[^\]]*\])/g)];
  return lists.map(([, list]) => JSON.parse(list) as unknown[]).findLast(list => list.length) ?? [];
}

function parseAnswer(
  raw: string, sourceById: ReadonlyMap<string, string>, lang: Lang, onCited?: (ids: string[]) => void,
): DraftAnswer {
  const value = parseJsonObject(raw);
  const { status, needsContact, answer, sourceIds } = value;
  if ((status !== 'answered' && status !== 'abstained') || typeof answer !== 'string'
    || Object.keys(value).some(key => key !== 'status' && key !== 'needsContact' && key !== 'answer' && key !== 'sourceIds')) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  if (!Array.isArray(sourceIds)) throw new InvalidLlmResponseError('invalid_evidence', 'missing_source_ids');
  if (status !== 'answered') return { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0 };

  const text = cleanAnswerText(answer);
  if (!text) throw new InvalidLlmResponseError('invalid_output', 'empty_answer');
  if (EXPLICIT_REFUSALS.some(pattern => pattern.test(text))) {
    throw new InvalidLlmResponseError('invalid_output', 'refusal_text');
  }
  const cited = new Set<string>();
  const sources = new Set<string>();
  for (const id of sourceIds.length ? sourceIds : repeatedSourceIds(raw)) {
    const source = typeof id === 'string' ? sourceById.get(id) : undefined;
    if (!source) throw new InvalidLlmResponseError('invalid_evidence', 'unknown_source_id');
    cited.add(id);
    sources.add(source);
  }
  if (!cited.size) throw new InvalidLlmResponseError('invalid_evidence', 'no_citation');
  onCited?.([...cited]);
  return { outcome: 'answered', answer: text, sources: [...sources], citedCount: cited.size,
    ...(needsContact === true ? { needsContact } : {}) };
}

const EVIDENCE: Record<Lang, string> = {
  es: 'Un revisor marcó estas oraciones de la información de arriba como las que responden la pregunta. Básate primero en ellas, con sus cifras, y no digas que falta un dato que está en ellas:',
  en: 'A reviewer marked these sentences of the information above as the ones that answer the question. Rely on them first, with their figures, and do not say that a detail is missing when it is in them:',
};

export async function generateStructuredChatAnswer(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: {
    providers: LlmProvider[];
    fetchImpl?: typeof fetch;
    observeAttempt?: (event: LlmAttempt) => void;
    clock?: LlmClock;
    chainMs?: number;
    /** The sentences that answer: among whole chunks the model could miss the one with the figure. */
    evidence?: string[];
    /** The chunks an accepted answer cites. */
    observeCited?: (cited: ChunkResult[]) => void;
  },
): Promise<DraftAnswer> {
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
        required: ['status', 'needsContact', 'answer', 'sourceIds'],
        properties: {
          status: { type: 'string', enum: ['answered', 'abstained'] },
          needsContact: { type: 'boolean' },
          answer: { type: 'string' },
          sourceIds: { type: 'array', items: { type: 'string', enum: [...sourceById.keys()] } },
        },
      },
    },
  };
  const { evidence = [], observeCited, ...calls } = opts;
  const chunkById = new Map([...sourceById.keys()].map((id, i) => [id, chunks[i]]));
  const onCited = (ids: string[]) => {
    try {
      observeCited?.(ids.map(id => chunkById.get(id)!));
    } catch {
      // An observer never changes the answer.
    }
  };
  const system = [buildSystemPrompt(promptChunks, lang, message), RULES[lang],
    ...evidence.length ? [`${EVIDENCE[lang]}\n${evidence.map(sentence => `- ${sentence}`).join('\n')}`] : []];
  return await callLlmWithFallback(system.join('\n\n'), message, {
    ...calls,
    protocol: { responseFormat, observeAttempt: opts.observeAttempt,
      decode: raw => parseAnswer(raw, sourceById, lang, onCited) },
  });
}

/**
 * A whole answer, sentence by sentence, against every chunk it was written from. Null when nothing
 * in it is supported, and 'unchecked' when there was no check.
 */
async function checkDraft(
  message: string, draft: string, chunks: ChunkResult[], lang: Lang, opts: Parameters<typeof checkStatements>[4],
): Promise<{ answer: string } | 'unchecked' | null> {
  const sentences = splitSentences(draft, lang);
  const kept = await checkStatements(message, sentences.map(sentence => sentence.trim()), chunks, chunks, opts);
  if (!kept) return 'unchecked';
  if (!kept.some(result => result && result.kind !== 'missing')) return null;
  if (!kept.every(Boolean)) return { answer: withoutOpener(kept.flatMap(result => result?.text ?? []).join(' ')) };
  // Put back with their own spacing, so an untouched draft comes out as it was written.
  const answer = sentences.map((sentence, i) => {
    const result = kept[i];
    return sentence.replace(sentence.trim(), () => result!.text);
  }).join('').trim();
  return { answer };
}

/**
 * Answers one question. The grader decides first whether any source answers it: with none, the
 * fixed "no" is sent and nothing is written. Only the approved sources reach the writer and the
 * check that compares its text with them.
 * `verified` is false when a step did not run: such a reply must not be cached.
 */
export async function answerQuestion(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: {
    providers: LlmProvider[];
    fetchImpl?: typeof fetch;
    clock?: LlmClock;
    observeAttempt?: (event: LlmAttempt) => void;
    observe?: (found: Evidence) => void;
  },
): Promise<ChatAnswer & { verified: boolean }> {
  const { providers, fetchImpl, clock = SYSTEM_CLOCK, observeAttempt } = opts;
  const note = (found: Evidence) => {
    try {
      opts.observe?.(found);
    } catch {
      // An observer never changes the answer.
    }
  };
  const startedAt = clock.now();
  const remaining = () => STRUCTURED_CHAIN_DEADLINE_MS - (clock.now() - startedAt);
  const calls = { providers, fetchImpl, clock, observeAttempt,
    observeDiscarded: (discarded: DiscardedReply) => note({ discarded }) };
  const fallback = { outcome: 'abstained' as const, answer: FALLBACK[lang], sources: [], citedCount: 0, verified: true };

  let graded: Awaited<ReturnType<typeof gradeSources>>;
  try {
    graded = await gradeSources(message, chunks, { ...calls, chainMs: remaining() });
  } catch (err) {
    // Fails closed: without a grade nothing is written. A rate limit keeps its own reply.
    note({ failed: 'grader' });
    if (err instanceof GroqRateLimitError) throw err;
    note({ stage: 'grader' });
    return uncheckedAnswer(lang);
  }
  const { approved, evidence, asksJudgement } = graded;
  note({ approved, grade: graded.grade });
  if (!approved.length || remaining() < STRUCTURED_MIN_ATTEMPT_MS) {
    note({ stage: 'grader' });
    return approved.length ? uncheckedAnswer(lang) : fallback;
  }

  // A criterion says what he would do. Told as a fact it became an event that never happened, so
  // only the judgement answer, which names it as a criterion, reads one.
  const facts = approved.filter(chunk => chunk.source !== CRITERIA_SOURCE);
  if (facts.length < approved.length && (asksJudgement || !facts.length)) {
    return await generateJudgementAnswer(message, approved, lang, { ...calls, remaining, graded: chunks, observe: note });
  }

  const draft = await generateStructuredChatAnswer(message, facts, lang, {
    ...calls, evidence, chainMs: remaining(), observeAttempt: attempt => observeAttempt?.({ ...attempt, step: 'answer' }),
    observeCited: cited => note({ cited }),
  });
  if (draft.outcome !== 'answered') {
    note({ stage: 'writer' });
    return fallback;
  }
  const { needsContact, ...answered } = draft;
  note({ stage: 'check', draft: draft.answer, ...(needsContact && { needsContact }) });
  const checked = await checkDraft(message, draft.answer, facts, lang,
    { ...calls, chainMs: remaining(), graded: chunks, observe: note });
  if (checked === 'unchecked') return uncheckedAnswer(lang);
  if (!checked) return fallback;
  return { ...answered, verified: true, answer: needsContact ? withContact(checked.answer, lang) : checked.answer };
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
    costUsd, retryAfterClass, retryAfterRange, step, diagnosticId } = input;
  if (!(provider === 'groq' && GROQ_MODELS.some(id => id === model))
    && !(provider === 'openrouter' && OPENROUTER_MODELS.some(id => id === model))) return;
  try {
    write(JSON.stringify({ event: 'chat_model_attempt', provider, upstream, model, outcome, reason, httpStatus,
      latencyMs, promptTokens, completionTokens, costUsd, retryAfterClass, retryAfterRange, step, diagnosticId }));
  } catch {
    // Console failures must not affect model fallback.
  }
}
