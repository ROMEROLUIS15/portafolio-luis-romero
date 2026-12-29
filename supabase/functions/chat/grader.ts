// Decides, before anything is written, which sources answer the question. The model reads each
// one and picks the numbers of the sentences that answer; the code approves a source only if one
// of those numbers is a sentence of it.

import {
  callLlmWithFallback,
  CHAT_SOURCE,
  chunkText,
  CRITERIA_SOURCE,
  GROQ_REASONING_EFFORT,
  InvalidLlmResponseError,
  largeModelProviders,
  parseJsonObject,
  splitSentences,
  STRUCTURED_MIN_ATTEMPT_MS,
  SYSTEM_CLOCK,
  type ChunkResult,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
} from './lib.ts';

// The measured prompt (80 answerable and 30 unanswerable questions), plus what routes the question.
const PROMPT = `You grade SOURCES before an assistant answers a visitor's QUESTION about Luis Romero. "You" in the question is Luis.
In asks, say in one short sentence what the visitor wants to know about Luis, without greetings or praise. If there are several things, name them all.
In asksJudgement, set true when the visitor asks what Luis would do, decide, choose, prioritise, change or do differently, in a real or an imagined situation, or by which criterion he decides. Set false when the question asks what he did, knows, has or is, how he usually works, his weaknesses, his motivation, why to hire him, or how this chat works.
In aboutThisChat, set true only when the visitor asks how this very chat, the assistant or RAG of his portfolio, works, was built or behaves. An agent, a chatbot or a search of another project is not this chat.
Every sentence of a source has a number. For each source, read all its sentences and fill:
- closest: in a few words, the closest thing it says to what was asked, with its figure if there is one.
- evidence: the numbers of the sentences, 4 at most, that whoever asked would accept as an answer to what they asked, or to one of the things they asked. Empty if there is none.
The wording may differ, and so may the term: p50 is a median, a rise from one figure to another is an improvement. A feeling, a superlative or a setting of the question ("the most", "today", "from home") need not be in the source, and a request for an example accepts any real case of that kind. A sentence that denies what the question takes for granted also answers it.
A sentence is no evidence when it only shares the topic, the project or a word; when it gives another figure, event, person, reason or comparison than the one asked; or when it tells a tool or technique of his that does not say what the question wants to know.
Return only JSON.`;

// The effort of any answer, with room for every source: the usual limit cut some replies.
const REASONING = { effort: GROQ_REASONING_EFFORT, maxTokens: 2048 };

/** What the grader said, per chunk in the order it read them. For the log only. */
export interface Grade {
  asks: string;
  asksJudgement: boolean;
  aboutThisChat: boolean;
  sources: Array<{ chunk: ChunkResult; closest: string; evidence: number[] }>;
}

interface SourceGrade {
  closest: string;
  evidence: number[];
}

interface Sentence {
  number: number;
  text: string;
}

const STRING = { type: 'string' };
const BOOLEAN = { type: 'boolean' };
const object = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const GRADE = object({ closest: STRING, evidence: { type: 'array', items: { type: 'integer' } } });

/** One required field per source, so none can be skipped, and asked after what routes the question. */
const schemaFor = (ids: string[]) => object({
  asks: STRING,
  asksJudgement: BOOLEAN,
  aboutThisChat: BOOLEAN,
  ...Object.fromEntries(ids.map(id => [id, GRADE])),
});

/** The sentences of every source, numbered in one running count. */
function numberSentences(chunks: ChunkResult[]): Sentence[][] {
  let number = 0;
  // The same text the writer and the check read. The prompt was measured splitting with 'es'.
  return chunks.map(chunk => chunkText(chunk).split('\n')
    .flatMap(line => splitSentences(line, 'es').map(sentence => sentence.trim()))
    .filter(text => /[\p{L}\p{N}]/u.test(text))
    .map(text => ({ number: ++number, text })));
}

/** `sources` come back with the sentences of each that the model cited, and no others. */
function decode(raw: string, sources: Sentence[][]) {
  const reply = parseJsonObject(raw);
  const { asks, asksJudgement, aboutThisChat } = reply;
  const grades = sources.map((_, i) => reply[`s${i + 1}`] as SourceGrade | undefined);
  if (typeof asks !== 'string' || typeof asksJudgement !== 'boolean' || typeof aboutThisChat !== 'boolean'
    || !grades.every(grade => typeof grade?.closest === 'string' && Array.isArray(grade.evidence)
      && grade.evidence.every(number => Number.isInteger(number)))) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  const cited = sources.map((sentences, i) => sentences.filter(({ number }) => grades[i]!.evidence.includes(number)));
  return { outcome: cited.some(sentences => sentences.length) ? 'answered' as const : 'abstained' as const,
    asks, asksJudgement, aboutThisChat, cited,
    said: grades.map(grade => ({ closest: grade!.closest, evidence: grade!.evidence })) };
}

/**
 * The chunks that answer the question and the best ranked one, in the order given, and as `evidence`
 * the sentences of fact that answer it. One retry, then the error: without a
 * grade nothing may be written.
 */
export async function gradeSources(
  question: string,
  chunks: ChunkResult[],
  opts: {
    providers: LlmProvider[];
    fetchImpl?: typeof fetch;
    clock?: LlmClock;
    observeAttempt?: (event: LlmAttempt) => void;
    /** What is left of the question's deadline. */
    chainMs: number;
  },
): Promise<{ approved: ChunkResult[]; evidence: string[]; asksJudgement: boolean; grade: Grade }> {
  const { clock = SYSTEM_CLOCK } = opts;
  const endsAt = clock.now() + opts.chainMs;
  const sources = numberSentences(chunks);
  const listed = sources.map((sentences, i) =>
    `SOURCE s${i + 1}\n${sentences.map(({ number, text }) => `[${number}] ${text}`).join('\n')}`);
  const system = `${PROMPT}\n\nSOURCES\n${listed.join('\n\n')}`;
  const schema = schemaFor(sources.map((_, i) => `s${i + 1}`));
  const ask = () => callLlmWithFallback(system, `QUESTION\n${question}`, {
    ...opts,
    chainMs: endsAt - clock.now(),
    providers: largeModelProviders(opts.providers),
    reasoning: REASONING,
    protocol: {
      responseFormat: { type: 'json_schema', json_schema: { name: 'source_grades', strict: true, schema } },
      observeAttempt: attempt => opts.observeAttempt?.({ ...attempt, step: 'grade' }),
      decode: raw => decode(raw, sources),
    },
  });
  const { cited, asks, asksJudgement, aboutThisChat, said } = await ask().catch(error => {
    if (endsAt - clock.now() < STRUCTURED_MIN_ATTEMPT_MS) throw error;
    return ask();
  });
  const evidence: string[] = [];
  const approved = chunks.flatMap((chunk, i) => {
    if (!cited[i].length) return [];
    if (!aboutThisChat || chunk.source.endsWith(CHAT_SOURCE)) {
      if (chunk.source !== CRITERIA_SOURCE) evidence.push(...cited[i].map(({ text }) => text));
      return [chunk];
    }
    // What another project does is no answer about this chat: only what names it is handed on.
    const named = cited[i].filter(({ text }) => /\bchat/i.test(text));
    evidence.push(...named.map(({ text }) => text));
    return named.length ? [{ ...chunk, content: named.map(({ text }) => text).join('\n') }] : [];
  });
  // Once there is evidence, the best ranked chunk goes too: the grader can miss the exact figure in it.
  // Not a criterion: it would change who answers.
  const [best] = chunks;
  if (approved.length && !cited[0].length && best.source !== CRITERIA_SOURCE
    && (!aboutThisChat || best.source.endsWith(CHAT_SOURCE))) approved.unshift(best);
  const grade = { asks, asksJudgement, aboutThisChat,
    sources: chunks.map((chunk, i) => ({ chunk, ...said[i] })) };
  return { approved, evidence, asksJudgement, grade };
}
