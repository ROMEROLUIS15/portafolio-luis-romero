// The whole decision of one question, for chat_logs.decision: the reply, what the grader said, what
// was written and what the check did with each statement. It holds texts, so it goes to that column
// only: never to the console or to Langfuse. Pure, like lib.ts.

import type { Reading } from './claim-check.ts';
import type { Grade } from './grader.ts';
import type { Draft } from './judgement-answer.ts';
import type { ChunkResult, DiscardedReply, RerankAttempt, RewriteAttempt } from './lib.ts';
import { documentFingerprint } from './retrieval-trace.ts';

/** What the steps that write an answer report about it. */
export interface Steps {
  grade?: Grade;
  /** The answer to a question of fact, before the check. */
  draft?: string;
  /** The writer asked for his contact details to be added. */
  needsContact?: true;
  /** The parts of a judgement answer, as written. */
  judgement?: Draft;
  /** A step that gave no usable reply. */
  failed?: 'grader' | 'check' | 'second_check';
}

/** What a reply was built from, and the step that decided it. For the log only. */
export interface Evidence extends Steps {
  stage?: 'grader' | 'writer' | 'check';
  approved?: ChunkResult[];
  cited?: ChunkResult[];
  /** One reading of the answer by the check. */
  reading?: Reading;
  discarded?: DiscardedReply;
}

export interface Decision extends Steps {
  reply: string;
  /** One per reading of the answer: it may be read twice. */
  checks?: Reading[];
  /** Replies of the models that were not used, as they came. */
  discarded?: DiscardedReply[];
  rewrite?: RewriteAttempt[];
  rerank?: RerankAttempt[];
}

/** The same value the database can find again in corpus_versions and in the retrieval trace. */
const reference = async ({ source, content }: ChunkResult) => ({ source, hash: await documentFingerprint(content) });

/** The stored form: chunks by fingerprint, and no character that would make jsonb refuse the row. */
export async function buildDecision({ grade, checks, ...rest }: Decision): Promise<unknown> {
  const stored = {
    ...rest,
    ...(grade && { grade: { ...grade, sources: await Promise.all(grade.sources.map(
      async ({ chunk, ...said }) => ({ ...await reference(chunk), ...said }))) } }),
    ...(checks && { checks: await Promise.all(checks.map(
      async ({ sources, statements }) => ({ sources: await Promise.all(sources.map(reference)), statements }))) }),
  };
  // Postgres takes neither NUL nor half of a surrogate pair.
  return JSON.parse(JSON.stringify(stored, (_, value) =>
    typeof value === 'string' ? value.replaceAll('\0', '').toWellFormed() : value));
}
