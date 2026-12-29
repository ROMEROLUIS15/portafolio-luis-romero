// Decides, before anything is written, which sources answer the question. The model reads each
// one and quotes it; the code approves a source only if that quote is really there.

import {
  callLlmWithFallback,
  CHAT_SOURCE,
  chunkText,
  InvalidLlmResponseError,
  largeModelProviders,
  parseJsonObject,
  STRUCTURED_MIN_ATTEMPT_MS,
  SYSTEM_CLOCK,
  type ChunkResult,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
} from './lib.ts';
import { isQuoted } from './claim-check.ts';

// The measured prompt (80 answerable and 30 unanswerable questions), plus what routes the question.
const PROMPT = `You grade SOURCES before an assistant answers a visitor's QUESTION about Luis Romero. "You" in the question is Luis.
In asks, say in one short sentence what the visitor wants to know about Luis, without greetings or praise. If there are several things, name them all.
In asksJudgement, set true when the visitor asks what Luis would do, decide, choose, prioritise, change or do differently, in a real or an imagined situation, or by which criterion he decides. Set false when the question asks what he did, knows, has or is, how he usually works, his weaknesses, his motivation, why to hire him, or how this chat works.
In aboutThisChat, set true only when the visitor asks how this very chat, the assistant or RAG of his portfolio, works, was built or behaves. An agent, a chatbot or a search of another project is not this chat.
Then grade every source, one by one and in order:
- quote: its passage closest to what was asked, copied word for word, 6 to 25 words in a row. Never empty: judge it in the next field.
- tells: in a few words, what question that passage answers.
- ofThisChat: true only if the passage says that it is about this portfolio chat.
- answers: true only if whoever asked would accept that passage as an answer to what they asked, or to one of the things they asked. The wording may differ, and so may the term: an equivalent technical term, a synonym, or a figure before and after for a question about how much something improved. A feeling, a superlative or a setting of the question ("the most", "today", "from home") need not be in the source, and a request for an example accepts any real case of that kind. A passage that denies what the question takes for granted also answers it.
answers is false when the passage only shares the topic, the project or a word; when it gives another figure, event, person, reason or comparison than the one asked; or when it tells a tool or technique of his that does not say what the question wants to know.
Return only JSON.`;

interface Grade {
  source: number;
  quote: string;
  tells: string;
  ofThisChat: boolean;
  answers: boolean;
}

const STRING = { type: 'string' };
const BOOLEAN = { type: 'boolean' };
const object = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
// In this order: the model says what is asked and quotes each source before it judges it.
const SCHEMA = object({
  asks: STRING,
  asksJudgement: BOOLEAN,
  aboutThisChat: BOOLEAN,
  sources: { type: 'array', items: object({ source: { type: 'integer' }, quote: STRING, tells: STRING,
    ofThisChat: BOOLEAN, answers: BOOLEAN }) },
});

function decode(raw: string) {
  const { asks, asksJudgement, aboutThisChat, sources } = parseJsonObject(raw);
  if (typeof asks !== 'string' || typeof asksJudgement !== 'boolean' || typeof aboutThisChat !== 'boolean'
    || !Array.isArray(sources)
    || !sources.every((grade: Grade) => Number.isInteger(grade?.source) && typeof grade.quote === 'string'
      && typeof grade.tells === 'string' && typeof grade.ofThisChat === 'boolean' && typeof grade.answers === 'boolean')) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  const grades = sources as Grade[];
  return { outcome: grades.some(grade => grade.answers) ? 'answered' as const : 'abstained' as const,
    asksJudgement, aboutThisChat, grades };
}

/** A quote with "..." counts by its pieces of 3 words or more, all of which must be there. */
function isInSource(quote: string, source: string): boolean {
  const pieces = quote.split(/\.{3}|…/);
  if (pieces.length === 1) return isQuoted(quote, source, []);
  const long = pieces.filter(piece => (piece.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 3);
  return long.length > 0 && long.every(piece => isQuoted(piece, source, []));
}

/**
 * The chunks that answer the question, in the order given. One retry, then the error: without a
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
): Promise<{ approved: ChunkResult[]; asksJudgement: boolean }> {
  const { clock = SYSTEM_CLOCK } = opts;
  const endsAt = clock.now() + opts.chainMs;
  // The same text the writer and the check read.
  const texts = chunks.map(chunk => chunkText(chunk));
  const system = `${PROMPT}\n\nSOURCES\n${texts.map((text, i) => `[${i + 1}]\n${text}`).join('\n\n---\n\n')}`;
  const grade = () => callLlmWithFallback(system, `QUESTION\n${question}`, {
    ...opts,
    chainMs: endsAt - clock.now(),
    providers: largeModelProviders(opts.providers),
    protocol: {
      responseFormat: { type: 'json_schema', json_schema: { name: 'source_grades', strict: true, schema: SCHEMA } },
      observeAttempt: attempt => opts.observeAttempt?.({ ...attempt, step: 'grade' }),
      decode,
    },
  });
  const { grades, asksJudgement, aboutThisChat } = await grade().catch(error => {
    if (endsAt - clock.now() < STRUCTURED_MIN_ATTEMPT_MS) throw error;
    return grade();
  });
  // What another project does is no answer about this chat, however alike the two are.
  const approved = chunks.filter((chunk, i) => grades.some(({ source, quote, ofThisChat, answers }) =>
    source === i + 1 && answers && isInSource(quote, texts[i])
    && (!aboutThisChat || ofThisChat || chunk.source.endsWith(CHAT_SOURCE))));
  return { approved, asksJudgement };
}
