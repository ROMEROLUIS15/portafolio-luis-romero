// Langfuse export: one trace per chat_logs row, sent as OTLP HTTP/JSON.
// Like lib.ts: no env reads and no module-level side effects.
// TraceInput has no field for the question, the answer, the session token or
// the message hash, and the builder reads only the fields it names.

import {
  type Lang, type LlmAttempt, type RerankAttempt, rerankWarnings, type RewriteAttempt, rewriteWarnings,
} from './lib.ts';

const LANGFUSE_TIMEOUT_MS = 3000;

export interface LangfuseConfig {
  url: string;
  authorization: string;
}

export interface Phase {
  startMs: number;
  durationMs: number;
}

/** When each step happened. A step that did not run is absent. */
export interface TraceTiming {
  startMs: number;
  rateLimit?: Phase;
  cacheLookup?: Phase;
  embedding?: Phase;
  retrieval?: Phase;
  /** Provider attempts run one after another from `startMs`. */
  rewrite?: { startMs: number; attempts: RewriteAttempt[] };
  /** As above. */
  rerank?: { startMs: number; attempts: RerankAttempt[] };
  /** Model attempts run one after another from here. */
  generationStartMs?: number;
}

export type TracedAttempt = Pick<LlmAttempt, 'provider' | 'upstream' | 'model' | 'outcome' | 'reason'
  | 'httpStatus' | 'latencyMs' | 'promptTokens' | 'completionTokens' | 'costUsd' | 'step'>;

export interface TraceInput {
  traffic: 'visitor' | 'eval';
  lang: Lang | null;
  outcome: string;
  diagnosticId: string | null;
  chunksRetrieved: number | null;
  citedCount: number | null;
  attempts: TracedAttempt[] | null;
  /** Who decided the outcome, with which code and texts, and the best re-rank score. */
  stage?: string;
  codeVersion?: string | null;
  corpusVersion?: string | null;
  topScore?: number;
  endMs: number;
  timing: TraceTiming;
}

/** Null turns the export off: a value is missing or unusable. */
export function langfuseConfig(
  values: { publicKey?: string; secretKey?: string; baseUrl?: string },
  warn: (line: string) => void = console.warn,
): LangfuseConfig | null {
  const publicKey = values.publicKey?.trim();
  const secretKey = values.secretKey?.trim();
  const baseUrl = values.baseUrl?.trim();
  if (!publicKey || !secretKey || !baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
    return {
      url: `${url.href.replace(/\/+$/, '')}/api/public/otel/v1/traces`,
      // Throws on characters a key can never have.
      authorization: `Basic ${btoa(`${publicKey}:${secretKey}`)}`,
    };
  } catch {
    // Never print the value: it may carry a credential.
    warn('[chat] langfuse export off: invalid LANGFUSE_* value');
    return null;
  }
}

const HTTP_500_OUTCOMES = ['retrieval_error', 'provider_error', 'unhandled_error'];

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);

// Every value is sent as a string; absent ones are dropped.
function attributes(values: Record<string, string | number | null | undefined>) {
  return Object.entries(values)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => ({ key, value: { stringValue: String(value) } }));
}

export function buildTracePayload(input: TraceInput) {
  const { timing, outcome, diagnosticId } = input;
  const traceId = diagnosticId?.replaceAll('-', '') ?? randomHex(16);
  const rootId = randomHex(8);
  // Langfuse filters per observation, so trace attributes go on every span.
  const common = {
    'langfuse.environment': input.traffic === 'eval' ? 'evaluation' : 'production',
    'langfuse.trace.name': 'chat',
    'langfuse.trace.metadata.traffic': input.traffic,
    'langfuse.trace.metadata.outcome': outcome,
    'langfuse.trace.metadata.lang': input.lang,
    'langfuse.trace.metadata.diagnostic_id': diagnosticId,
    'langfuse.trace.metadata.chunks_retrieved': input.chunksRetrieved,
    'langfuse.trace.metadata.cited_count': input.citedCount,
    'langfuse.trace.metadata.stage': input.stage,
    'langfuse.trace.metadata.code_version': input.codeVersion,
    'langfuse.trace.metadata.corpus_version': input.corpusVersion,
    'langfuse.trace.metadata.top_score': input.topScore,
  };
  const span = (
    name: string, startMs: number, endMs: number, own: Record<string, string | number | null | undefined> = {},
    spanId = randomHex(8),
  ) => ({
    traceId,
    spanId,
    ...(spanId === rootId ? {} : { parentSpanId: rootId }),
    name,
    kind: 1, // internal
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(endMs),
    attributes: attributes({ ...common, 'langfuse.observation.type': 'span', ...own }),
  });

  const failed = HTTP_500_OUTCOMES.includes(outcome) || outcome.startsWith('client_');
  const spans = [span('chat', timing.startMs, input.endMs, failed
    ? { 'langfuse.observation.level': 'ERROR', 'langfuse.observation.status_message': outcome } : {}, rootId)];

  if (timing.rateLimit) {
    spans.push(span('rate_limit', timing.rateLimit.startMs, timing.rateLimit.startMs + timing.rateLimit.durationMs));
  }

  const rewriteAttempts = timing.rewrite?.attempts ?? [];
  const rewriteWarned = new Set(rewriteWarnings(rewriteAttempts));
  let rewriteStart = timing.rewrite?.startMs ?? timing.startMs;
  for (const attempt of rewriteAttempts) {
    const end = rewriteStart + attempt.latencyMs;
    const warned = rewriteWarned.has(attempt);
    const { promptTokens, completionTokens, costUsd } = attempt;
    spans.push(span('rewrite', rewriteStart, end, {
      'langfuse.observation.type': 'generation',
      'langfuse.observation.level': warned ? 'WARNING' : undefined,
      'langfuse.observation.status_message': warned ? attempt.outcome : undefined,
      'langfuse.observation.model.name': attempt.model,
      'langfuse.observation.usage_details': promptTokens === undefined && completionTokens === undefined
        ? undefined : JSON.stringify({ input: promptTokens, output: completionTokens }),
      'langfuse.observation.cost_details': costUsd === undefined ? undefined : JSON.stringify({ total: costUsd }),
      'langfuse.observation.metadata.provider': attempt.provider,
      'langfuse.observation.metadata.outcome': attempt.outcome,
      'langfuse.observation.metadata.http_status': attempt.httpStatus,
    }));
    rewriteStart = end;
  }

  for (const [name, phase] of [
    ['cache_lookup', timing.cacheLookup],
    ['embedding', timing.embedding], ['retrieval', timing.retrieval],
  ] as const) {
    if (phase) spans.push(span(name, phase.startMs, phase.startMs + phase.durationMs));
  }

  const rerankAttempts = timing.rerank?.attempts ?? [];
  const warnings = new Set(rerankWarnings(rerankAttempts));
  let rerankStart = timing.rerank?.startMs ?? timing.startMs;
  for (const attempt of rerankAttempts) {
    const end = rerankStart + attempt.latencyMs;
    const warned = warnings.has(attempt);
    spans.push(span('rerank', rerankStart, end, {
      // A generation, so that Langfuse counts the model and its cost.
      'langfuse.observation.type': 'generation',
      'langfuse.observation.level': warned ? 'WARNING' : undefined,
      'langfuse.observation.status_message': warned ? attempt.outcome : undefined,
      'langfuse.observation.model.name': attempt.model,
      'langfuse.observation.cost_details': attempt.costUsd === undefined
        ? undefined : JSON.stringify({ total: attempt.costUsd }),
      'langfuse.observation.metadata.provider': attempt.provider,
      'langfuse.observation.metadata.outcome': attempt.outcome,
      'langfuse.observation.metadata.http_status': attempt.httpStatus,
    }));
    rerankStart = end;
  }

  let attemptStart = timing.generationStartMs ?? timing.startMs;
  for (const attempt of input.attempts ?? []) {
    const end = attemptStart + (attempt.latencyMs ?? 0);
    const rejected = attempt.outcome !== 'answered' && attempt.outcome !== 'abstained';
    const { promptTokens, completionTokens, costUsd } = attempt;
    spans.push(span('model_attempt', attemptStart, end, {
      'langfuse.observation.type': 'generation',
      'langfuse.observation.level': rejected ? 'WARNING' : undefined,
      'langfuse.observation.status_message': rejected ? attempt.reason ?? attempt.outcome : undefined,
      'langfuse.observation.model.name': attempt.model,
      'langfuse.observation.usage_details': promptTokens === undefined && completionTokens === undefined
        ? undefined : JSON.stringify({ input: promptTokens, output: completionTokens }),
      'langfuse.observation.cost_details': costUsd === undefined ? undefined : JSON.stringify({ total: costUsd }),
      'langfuse.observation.metadata.provider': attempt.provider,
      'langfuse.observation.metadata.upstream': attempt.upstream,
      'langfuse.observation.metadata.step': attempt.step,
      'langfuse.observation.metadata.outcome': attempt.outcome,
      'langfuse.observation.metadata.reason': attempt.reason,
      'langfuse.observation.metadata.http_status': attempt.httpStatus,
    }));
    attemptStart = end;
  }

  const service = 'portfolio-chat';
  return {
    resourceSpans: [{
      resource: { attributes: attributes({ 'service.name': service }) },
      scopeSpans: [{ scope: { name: service }, spans }],
    }],
  };
}

/** One attempt, no retries. Never rejects: a failure leaves one console line. */
export async function exportTrace(
  config: LangfuseConfig,
  input: TraceInput,
  { fetchImpl = fetch, timeoutMs = LANGFUSE_TIMEOUT_MS }: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<void> {
  const controller = new AbortController();
  // A cleared timer, so none outlives the export.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(config.url, {
      method: 'POST',
      headers: {
        Authorization: config.authorization,
        'Content-Type': 'application/json',
        'x-langfuse-ingestion-version': '4',
      },
      body: JSON.stringify(buildTracePayload(input)),
      signal: controller.signal,
    });
    if (!response.ok) console.warn(`[chat] langfuse export failed: ${response.status}`);
    await response.body?.cancel().catch(() => {});
  } catch {
    console.warn(`[chat] langfuse export failed: ${controller.signal.aborted ? 'timeout' : 'network'}`);
  } finally {
    clearTimeout(timer);
  }
}
