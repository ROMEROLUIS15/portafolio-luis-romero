import {
  addClosestChunks,
  buildSystemPrompt,
  callLlmWithFallback,
  cleanAnswerText,
  CRITERIA_SOURCE,
  FALLBACK,
  GROQ_MODELS,
  InvalidLlmResponseError,
  largeModelProviders,
  OFF_TOPIC_MESSAGE,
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
} from './lib.ts';
import { checkStatements, joinStatements, uncheckedAnswer } from './claim-check.ts';
import { generateJudgementAnswer } from './judgement-answer.ts';

const RULES: Record<Lang, string> = {
  en: `For project metrics, prefer an explicit total when the data provides one. Never add counts unless the evidence establishes that they do not overlap. Supported approximations are valid unless the visitor asks for an exact figure.
Return only a JSON object with status, needsContact, answer, and sourceIds. Set needsContact to true when the visitor asks whether Luis is available, looking for work or can be hired, or how to contact him; otherwise set it to false. For a supported answer, set status to "answered", put the visitor-facing text in answer, and put only the exact chunk IDs that support that text in sourceIds. If the facts cover only part of the question, answer with that and say which detail you do not have. Write every sentence so that it is understood on its own: it names its subject and its project, and does not lean on the one before ("also", "these techniques"). Only when no fact is related to the question, set status to "abstained", answer to "", and sourceIds to [].`,
  es: `Para las métricas de los proyectos, preferí un total explícito cuando los datos lo indiquen. No sumes cifras salvo que la evidencia establezca que no se superponen. Las aproximaciones respaldadas son válidas salvo que el visitante pida una cifra exacta.
Devolvé únicamente un objeto JSON con status, needsContact, answer y sourceIds. Poné needsContact en true cuando el visitante pregunte si Luis está disponible, si busca trabajo, si se lo puede contratar o cómo contactarlo; en cualquier otro caso, en false. Para una respuesta respaldada, usá status "answered", poné el texto para el visitante en answer y únicamente los IDs exactos de los fragmentos que lo respaldan en sourceIds. Si los datos cubren solo una parte de la pregunta, respondé con eso y aclará qué detalle no tenés. Escribí cada frase de modo que se entienda sola: nombra su sujeto y su proyecto, y no se apoya en la anterior ("además", "estas técnicas"). Solo cuando ningún dato se relacione con la pregunta, usá status "abstained", answer "" y sourceIds [].`,
};

// Only for the retry. plainQuestion comes first in the reply: restating the question is what frees
// the answer from its literal wording. aboutLuis picks the message when there is no answer: without
// it, a question about his salary was told that it is not about him.
const SECOND_LOOK_RULE: Record<Lang, string> = {
  en: `A first reading found no answer because it took the question literally. Now write first, in plainQuestion, what the visitor wants to know about Luis as a short and direct question in the third person: drop the imaginary situation, the example, the figures of speech and what it takes for granted, and if it asks about several things keep the one the facts cover. For example, "if your grandmother asked what you do on a Monday, what would you tell her?" becomes "What does Luis do in his job?". Next set aboutLuis: it says who the question is about, not whether you can answer it. True for anything about Luis as a person or a professional (salary, conditions, opinions, personal life, how he would react to a situation, a technology he may know) or about this chat, also when it speaks to him as "you": "what do you think of...?" and "do you like...?" ask for Luis's opinion and tastes, not the assistant's; false only for general knowledge or a task for a general assistant. If in doubt, true. Then answer plainQuestion, not the original wording: start with what the facts state, and leave what is missing for a short last sentence. A related real fact is welcome only if it helps whoever asked this. Without inventing anything or confirming what is not stated: tell what he did in the past tense, and never present as a habit or a procedure of his what the facts tell about one case. Use "unrelated" (answer "" and sourceIds []) only when aboutLuis is false, and "abstained" (answer "" and sourceIds []) only when no fact, however worded, answers plainQuestion or a real part of it: different wording is not a reason to abstain.`,
  es: `Una primera lectura no encontró respuesta porque tomó la pregunta al pie de la letra. Ahora escribí primero, en plainQuestion, qué quiere saber el visitante sobre Luis como una pregunta corta y directa en tercera persona: quitá la situación imaginaria, el ejemplo, las frases hechas y lo que da por hecho, y si pregunta por varias cosas quedate con la que los datos cubren. Por ejemplo, "si tu abuela te preguntara qué hacés un lunes, ¿qué le dirías?" pasa a ser "¿Qué hace Luis en su trabajo?". A continuación completá aboutLuis: dice de quién trata la pregunta, no si podés responderla. True para todo lo que sea sobre Luis como persona o profesional (salario, condiciones, opiniones, vida personal, cómo reaccionaría ante una situación, una tecnología que quizá conozca) o sobre este chat, también cuando le habla de "tú" o de "vos": "¿qué opinas de...?" y "¿te gusta...?" preguntan por la opinión y los gustos de Luis, no del asistente; false solo para cultura general o un encargo para un asistente cualquiera. Ante la duda, true. Después respondé plainQuestion, no la redacción original: empezá por lo que los datos dicen, y dejá lo que falte para una última frase corta. Un dato real relacionado sirve solo si ayuda a quien preguntó esto. Sin inventar nada ni confirmar lo que no consta: lo que hizo contalo en pasado, y nunca presentes como costumbre o procedimiento suyo lo que los datos cuentan de un caso. Usá "unrelated" (answer "" y sourceIds []) solo cuando aboutLuis es false, y "abstained" (answer "" y sourceIds []) solo cuando ningún dato, esté como esté redactado, responde plainQuestion o una parte real de ella: una redacción distinta no es motivo para abstenerse.`,
};

const ASKS_JUDGEMENT_RULE = 'Write asksJudgement first. True when the visitor asks what Luis would do, decide, choose, prioritise, change or do differently, in a real or an imagined situation, or by which criterion he decides. False when the question asks what he did, knows, has or is, how he usually works, his weaknesses, his motivation, why to hire him, or how this chat works. When it is true, leave the rest unanswered: status "abstained", answer "" and sourceIds [].';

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

/** needsContact: the details are still to be appended, so that the check never reads them. */
type DraftAnswer = ChatAnswer & { needsContact?: true; asksJudgement?: true };

/**
 * gpt-oss sometimes writes the citations and then repeats the key with an empty
 * list, which JSON.parse keeps. Returns the last list that is not empty. Quotes
 * inside the answer text are escaped, so it never matches there.
 */
function repeatedSourceIds(raw: string): unknown[] {
  const lists = [...raw.matchAll(/(?<!\\)"sourceIds"\s*:\s*(\[[^\]]*\])/g)];
  return lists.map(([, list]) => JSON.parse(list) as unknown[]).findLast(list => list.length) ?? [];
}

function parseAnswer(raw: string, sourceById: ReadonlyMap<string, string>, lang: Lang): DraftAnswer {
  const value = parseJsonObject(raw);
  const { asksJudgement, aboutLuis, status, needsContact, answer, sourceIds } = value;
  if ((status !== 'answered' && status !== 'abstained' && status !== 'unrelated') || typeof answer !== 'string'
    || Object.keys(value).some(key => key !== 'asksJudgement' && key !== 'plainQuestion' && key !== 'aboutLuis' && key !== 'status' && key !== 'needsContact' && key !== 'answer' && key !== 'sourceIds')) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  // Another generator writes it, so whatever came with it is not read.
  if (asksJudgement === true) return { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0, asksJudgement };
  if (!Array.isArray(sourceIds)) throw new InvalidLlmResponseError('invalid_evidence', 'missing_source_ids');
  if (status !== 'answered') {
    const offTopic = status === 'unrelated' && aboutLuis === false;
    return { outcome: 'abstained', answer: (offTopic ? OFF_TOPIC_MESSAGE : FALLBACK)[lang], sources: [], citedCount: 0 };
  }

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
  return { outcome: 'answered', answer: text, sources: [...sources], citedCount: cited.size,
    ...(needsContact === true ? { needsContact } : {}) };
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
    secondLook?: boolean;
    chainMs?: number;
  },
): Promise<DraftAnswer> {
  const sourceById = new Map<string, string>();
  const promptChunks = chunks.map((chunk, index) => {
    const id = `chunk-${index + 1}`;
    sourceById.set(id, chunk.source);
    return { ...chunk, source: `${id} | ${chunk.source}` };
  });
  // The rank of a criterion does not tell a question about his judgement from one about a fact
  // (both have it 2nd to 5th), so the model that reads the question does.
  const asks = !opts.secondLook && chunks.some(chunk => chunk.source === CRITERIA_SOURCE);
  const responseFormat: JsonSchemaResponseFormat = {
    type: 'json_schema',
    json_schema: {
      name: 'portfolio_chat_answer',
      strict: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [...(asks ? ['asksJudgement'] : []), ...(opts.secondLook ? ['plainQuestion', 'aboutLuis'] : []), 'status', 'needsContact', 'answer', 'sourceIds'],
        properties: {
          ...(asks ? { asksJudgement: { type: 'boolean' } } : {}),
          ...(opts.secondLook ? { plainQuestion: { type: 'string' }, aboutLuis: { type: 'boolean' } } : {}),
          status: { type: 'string', enum: ['answered', 'abstained', ...(opts.secondLook ? ['unrelated'] : [])] },
          needsContact: { type: 'boolean' },
          answer: { type: 'string' },
          sourceIds: { type: 'array', items: { type: 'string', enum: [...sourceById.keys()] } },
        },
      },
    },
  };
  const rules = [RULES[lang], ...(opts.secondLook ? [SECOND_LOOK_RULE[lang]] : []), ...(asks ? [ASKS_JUDGEMENT_RULE] : [])].join('\n');
  return await callLlmWithFallback(`${buildSystemPrompt(promptChunks, lang, message)}\n\n${rules}`, message, {
    ...opts,
    protocol: { responseFormat, observeAttempt: opts.observeAttempt, decode: raw => parseAnswer(raw, sourceById, lang) },
  });
}

/**
 * On an abstention only, reads again with the closest chunks by meaning added.
 * Both looks share one chain deadline, which the widget's 20 s timeout relies on.
 * Also returns the chunks it read, which the answer is checked against.
 */
export async function answerWithSecondLook(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: Parameters<typeof generateStructuredChatAnswer>[3] & { closest: () => Promise<ChunkResult[]> },
): Promise<{ answer: DraftAnswer; chunks: ChunkResult[] }> {
  const { closest, ...generation } = opts;
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const startedAt = clock.now();
  const remaining = () => STRUCTURED_CHAIN_DEADLINE_MS - (clock.now() - startedAt);
  const first = await generateStructuredChatAnswer(message, chunks, lang, generation);
  if (first.asksJudgement || first.outcome !== 'abstained' || remaining() < STRUCTURED_MIN_ATTEMPT_MS) return { answer: first, chunks };

  // The rule alone can still recover an answer from the original chunks, if the search fails.
  const all = await addClosestChunks(chunks, closest);
  const chainMs = remaining();
  if (chainMs < STRUCTURED_MIN_ATTEMPT_MS) return { answer: first, chunks: all };
  try {
    return { chunks: all, answer: await generateStructuredChatAnswer(message, all, lang,
      { ...generation, providers: largeModelProviders(opts.providers), secondLook: true, chainMs }) };
  } catch {
    // The abstention is a valid answer: a failed retry never becomes a busy message or an error.
    return { answer: first, chunks: all };
  }
}

/** Splits a text into sentences that joined give the text back. */
function splitSentences(text: string, lang: Lang): string[] {
  const sentences: string[] = [];
  for (const { segment } of new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(text)) {
    // A blank line is a segment of its own: it stays with the sentence before it.
    if (sentences.length && !segment.trim()) sentences[sentences.length - 1] += segment;
    else sentences.push(segment);
  }
  return sentences;
}

/**
 * A whole answer, sentence by sentence, against every chunk it was written from. Null when nothing
 * in it is supported. The draft comes back, unverified, when there was no check.
 */
async function checkDraft(
  message: string, draft: string, chunks: ChunkResult[], lang: Lang, opts: Parameters<typeof checkStatements>[4],
): Promise<{ answer: string } | 'unchecked' | null> {
  const { clock = SYSTEM_CLOCK } = opts;
  const endsAt = clock.now() + opts.chainMs;
  const sentences = splitSentences(draft, lang);
  const kept = await checkStatements(message, sentences.map(sentence => sentence.trim()), chunks, chunks, opts);
  if (!kept) return 'unchecked';
  if (!kept.some(result => result && result.kind !== 'missing')) return null;
  if (!kept.every(Boolean)) {
    const chainMs = endsAt - clock.now();
    return { answer: await joinStatements(message, kept.flatMap(result => result?.text ?? []), chunks, { ...opts, chainMs }) };
  }
  // Put back with their own spacing, so an untouched draft comes out as it was written.
  const answer = sentences.map((sentence, i) => {
    const result = kept[i];
    return sentence.replace(sentence.trim(), () => result!.text);
  }).join('').trim();
  return { answer };
}

/**
 * Answers one question. A criterion ranked first goes straight to the judgement generator; with one
 * lower down, the live generator says whether the question asks for his judgement. Whatever is
 * written about Luis is compared with its sources before it is sent.
 * `verified` is false when that comparison did not run: such an answer must not be cached.
 */
export async function answerQuestion(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: Parameters<typeof answerWithSecondLook>[3],
): Promise<ChatAnswer & { verified: boolean }> {
  const { providers, fetchImpl, clock = SYSTEM_CLOCK, observeAttempt, closest } = opts;
  const startedAt = clock.now();
  const remaining = () => STRUCTURED_CHAIN_DEADLINE_MS - (clock.now() - startedAt);
  const calls = { providers, fetchImpl, clock, observeAttempt };
  if (chunks[0]?.source === CRITERIA_SOURCE) {
    return await generateJudgementAnswer(message, chunks, lang, { ...calls, remaining, closest });
  }

  const { answer: draft, chunks: read } = await answerWithSecondLook(message, chunks, lang, {
    ...opts, observeAttempt: attempt => observeAttempt?.({ ...attempt, step: 'answer' }),
  });
  if (draft.outcome === 'answered') {
    const { needsContact, ...answered } = draft;
    const checked = await checkDraft(message, draft.answer, read, lang, { ...calls, chainMs: remaining() });
    if (checked === 'unchecked') return uncheckedAnswer(lang);
    if (!checked) return { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0, verified: true };
    return { ...answered, verified: true, answer: needsContact ? withContact(checked.answer, lang) : checked.answer };
  }
  // About Luis and still unanswered: one more writer reads every chunk, and may find nothing that helps.
  if (draft.answer === FALLBACK[lang] && remaining() >= STRUCTURED_MIN_ATTEMPT_MS) {
    try {
      return await generateJudgementAnswer(message, read, lang,
        { ...calls, remaining, ...(draft.asksJudgement ? { closest } : {}) });
    } catch {
      // The abstention is still a valid answer.
    }
  }
  return { outcome: 'abstained', answer: draft.answer, sources: [], citedCount: 0, verified: true };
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
