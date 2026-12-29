// Compares what a model wrote about Luis with the sources it was given, and rewrites the smallest
// piece that says more than they do. Rewriting keeps an answer that rejecting it would lose.
// Nothing is sent without this check.
// The model shows its evidence as quotes, and the code decides what that evidence lets through.

import {
  BUSY_MESSAGE,
  callLlmWithFallback,
  CHAT_SOURCE,
  chunkText,
  cleanAnswerText,
  InvalidLlmResponseError,
  largeModelProviders,
  namesProject,
  normalizeMessage,
  parseJsonObject,
  STRUCTURED_MIN_ATTEMPT_MS,
  SYSTEM_CLOCK,
  projectOf,
  type ChunkResult,
  type Lang,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
} from './lib.ts';

// Low effort judged 21 of 24 labelled claims right, medium all 24.
const REASONING = { effort: 'medium', maxTokens: 4000 };

const COMPARE = 'who, project or company, cause and its strength ("helped to" is not "caused"), reason or benefit given, comparison ("better than", "compared with" something that the sources do not compare it with), scope (one case is not a habit, "each turn" is not "each request"), whether it happened or is only what he would do or expects ("would be" is not "was"), level, result and figures. Equivalent wording, summaries and saying that a detail is not available are fine. So is applying a criterion of Luis to the situation asked, as long as no technique, tool, reason or guarantee is added. But a thing he built or did once does not state what he would do: "he would use it", "he would then fix it" need a source that tells it as his criterion or his way of acting.';

// What the model shows about each statement before correcting it.
const EVIDENCE = 'first copy in quotes the words of the sources that state it: one quote for each detail or item of a list it tells, each of 3 to 12 words in a row. source is the number of the source, quote is copied from it word for word, never translated or rephrased, and owner is whose fact those words are: the name of the project or company, "this chat" for this portfolio chat, or "Luis" when they speak of him or his criterion in general. A source may name several projects: each line belongs to the one it names. Leave quotes empty when nothing states it. In about, write whose fact the statement tells it as, with the same names. Set kind to "missing" only when it says that a detail is not available and tells nothing else: if it also describes something, it is a "claim". Set it to "contact" when it is about his availability or contact details, and "claim" otherwise. Set helps to true when whoever asked this QUESTION would accept it as an answer to it, or to a real part of it, even if the QUESTION is worded in another way. Set it to false when it only shares the subject or the project, when it answers a different question, or when it repeats an earlier statement.';

// Nothing is copied back when nothing changes: the reply has to fit in the token budget.
const CHECK = `You correct statements about Luis so that each one says only what the SOURCES state. The visitor reads them joined, as one answer to the QUESTION. Return a result for every statement.
For each statement, ${EVIDENCE} A source without a project speaks about Luis in general, and one marked as this chat speaks only about this portfolio chat. A detail of one project told as part of another is not supported. Then compare every detail of the statement with what you quoted and its source: ${COMPARE}
In added, name the details those sources do not state, or leave it empty. That he is available for work, and his contact details, stay as they are.
Leave text empty when added is empty. Otherwise write the statement again in text with the smallest change that removes those details, or restores what the source says with the project it belongs to: same language, natural, nothing new; empty when nothing of it is left. In comparedWith, name what the statement, as it stays, says that his work is better, faster or more precise than, when that is something outside his work (a product, a company, the usual way of doing it). Leave it empty otherwise, also for a before and after of his own work.
The visitor cannot see the sources: never mention them.
Return only JSON.`;

const KINDS = ['claim', 'missing', 'contact'] as const;

interface Verdict {
  quotes: Array<{ source: number; quote: string; owner: string }>;
  about: string;
  kind: (typeof KINDS)[number];
  helps: boolean;
  added: string;
  text: string;
  comparedWith: string;
}

/** What survives of a statement. A "missing" one is never an answer by itself. */
export interface Kept {
  kind: Verdict['kind'];
  text: string;
  /** The chunks where its quotes were found. */
  quoted: ChunkResult[];
}

/** The rule that dropped a statement. */
export type DropRule = 'no_text' | 'not_helpful' | 'no_quote' | 'wrong_owner' | 'figure' | 'name' | 'comparison'
  | 'project' | 'no_verdict';

/** What one reading said of one statement, and what the code decided. */
export interface Judged extends Partial<Omit<Verdict, 'text'>> {
  statement: string;
  /** As it stays, or would have stayed. */
  text?: string;
  kept: boolean;
  rule?: DropRule;
}

/** One reading of the answer. The sources are numbered in its quotes from 1. */
export interface Reading {
  sources: ChunkResult[];
  statements: Judged[];
}

const STRING = { type: 'string' };
// In this order: the model writes the evidence before it judges the text.
const VERDICT = {
  quotes: { type: 'array', items: { type: 'object', additionalProperties: false,
    required: ['source', 'quote', 'owner'], properties: { source: { type: 'integer' }, quote: STRING, owner: STRING } } },
  about: STRING,
  kind: { type: 'string', enum: KINDS },
  helps: { type: 'boolean' },
  added: STRING,
  text: STRING,
  comparedWith: STRING,
};

function isVerdict(value: unknown): boolean {
  const verdict = value as Verdict | null;
  return Array.isArray(verdict?.quotes)
    && verdict.quotes.every(entry => Number.isInteger(entry?.source) && typeof entry.quote === 'string'
      && typeof entry.owner === 'string') && typeof verdict.about === 'string'
    && KINDS.includes(verdict.kind) && typeof verdict.helps === 'boolean'
    && typeof verdict.added === 'string' && typeof verdict.text === 'string'
    && typeof verdict.comparedWith === 'string';
}

/** The figures of a text, written one way: without thousands separators and with a decimal point. */
export function figures(text: string): string[] {
  const plain = text.replace(/(?<=\d)[.,\u00a0\u202f ](?=\d{3}(?!\d))/g, '');
  return (plain.match(/\d+(?:[.,]\d+)?/g) ?? []).map(figure => figure.replace(',', '.'));
}

/** A chunk as the check reads it, with the same text its quotes are looked up in. */
function asSource(chunk: ChunkResult) {
  return { chunk, text: chunkText(chunk), project: projectOf(chunk), chat: chunk.source.endsWith(CHAT_SOURCE) };
}
type Source = ReturnType<typeof asSource>;

const listed = (sources: Source[]) =>
  sources.map(({ text, chat }, i) => `[${i + 1}]${chat ? ' (this chat)' : ''}\n${text}`).join('\n\n---\n\n');

/** The projects any of these chunks is about: the names an answer could move a detail to. */
const projectsOf = (chunks: ChunkResult[]) => [...new Set(chunks.flatMap(chunk => projectOf(chunk) ?? []))];

/** True when the quote is in the source: word for word or, if long, nearly so. */
function isQuoted(quote: string, source: string, projects: string[]): boolean {
  const words = normalizeMessage(quote).split(' ').filter(Boolean);
  const all = normalizeMessage(source).split(' ');
  // One or two words are in almost any source, unless they are the figure or the name at stake.
  if (words.length < 3 && !/^[\d.,% ]+$/.test(quote.trim())
    && !projects.some(project => normalizeMessage(project) === words.join(' '))) return false;
  if (!words.length) return false;
  if (` ${all.join(' ')} `.includes(` ${words.join(' ')} `)) return true;
  // The model joins the two ends of a passage ("critical path ... (Cronix)"), so words may be skipped
  // inside it. An invented quote still lacks its words there.
  if (words.length < 4) return false;
  const span = words.length * 4;
  return all.some((word, start) => {
    if (word !== words[0] && word !== words[1]) return false;
    const passage = all.slice(start, start + span);
    const found = words.filter(word => {
      const at = passage.indexOf(word);
      if (at >= 0) passage.splice(at, 1);
      return at >= 0;
    });
    return found.length >= words.length * 0.85;
  });
}

/** What is true of Luis in general holds anywhere; what belongs to one project holds only there. */
function sameOwner(owner: string, about: string): boolean {
  const [a, b] = [owner, about].map(name => normalizeMessage(name));
  return a === 'luis' || b === 'luis' || a.includes(b) || b.includes(a);
}

// Every source is about him, and most CV chunks never write his name.
const SUBJECT = 'Luis Romero';

/** Capitalised words that do not open a sentence. */
const namesIn = (text: string) =>
  [...text.matchAll(/(?<=[\p{L}\p{N},;:)"'] )\p{Lu}[\p{L}\p{N}]{2,}/gu)].map(([name]) => name);
const hasWord = (text: string, word: string) => ` ${normalizeMessage(text)} `.includes(` ${normalizeMessage(word)} `);

/**
 * Decides what to show of a statement, or which rule drops it. A claim needs a quote that exists and
 * belongs to whom it speaks of, and every figure and project name of its text in the quoted sources.
 * The question may give a figure, never a project: that is how a detail of one project gets told as
 * part of the one asked about. `graded` is every text the grader read for this question.
 */
function keep(
  verdict: Verdict, original: string, sources: Source[], question: string, projects: string[], graded: string[],
): { text: string; kept?: Kept; rule?: DropRule } {
  const { kind, helps, added } = verdict;
  // The chunks need not hold his contact details, so there is nothing to correct in that one.
  const text = added && kind !== 'contact' ? cleanAnswerText(verdict.text) : original;
  if (!text) return { text, rule: 'no_text' };
  // The chat is one more project: what is said of it needs a quote about it.
  const ofChat = /\b(?:chat|chatbot)\b/i.test(text);
  // Those that are really in their source, whoever they belong to.
  const quoted = verdict.quotes.flatMap(({ source, quote, owner }) => {
    const listed = sources[source - 1];
    return listed && isQuoted(quote, listed.text, projects) ? [{ listed, owner }] : [];
  });
  const found = quoted.flatMap(({ listed, owner }) =>
    sameOwner(owner, verdict.about) && (!ofChat || sameOwner(owner, 'this chat')) ? [listed] : []);
  const kept = { text, kept: { kind, text, quoted: found.map(({ chunk }) => chunk) } };
  if (kind !== 'claim') return kept;
  const drop = (rule: DropRule) => ({ text, rule });
  if (!helps) return drop('not_helpful');
  if (!found.length) return drop(quoted.length ? 'wrong_owner' : 'no_quote');
  const evidence = found.map(source => `${source.text}\n${source.project ?? ''}`).join('\n');
  const known = new Set(figures(`${evidence}\n${question}`));
  // A comparison needs a source that speaks of the other side: real figures of his do not prove it.
  const spoken = new Set(normalizeMessage(evidence).split(' '));
  const compared = normalizeMessage(verdict.comparedWith).split(' ').filter(word => word.length > 3);
  // A name that only the visitor brought ("Google") is his premise, not something the sources state.
  const read = [SUBJECT, ...graded].join('\n');
  const brought = namesIn(question).filter(name => !hasWord(read, name));
  if (!figures(text).every(figure => known.has(figure))) return drop('figure');
  if (brought.some(name => hasWord(text, name))) return drop('name');
  if (!compared.every(word => spoken.has(word))) return drop('comparison');
  if (!projects.every(project => !namesProject(text, project) || namesProject(evidence, project))) {
    return drop('project');
  }
  return kept;
}

interface CheckOptions {
  providers: LlmProvider[];
  fetchImpl?: typeof fetch;
  clock?: LlmClock;
  observeAttempt?: (event: LlmAttempt) => void;
  /** What is left of the question's deadline. */
  chainMs: number;
  /** Every chunk the grader read, approved or not. */
  graded: ChunkResult[];
  /** Each reading of the answer, and a reading that failed. */
  observe?: (found: { reading?: Reading; failed?: 'check' | 'second_check' }) => void;
}

/** For an answer that could not be checked: sent as written, one of them invented a comparison. */
export const uncheckedAnswer = (lang: Lang) =>
  ({ outcome: 'abstained' as const, answer: BUSY_MESSAGE[lang], sources: [], citedCount: 0, verified: false });

/** "Also, he ..." as first words, once what it was added to is gone. */
export const withoutOpener = (text: string) => text.replace(
  /^(?:además|también|asimismo|also|additionally|furthermore|moreover|in addition),?\s+(\p{L})/iu,
  (_, letter: string) => letter.toUpperCase());

// More at once spent the whole token limit on reasoning, and the answer went out unchecked.
const STATEMENTS_PER_CALL = 3;

/**
 * Each statement against the numbered chunks. Returns what to show of each one, undefined when
 * nothing of it is kept, or null when there was no check. `read` is every chunk of the question.
 */
export async function checkStatements(
  question: string, statements: string[], chunks: ChunkResult[], read: ChunkResult[], opts: CheckOptions,
): Promise<Array<Kept | undefined> | null> {
  const { clock = SYSTEM_CLOCK } = opts;
  const endsAt = clock.now() + opts.chainMs;
  const sources = chunks.map(asSource);
  const numbered = statements.map((text, i) => `STATEMENT ${i}: ${text}`);
  const answer = numbered.join('\n\n');
  const properties = { statement: { type: 'integer' }, ...VERDICT };
  const schema = { type: 'object', additionalProperties: false, required: ['results'], properties: {
    results: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: Object.keys(properties), properties } } } };
  /** Reads the whole answer, and returns the results of its own statements only. */
  async function review(first: number): Promise<Array<Verdict & { statement: number }>> {
    const own = numbered.slice(first, first + STATEMENTS_PER_CALL);
    const scope = own.length < numbered.length
      ? `\n\nReturn results only for ${own.map((_, i) => `STATEMENT ${first + i}`).join(', ')}.` : '';
    const { results } = await callLlmWithFallback(
      `${CHECK}\n\nSOURCES\n${listed(sources)}`, `QUESTION\n${question}\n\n${answer}${scope}`, {
        ...opts,
        chainMs: endsAt - clock.now(),
        providers: largeModelProviders(opts.providers),
        reasoning: REASONING,
        protocol: {
          responseFormat: { type: 'json_schema', json_schema: { name: 'claim_check', strict: true, schema } },
          observeAttempt: attempt => opts.observeAttempt?.({ ...attempt, step: 'check' }),
          decode: raw => {
            const { results } = parseJsonObject(raw);
            if (!Array.isArray(results) || !results.every(isVerdict)) {
              throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
            }
            return { outcome: 'answered' as const, results: results as Array<Verdict & { statement: number }> };
          },
        },
      });
    return results.filter(({ statement }) => statement >= first && statement < first + own.length);
  }
  const projects = projectsOf(read);
  /** What this reading has so far, for the log if the rest of it fails. */
  let partial: Array<Verdict & { statement: number }> = [];
  async function reviewAll() {
    const own: typeof partial = partial = [];
    const firsts = statements.flatMap((_, i) => i % STATEMENTS_PER_CALL ? [] : [i]);
    return (await Promise.all(firsts.map(first =>
      review(first).catch(error => {
        // Any failure: a rate limit at one provider hides that another gave an unreadable reply.
        if (endsAt - clock.now() < STRUCTURED_MIN_ATTEMPT_MS) throw error;
        return review(first);
      }).then(results => {
        own.push(...results);
        return results;
      })))).flat();
  }
  const graded = opts.graded.map(chunk => chunkText(chunk));
  const judgeAll = (results: Array<Verdict & { statement: number }>): Judged[] => statements.map((original, i) => {
    const verdict = results.find(entry => entry.statement === i);
    if (!verdict) return { statement: original, kept: false, rule: 'no_verdict' };
    const { text, kept, rule } = keep(verdict, original, sources, question, projects, graded);
    const { statement: _, text: _correction, ...said } = verdict;
    return { statement: original, ...said, text, kept: Boolean(kept), ...(rule && { rule }) };
  });
  const keepAll = (results: Array<Verdict & { statement: number }>) => statements.map((original, i) => {
    const verdict = results.find(entry => entry.statement === i);
    return verdict && keep(verdict, original, sources, question, projects, graded).kept;
  });
  // The grader may hand on a chunk cut to some sentences: the log names the stored one.
  const stored = chunks.map(chunk => opts.graded.find(({ id }) => id === chunk.id) ?? chunk);
  const reading = (results: Array<Verdict & { statement: number }>) => ({ sources: stored, statements: judgeAll(results) });
  /** A reading that counts: reported, then applied. */
  const apply = (results: Array<Verdict & { statement: number }>) => {
    opts.observe?.({ reading: reading(results) });
    return keepAll(results);
  };
  const failed = (step: 'check' | 'second_check') =>
    opts.observe?.({ failed: step, ...(partial.length && { reading: reading(partial) }) });
  try {
    const results = await reviewAll();
    const kept = apply(results);
    if (kept.some(result => result && result.kind !== 'missing')) return kept;
    // One reading is not enough to silence an answer that its sources do state.
    const stated = keepAll(results.map(verdict => ({ ...verdict, helps: true }))).some(result => result?.kind === 'claim');
    if (!stated || endsAt - clock.now() < STRUCTURED_MIN_ATTEMPT_MS) return kept;
    let again: typeof results;
    try {
      again = await reviewAll();
    } catch {
      failed('second_check');
      return kept;
    }
    return apply(again);
  } catch {
    failed('check');
    return null;
  }
}
