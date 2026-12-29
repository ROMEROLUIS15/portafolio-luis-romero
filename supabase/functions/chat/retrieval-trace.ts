// What the search did for one question, for chat_logs.retrieval: which candidates there were and
// who dropped each. Sources, fingerprints and figures only, never a text. Pure, like lib.ts.

import { type ChunkResult, RERANK_POOL, sha256hex } from './lib.ts';

/** Entries from the start of the search order kept in full, whether or not they reached the grader. */
const FIRST_OF_SEARCH = 6;

export interface SearchTrace {
  /** The candidates in the order the search returned them. */
  retrieved: ChunkResult[];
  /** Best first, only when re-ranked; `index` points into `retrieved`. */
  ranking?: { index: number; score: number }[];
  /** What was handed to the grader; absent when nothing reached it. */
  finalists?: ChunkResult[];
  approved?: ChunkResult[];
  cited?: ChunkResult[];
}

export interface TraceCandidate {
  source: string;
  hash: string;
  /** 1-based positions. */
  search: number;
  rerank?: number;
  score?: number;
  /** Both present only for a candidate that reached the grader. */
  approved?: boolean;
  cited?: boolean;
}

export interface RetrievalTrace {
  topScore?: number;
  candidates: TraceCandidate[];
}

/** The same value as the SQL function document_fingerprint, so a trace leads to corpus_versions. */
export async function documentFingerprint(content: string): Promise<string> {
  return (await sha256hex(content)).slice(0, 12);
}

export function codeVersion(value: unknown): string | null {
  return typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value) ? value : null;
}

export function corpusVersion(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{12}$/.test(value) ? value : null;
}

export const roundScore = (score: number) => Math.round(score * 1000) / 1000;

export async function buildRetrievalTrace(search: SearchTrace): Promise<RetrievalTrace> {
  const { retrieved, ranking, finalists = [], approved = [], cited = [] } = search;
  const ids = (chunks: ChunkResult[]) => new Set(chunks.map(c => c.id));
  const reached = ids(finalists), accepted = ids(approved), used = ids(cited);
  const ranks = new Map(ranking?.map(({ index, score }, i) => [index, { rerank: i + 1, score: roundScore(score) }]));
  const entries = retrieved.map((chunk, index) => ({ chunk, index }))
    // Every finalist and the start of the search order first, so the cap never drops them.
    .sort((a, b) => Number(reached.has(b.chunk.id) || b.index < FIRST_OF_SEARCH)
      - Number(reached.has(a.chunk.id) || a.index < FIRST_OF_SEARCH) || a.index - b.index)
    .slice(0, RERANK_POOL)
    .sort((a, b) => a.index - b.index);
  const candidates = await Promise.all(entries.map(async ({ chunk, index }): Promise<TraceCandidate> => ({
    source: chunk.source,
    hash: await documentFingerprint(chunk.content),
    search: index + 1,
    ...ranks.get(index),
    ...(reached.has(chunk.id) ? { approved: accepted.has(chunk.id), cited: used.has(chunk.id) } : {}),
  })));
  return { ...(ranking?.length ? { topScore: roundScore(ranking[0].score) } : {}), candidates };
}
