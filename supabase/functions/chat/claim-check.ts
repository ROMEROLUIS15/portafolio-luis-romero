// Compares what a model wrote about Luis with the sources it was given, and rewrites the smallest
// piece that says more than they do. Rewriting keeps an answer that rejecting it would lose.

import {
  callLlmWithFallback,
  CHAT_SOURCE,
  chunkText,
  cleanAnswerText,
  InvalidLlmResponseError,
  largeModelProviders,
  parseJsonObject,
  type ChunkResult,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
} from './lib.ts';

// Low effort judged 21 of 24 labelled claims right, medium all 24.
const REASONING = { effort: 'medium', maxTokens: 3000 };

// Both checks compare the same way; they differ only in what they are given and return.
const COMPARE = 'who, project or company, cause and its strength ("helped to" is not "caused"), reason or benefit given, scope (one case is not a habit, "each turn" is not "each request"), whether it happened or is only what he would do or expects ("would be" is not "was"), level, result and figures. Equivalent wording, summaries and saying that a detail is not available are fine. So is applying a criterion of Luis to the situation asked, as long as no technique, tool, reason or guarantee is added.';

const CHECK_PARTS = `You correct statements about Luis so that each one says only what its own sources state. The visitor reads them joined, as one answer.
For each statement, write first in evidence what its sources state about it, close to their words and with who did what to what. Then compare every detail of the statement with that evidence: ${COMPARE}
In added, name the details its sources do not state, or leave it empty.
In text, copy the statement unchanged when added is empty. Otherwise write it again with the smallest change that removes those details or restores what the source says: same language, natural, nothing new. Leave text empty when nothing in it is supported, or when it only repeats an earlier statement.
Return only JSON.`;

const CHECK_ANSWER = `You correct an answer about Luis Romero so that it says only what the SOURCES state. The visitor reads the result.
Go sentence by sentence, in order, and return every sentence.
For each sentence, write first in evidence the ids of the sources that state it and the project or company each one speaks about. A source without a project speaks about Luis in general, and one marked as this chat speaks only about this portfolio chat. A detail of one project told as part of another is not supported. Then compare every detail of the sentence with those sources only: ${COMPARE}
In added, name the details those sources do not state, or leave it empty. If the answer says that he is available for work or gives contact details, leave that as it is.
In text, copy the sentence unchanged when added is empty. Otherwise write it again with the smallest change that removes those details, or restores what the source says with the project it belongs to: same language, natural, nothing new. Leave text empty when nothing in it is supported or it repeats another sentence. The visitor cannot see the sources: never mention them.
Return only JSON.`;

interface CheckOptions {
  providers: LlmProvider[];
  fetchImpl?: typeof fetch;
  clock?: LlmClock;
  observeAttempt?: (event: LlmAttempt) => void;
  /** What is left of the question's deadline. */
  chainMs: number;
}

/** Rejects when no model gave a readable reply in time. */
async function check<T>(
  prompt: string, input: string, name: string, properties: Record<string, unknown>,
  read: (reply: Record<string, unknown>) => T | undefined, opts: CheckOptions,
): Promise<T> {
  const { value } = await callLlmWithFallback(prompt, input, {
    ...opts,
    providers: largeModelProviders(opts.providers),
    reasoning: REASONING,
    protocol: {
      responseFormat: { type: 'json_schema', json_schema: { name, strict: true, schema: {
        type: 'object', additionalProperties: false, required: Object.keys(properties), properties } } },
      observeAttempt: attempt => opts.observeAttempt?.({ ...attempt, step: 'check' }),
      decode: raw => {
        const value = read(parseJsonObject(raw));
        if (value === undefined) throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
        return { outcome: 'answered' as const, value };
      },
    },
  });
  return value;
}

/**
 * Each statement goes with its own sources only. Returns the text to show for each one, empty or
 * undefined when the check kept nothing of it, or null when there was no check.
 */
export async function checkParts(
  parts: Array<{ type: string; text: string; sources: string[] }>,
  opts: CheckOptions,
): Promise<Array<string | undefined> | null> {
  const input = parts
    .map((part, i) => `STATEMENT ${i} (${part.type}): ${part.text}\nITS SOURCES:\n${part.sources.join('\n---\n')}`)
    .join('\n\n=====\n\n');
  const text = { type: 'string' };
  try {
    const results = await check(CHECK_PARTS, input, 'parts_check', {
      results: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['statement', 'evidence', 'added', 'text'],
        properties: { statement: { type: 'integer' }, evidence: text, added: text, text } } },
    }, reply => Array.isArray(reply.results) && reply.results.every(result =>
      typeof result?.added === 'string' && typeof result.text === 'string')
      ? reply.results as Array<{ statement: number; added: string; text: string }> : undefined, opts);
    return parts.map((part, i) => {
      const result = results.find(entry => entry.statement === i);
      return result && (result.added || !result.text.trim() ? cleanAnswerText(result.text) : part.text);
    });
  } catch {
    return null;
  }
}

/**
 * A whole answer, sentence by sentence, against every chunk it was written from. Naming the project
 * of each source is what catches a detail told as part of another one. The draft comes back,
 * unverified, when it cannot be corrected.
 */
export async function checkAnswer(
  question: string, answer: string, chunks: ChunkResult[], opts: CheckOptions,
): Promise<{ answer: string; verified: boolean }> {
  const sources = chunks
    .map((chunk, i) => `[${i + 1}]${chunk.source.endsWith(CHAT_SOURCE) ? ' (this chat)' : ''}\n${chunkText(chunk)}`)
    .join('\n\n---\n\n');
  const text = { type: 'string' };
  try {
    const sentences = await check(
      `${CHECK_ANSWER}\n\nSOURCES\n${sources}`, `QUESTION\n${question}\n\nANSWER\n${answer}`, 'answer_check', {
        sentences: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['evidence', 'added', 'text'], properties: { evidence: text, added: text, text } } },
      }, reply => Array.isArray(reply.sentences) && reply.sentences.every(sentence =>
        typeof sentence?.added === 'string' && typeof sentence.text === 'string')
        ? reply.sentences as Array<{ added: string; text: string }> : undefined, opts);
    if (sentences.every(({ added, text }) => !added && text)) return { answer, verified: true };
    const corrected = cleanAnswerText(sentences.map(({ text }) => text.trim()).filter(Boolean).join(' '));
    return corrected ? { answer: corrected, verified: true } : { answer, verified: false };
  } catch {
    return { answer, verified: false };
  }
}
