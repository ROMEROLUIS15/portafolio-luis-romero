import {
  buildSystemPrompt,
  stripChunkIds,
  callLlmWithFallback,
  FALLBACK,
  GROQ_MODELS,
  InvalidLlmResponseError,
  OFF_TOPIC_MESSAGE,
  stripMarkdown,
  stripMetaPrefix,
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

const RULES: Record<Lang, string> = {
  en: `For project metrics, prefer an explicit total when the data provides one. Never add counts unless the evidence establishes that they do not overlap. Supported approximations are valid unless the visitor asks for an exact figure.
Return only a JSON object with status, needsContact, answer, and sourceIds. Set needsContact to true when the visitor asks whether Luis is available, looking for work or can be hired, or how to contact him; otherwise set it to false. For a supported answer, set status to "answered", put the visitor-facing text in answer, and put only the exact chunk IDs that support that text in sourceIds. If the facts cover only part of the question, or something close to it, answer with that and say which detail you do not have. Only when no fact is related to the question, set status to "abstained", answer to "", and sourceIds to [].`,
  es: `Para las métricas de los proyectos, preferí un total explícito cuando los datos lo indiquen. No sumes cifras salvo que la evidencia establezca que no se superponen. Las aproximaciones respaldadas son válidas salvo que el visitante pida una cifra exacta.
Devolvé únicamente un objeto JSON con status, needsContact, answer y sourceIds. Poné needsContact en true cuando el visitante pregunte si Luis está disponible, si busca trabajo, si se lo puede contratar o cómo contactarlo; en cualquier otro caso, en false. Para una respuesta respaldada, usá status "answered", poné el texto para el visitante en answer y únicamente los IDs exactos de los fragmentos que lo respaldan en sourceIds. Si los datos cubren solo una parte de la pregunta, o algo cercano, respondé con eso y aclará qué detalle no tenés. Solo cuando ningún dato se relacione con la pregunta, usá status "abstained", answer "" y sourceIds [].`,
};

// Only for the retry. Asked again whether to abstain, the model repeated it for questions the facts
// cover, so this reading drops that status. plainQuestion comes first in the reply: restating the
// question is what frees the answer from its literal wording. aboutLuis picks the message when there
// is no answer: without it, a question about his salary was told that it is not about him.
const SECOND_LOOK_RULE: Record<Lang, string> = {
  en: `A first reading found no answer because it took the question literally. Now write first, in plainQuestion, what the visitor wants to know about Luis as a short and direct question in the third person: drop the imaginary situation, the example, the figures of speech and what it takes for granted, and if it asks about several things keep the one the facts cover. For example, "if your grandmother asked what you do on a Monday, what would you tell her?" becomes "What does Luis do in his job?". Next set aboutLuis: it says who the question is about, not whether you can answer it. True for anything about Luis as a person or a professional (salary, conditions, opinions, personal life, how he would react to a situation, a technology he may know) or about this chat, also when it speaks to him as "you": "what do you think of...?" and "do you like...?" ask for Luis's opinion and tastes, not the assistant's; false only for general knowledge or a task for a general assistant. If in doubt, true. Then answer plainQuestion, not the original wording: start with what the facts state, tell the most similar real case if there is one, and leave what is missing for a short last sentence. Never answer only that you do not have the detail: if what was asked is not there, tell the closest thing that is. Without inventing anything or confirming what is not stated: tell what he did in the past tense, and never present as a habit or a procedure of his what the facts tell about one case. In this reading "abstained" is not a valid status: use "answered", or "unrelated" (answer "" and sourceIds []) only when aboutLuis is false, or when it is true and no fact comes even close to what was asked.`,
  es: `Una primera lectura no encontró respuesta porque tomó la pregunta al pie de la letra. Ahora escribí primero, en plainQuestion, qué quiere saber el visitante sobre Luis como una pregunta corta y directa en tercera persona: quitá la situación imaginaria, el ejemplo, las frases hechas y lo que da por hecho, y si pregunta por varias cosas quedate con la que los datos cubren. Por ejemplo, "si tu abuela te preguntara qué hacés un lunes, ¿qué le dirías?" pasa a ser "¿Qué hace Luis en su trabajo?". A continuación completá aboutLuis: dice de quién trata la pregunta, no si podés responderla. True para todo lo que sea sobre Luis como persona o profesional (salario, condiciones, opiniones, vida personal, cómo reaccionaría ante una situación, una tecnología que quizá conozca) o sobre este chat, también cuando le habla de "tú" o de "vos": "¿qué opinas de...?" y "¿te gusta...?" preguntan por la opinión y los gustos de Luis, no del asistente; false solo para cultura general o un encargo para un asistente cualquiera. Ante la duda, true. Después respondé plainQuestion, no la redacción original: empezá por lo que los datos dicen, contá el caso real más parecido si lo hay, y dejá lo que falte para una última frase corta. Nunca respondas solo que no tenés el detalle: si lo que piden no está, contá lo más cercano que sí esté. Sin inventar nada ni confirmar lo que no consta: lo que hizo contalo en pasado, y nunca presentes como costumbre o procedimiento suyo lo que los datos cuentan de un caso. En esta lectura "abstained" no es un status válido: usá "answered", o "unrelated" (answer "" y sourceIds []) solo cuando aboutLuis es false, o cuando es true y ningún dato se acerca siquiera a lo que piden.`,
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

const CONTACT: Record<Lang, { both: string; email: string; whatsapp: string }> = {
  en: {
    both:     'You can write to him at lueduar15@gmail.com or on WhatsApp at +58 424 709 2980.',
    email:    'You can also write to him at lueduar15@gmail.com.',
    whatsapp: 'You can also write to him on WhatsApp at +58 424 709 2980.',
  },
  es: {
    both:     'Puedes escribirle a lueduar15@gmail.com o por WhatsApp al +58 424 709 2980.',
    email:    'También puedes escribirle a lueduar15@gmail.com.',
    whatsapp: 'También puedes escribirle por WhatsApp al +58 424 709 2980.',
  },
};

/**
 * Adds the contact details an answer about hiring left out. The model decides
 * when they apply (needsContact); asked in the prompt to write them itself, it
 * omitted them in 19 of 28 answers measured on 2026-12-23.
 */
function withContact(text: string, lang: Lang): string {
  const hasEmail = text.toLowerCase().includes('lueduar15@gmail.com');
  const hasPhone = text.replace(/\D/g, '').includes('4247092980');
  if (hasEmail && hasPhone) return text;
  const line = CONTACT[lang][hasEmail ? 'whatsapp' : hasPhone ? 'email' : 'both'];
  return `${text}${/[.!?]$/.test(text) ? '' : '.'} ${line}`;
}

interface StructuredChatAnswer {
  outcome: 'answered' | 'abstained';
  answer: string;
  sources: string[];
  citedCount: number;
}

/**
 * gpt-oss sometimes writes the citations and then repeats the key with an empty
 * list, which JSON.parse keeps. Returns the last list that is not empty. Quotes
 * inside the answer text are escaped, so it never matches there.
 */
function repeatedSourceIds(raw: string): unknown[] {
  const lists = [...raw.matchAll(/(?<!\\)"sourceIds"\s*:\s*(\[[^\]]*\])/g)];
  return lists.map(([, list]) => JSON.parse(list) as unknown[]).findLast(list => list.length) ?? [];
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
  const { aboutLuis, status, needsContact, answer, sourceIds } = value as Record<string, unknown>;
  if ((status !== 'answered' && status !== 'abstained' && status !== 'unrelated') || typeof answer !== 'string'
    || Object.keys(value).some(key => key !== 'plainQuestion' && key !== 'aboutLuis' && key !== 'status' && key !== 'needsContact' && key !== 'answer' && key !== 'sourceIds')) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  if (!Array.isArray(sourceIds)) throw new InvalidLlmResponseError('invalid_evidence', 'missing_source_ids');
  if (status !== 'answered') {
    const offTopic = status === 'unrelated' && aboutLuis === false;
    return { outcome: 'abstained', answer: (offTopic ? OFF_TOPIC_MESSAGE : FALLBACK)[lang], sources: [], citedCount: 0 };
  }

  const text = stripChunkIds(stripMarkdown(stripMetaPrefix(answer))).trim();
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
  return { outcome: 'answered', answer: needsContact === true ? withContact(text, lang) : text, sources: [...sources], citedCount: cited.size };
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
        required: [...(opts.secondLook ? ['plainQuestion', 'aboutLuis'] : []), 'status', 'needsContact', 'answer', 'sourceIds'],
        properties: {
          ...(opts.secondLook ? { plainQuestion: { type: 'string' }, aboutLuis: { type: 'boolean' } } : {}),
          status: { type: 'string', enum: ['answered', opts.secondLook ? 'unrelated' : 'abstained'] },
          needsContact: { type: 'boolean' },
          answer: { type: 'string' },
          sourceIds: { type: 'array', items: { type: 'string', enum: [...sourceById.keys()] } },
        },
      },
    },
  };
  const rules = opts.secondLook ? `${RULES[lang]}\n${SECOND_LOOK_RULE[lang]}` : RULES[lang];
  return await callLlmWithFallback(`${buildSystemPrompt(promptChunks, lang, message)}\n\n${rules}`, message, {
    ...opts,
    protocol: { responseFormat, observeAttempt: opts.observeAttempt, decode: raw => parseAnswer(raw, sourceById, lang) },
  });
}

// Pushed to answer, the small backup model made up a procedure from one project's facts.
const secondLookProviders = (providers: LlmProvider[]): LlmProvider[] =>
  providers.map(provider => ({ ...provider, models: provider.models.filter(model => model !== GROQ_MODELS[1]) }))
    .filter(provider => provider.models.length);

/**
 * On an abstention only, reads again with the closest chunks by meaning added.
 * Both looks share one chain deadline, which the widget's 20 s timeout relies on.
 */
export async function answerWithSecondLook(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: Parameters<typeof generateStructuredChatAnswer>[3] & { closest: () => Promise<ChunkResult[]> },
): Promise<StructuredChatAnswer> {
  const { closest, ...generation } = opts;
  const clock = opts.clock ?? SYSTEM_CLOCK;
  const startedAt = clock.now();
  const remaining = () => STRUCTURED_CHAIN_DEADLINE_MS - (clock.now() - startedAt);
  const first = await generateStructuredChatAnswer(message, chunks, lang, generation);
  if (first.outcome !== 'abstained' || remaining() < STRUCTURED_MIN_ATTEMPT_MS) return first;

  let added: ChunkResult[] = [];
  try {
    const known = new Set(chunks.map(chunk => chunk.content));
    added = (await closest()).filter(chunk => !known.has(chunk.content));
  } catch {
    // The rule alone can still recover an answer from the original chunks.
  }
  const chainMs = remaining();
  if (chainMs < STRUCTURED_MIN_ATTEMPT_MS) return first;
  try {
    return await generateStructuredChatAnswer(message, [...chunks, ...added], lang,
      { ...generation, providers: secondLookProviders(opts.providers), secondLook: true, chainMs });
  } catch {
    // The abstention is a valid answer: a failed retry never becomes a busy message or an error.
    return first;
  }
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
