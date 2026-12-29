// Supabase Edge Function: chat
// RAG pipeline: Supabase embeddings (gte-small, free) → pgvector → Groq LLM
// Requirements: 3.x, 4.x, 6.x, 8.x
//
// Pure logic lives in ./lib.ts so it can be unit-tested without a runtime.
// This file is the wiring: env, clients, I/O, orchestration.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

import {
  BUSY_MESSAGE,
  CACHE_TTL_DAYS,
  FALLBACK,
  GroqRateLimitError,
  InvalidLlmResponseError,
  MAX_MESSAGE_LENGTH,
  RAG_MATCH_COUNT,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_S,
  RERANK_MIN_SCORE,
  RERANK_POOL,
  REPORT_RATE_LIMIT_MAX,
  buildAllowedOrigins,
  buildCorsHeaders,
  buildRerankers,
  cacheKey,
  checkRateLimitWithRpc,
  buildProviders,
  isCacheFresh,
  isClientReportKind,
  isOriginAllowed,
  isValidMessage,
  isValidUUIDv4,
  normalizeHistory,
  rerankChunks,
  rerankWarnings,
  resolveEmbedding,
  resolveTraffic,
  retrieveHybridChunks,
  rewriteQuestion,
  rewriteWarnings,
  runInBackground,
  sha256hex,
  shouldCacheAnswer,
  shouldUseFallback,
  skipsCache,
  type ChunkResult,
  type Lang,
  type LlmAttempt,
  type LocalAiSession,
  type Turn,
} from './lib.ts';
import { buildDecision, type Decision } from './decision.ts';
import { exportTrace, langfuseConfig, type Phase, type TraceTiming } from './langfuse.ts';
import { resolveMessageLang } from './language.ts';
import {
  buildRetrievalTrace,
  codeVersion,
  corpusVersion,
  roundScore,
  type RetrievalTrace,
  type SearchTrace,
} from './retrieval-trace.ts';
import { answerQuestion, emitChatModelAttempt, emitChatTelemetry } from './structured-answer.ts';

// ─── Types ────────────────────────────────────────────────────────────────────

interface ChatRequest {
  message: string;
  lang: Lang;
  report?: unknown;
  history?: unknown;
}

interface RateLimitResult {
  allowed: boolean;
  retryAfter?: number;
}

interface ChatResponse {
  answer: string;
  sources: string[];
  providerRetryAfterSeconds?: number;
}

interface ErrorResponse {
  error: string;
  retry_after?: number;
  max_length?: number;
}

// ─── Environment (read once at module load — not per request) ─────────────────

const ENV = {
  supabaseUrl:        Deno.env.get('SUPABASE_URL')              ?? '',
  supabaseAnonKey:    Deno.env.get('SUPABASE_ANON_KEY')         ?? '',
  supabaseServiceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  groqApiKey:         Deno.env.get('GROQ_API_KEY')              ?? '',
  openrouterApiKey:   Deno.env.get('OPENROUTER_API_KEY')        ?? '',
  voyageApiKey:       Deno.env.get('VOYAGE_API_KEY')            ?? '',
  allowedOrigins:     Deno.env.get('ALLOWED_ORIGINS')           ?? '',
} as const;

// Ordered chain, see buildProviders: Groq first; OpenRouter (paid) is optional —
// without its key the chain is Groq alone.
const LLM_PROVIDERS = buildProviders({
  groq:       ENV.groqApiKey,
  openrouter: ENV.openrouterApiKey,
});

// Optional re-ranking chain; with neither key, retrieval order is used as is.
const RERANKERS = buildRerankers({
  voyage:     ENV.voyageApiKey,
  openrouter: ENV.openrouterApiKey,
});

// Fail fast at cold start if critical env vars are missing.
// The optional provider keys are deliberately not critical: their absence must
// leave the function working on Groq, not kill it at boot. Listing one without
// this exemption would take the agent down the moment this file deployed, which
// is the opposite of what a fallback is for.
const OPTIONAL_VARS = new Set(['openrouterApiKey', 'voyageApiKey']);

const MISSING_VARS = Object.entries(ENV)
  .filter(([k, v]) => !v && !OPTIONAL_VARS.has(k))
  .map(([k]) => k);

if (MISSING_VARS.length > 0) {
  throw new Error(`[chat] Missing required env vars: ${MISSING_VARS.join(', ')}`);
}

// Set by the hosted runtime: deployment and version of the code answering.
const CODE_VERSION = codeVersion(Deno.env.get('DENO_DEPLOYMENT_ID'));

// ─── Supabase clients (created once per module, reused across warm invocations)

const supabase      = createClient(ENV.supabaseUrl, ENV.supabaseAnonKey);
const supabaseAdmin = createClient(ENV.supabaseUrl, ENV.supabaseServiceKey);

const ALLOWED_ORIGINS = buildAllowedOrigins(ENV.allowedOrigins);

// Optional, outside ENV: without the three values nothing is exported.
const LANGFUSE = langfuseConfig({
  publicKey: Deno.env.get('LANGFUSE_PUBLIC_KEY'),
  secretKey: Deno.env.get('LANGFUSE_SECRET_KEY'),
  baseUrl:   Deno.env.get('LANGFUSE_BASE_URL'),
});

// ─── Helpers — pure response builders ────────────────────────────────────────

function jsonResponse(
  body: ChatResponse | ErrorResponse,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

// ─── Rate limiting ────────────────────────────────────────────────────────────

async function checkRateLimit(key: string, max: number): Promise<RateLimitResult> {
  return await checkRateLimitWithRpc(
    (fn, params) => supabaseAdmin.rpc(fn, params),
    key,
    { max, windowSeconds: RATE_LIMIT_WINDOW_S },
  );
}

// ─── Embeddings ───────────────────────────────────────────────────────────────

let localAiSession: LocalAiSession | null | undefined;

function getLocalAiSession(): LocalAiSession | null {
  if (localAiSession !== undefined) return localAiSession;
  try {
    const AiSession = (globalThis as {
      Supabase?: { ai?: { Session?: new (model: string) => LocalAiSession } };
    }).Supabase?.ai?.Session;
    localAiSession = typeof AiSession === 'function' ? new AiSession('gte-small') : null;
  } catch {
    localAiSession = null;
  }
  return localAiSession;
}

async function generateEmbeddingViaHttp(text: string): Promise<number[]> {
  const response = await fetch(`${ENV.supabaseUrl}/functions/v1/embed`, {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${ENV.supabaseAnonKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ input: text }),
  });

  if (!response.ok) {
    throw new Error(`Supabase embed error: ${response.status}`);
  }

  const data = await response.json();
  return data.embedding as number[];
}

async function generateEmbedding(text: string): Promise<number[]> {
  return await resolveEmbedding(text, {
    getSession:   getLocalAiSession,
    httpFallback: generateEmbeddingViaHttp,
  });
}

// ─── Hybrid search (pgvector + FTS + RRF) ────────────────────────────────────

async function retrieveChunks(embedding: number[], queryText: string, lang: Lang): Promise<ChunkResult[]> {
  return await retrieveHybridChunks(
    (fn, params) => supabase.rpc(fn, params),
    { embedding, queryText, lang, matchCount: RERANKERS.length ? RERANK_POOL : RAG_MATCH_COUNT },
  );
}

// ─── Logging (fire-and-forget, never blocks the response) ─────────────────────

// Retry-After classification stays in the console event only.
type StoredAttempt = Omit<LlmAttempt, 'retryAfterClass' | 'retryAfterRange'>;

interface LogEntry {
  sessionToken:    string;
  traffic:         'visitor' | 'eval';
  // A widget report knows no language or pipeline figures, and may carry no question.
  lang:            Lang | null;
  message:         string | null;
  // Only for a follow-up that was rewritten.
  standaloneQuestion?: string;
  chunksRetrieved: number | null;
  responseTimeMs:  number | null;
  outcome:         string;
  provider:        string | null;
  model:           string | null;
  citedCount:      number | null;
  diagnosticId:    string | null;
  attempts:        StoredAttempt[] | null;
  embeddingMs:     number | null;
  retrievalMs:     number | null;
  generationMs:    number | null;
  // Absent from widget reports, which searched nothing and were decided by nobody.
  stage?:          Stage;
  codeVersion?:    string | null;
  corpusVersion?:  string | null;
  search?:         SearchTrace;
  decision?:       Decision;
}

/** Who decided the outcome. */
type Stage = 'cache' | 'similarity' | 'rerank_cut' | 'grader' | 'writer' | 'check' | 'error';

/** The log must not depend on it: a trace that cannot be built is simply absent. */
async function retrievalTrace(search: SearchTrace | undefined): Promise<RetrievalTrace | undefined> {
  if (!search) return undefined;
  try {
    return await buildRetrievalTrace(search);
  } catch {
    console.warn('[chat] retrieval trace failed');
    return undefined;
  }
}

/** As above: a decision that cannot be built is absent. */
async function decisionTrace(decision: Decision | undefined): Promise<unknown> {
  if (!decision) return undefined;
  try {
    return await buildDecision(decision);
  } catch {
    console.warn('[chat] decision trace failed');
    return undefined;
  }
}

// The only place the texts are written: the chat_logs.question,
// standalone_question and decision columns, which visitors cannot read and
// cleanup erases after 90 days. Never log them elsewhere.
async function logRequest(opts: LogEntry): Promise<void> {
  const [retrieval, decision] = await Promise.all([retrievalTrace(opts.search), decisionTrace(opts.decision)]);
  const row = {
    session_token:    opts.sessionToken,
    traffic:          opts.traffic,
    lang:             opts.lang,
    // Postgres text cannot hold NUL or half of a surrogate pair, and one would lose the whole row.
    question:         opts.message?.replaceAll('\0', '').toWellFormed() ?? null,
    // Omitted otherwise, so other rows still insert without migration 016.
    ...(opts.standaloneQuestion === undefined
      ? {} : { standalone_question: opts.standaloneQuestion.replaceAll('\0', '').toWellFormed() }),
    message_hash:     opts.message === null ? null : await sha256hex(opts.message),
    chunks_retrieved: opts.chunksRetrieved,
    response_time_ms: opts.responseTimeMs,
    outcome:          opts.outcome,
    provider:         opts.provider,
    model:            opts.model,
    cited_count:      opts.citedCount,
    diagnostic_id:    opts.diagnosticId,
    attempts:         opts.attempts,
    embedding_ms:     opts.embeddingMs,
    retrieval_ms:     opts.retrievalMs,
    generation_ms:    opts.generationMs,
  };
  // Omitted when undefined, like standalone_question. These columns need migrations 017 and 018.
  const optional = {
    ...(retrieval === undefined ? {} : { retrieval }),
    ...(opts.stage === undefined ? {} : { stage: opts.stage }),
    ...(opts.codeVersion === undefined ? {} : { code_version: opts.codeVersion }),
    ...(opts.corpusVersion === undefined ? {} : { corpus_version: opts.corpusVersion }),
    ...(decision === undefined ? {} : { decision }),
  };
  const insert = (values: Record<string, unknown>) => supabaseAdmin.from('chat_logs').insert(values);

  let { error } = await insert({ ...row, ...optional });
  // A migration still to be applied must not cost the row. Only when the database refused it:
  // without its reply (no code) the row may be there already.
  if (error?.code && Object.keys(optional).length) {
    console.warn('[chat] chat_logs insert failed; retrying without the optional columns');
    ({ error } = await insert(row));
  }
  if (error) {
    console.warn('[chat] chat_logs insert failed');
  }
}

// Fire-and-forget: never delays or changes the response. The insert and the
// Langfuse export are independent. Fields are picked one by one so that no
// text or identifier of the visitor reaches the export.
function recordLog(entry: LogEntry, timing: TraceTiming, endMs: number): void {
  runInBackground(logRequest(entry));
  if (!LANGFUSE) return;
  runInBackground(exportTrace(LANGFUSE, {
    traffic:         entry.traffic,
    lang:            entry.lang,
    outcome:         entry.outcome,
    diagnosticId:    entry.diagnosticId,
    chunksRetrieved: entry.chunksRetrieved,
    citedCount:      entry.citedCount,
    attempts:        entry.attempts,
    stage:           entry.stage,
    codeVersion:     entry.codeVersion,
    corpusVersion:   entry.corpusVersion,
    // Only the figure: the fingerprints stay in the database.
    topScore:        entry.search?.ranking?.length ? roundScore(entry.search.ranking[0].score) : undefined,
    timing,
    endMs,
  }));
}

// What is known so far about one question. It becomes its log row, on success
// or from the error handler.
interface QuestionTrace {
  sessionToken: string;
  traffic:      'visitor' | 'eval';
  lang:         Lang;
  message:      string;
  history:      Turn[];
  standalone?:  string;
  skipCache:    boolean;
  startTime:    number;
  // Start times of the steps, for the trace only.
  timing:       TraceTiming;
  failure:      'retrieval_error' | 'provider_error' | 'unhandled_error';
  chunks:       number;
  diagnosticId: string | null;
  lastAttempt:  LlmAttempt | null;
  // Filled as each phase runs; a phase that did not run stays null.
  attempts:     StoredAttempt[] | null;
  embeddingMs:  number | null;
  retrievalMs:  number | null;
  generationMs: number | null;
  stage?:         Stage;
  // Absent until it is read: a cached reply never does.
  corpusVersion?: string | null;
  search?:        SearchTrace;
  // What the steps said, and the reply once there is one.
  decision:       Omit<Decision, 'reply' | 'rewrite' | 'rerank'>;
  reply?:         string;
}

interface RequestState {
  startTime: number;
  rateLimit?: Phase;
  // Set once a question passes the rate limit: from there on, errors leave a row.
  question?: QuestionTrace;
}

function logQuestion(
  trace: QuestionTrace, outcome: string, chunksRetrieved: number, citedCount: number | null,
  diagnosticId: string | null,
): number {
  const elapsedMs = Date.now() - trace.startTime;
  recordLog({
    sessionToken:    trace.sessionToken,
    traffic:         trace.traffic,
    lang:            trace.lang,
    message:         trace.message,
    standaloneQuestion: trace.standalone,
    chunksRetrieved,
    responseTimeMs:  elapsedMs,
    outcome,
    provider:        trace.lastAttempt?.provider ?? null,
    model:           trace.lastAttempt?.model ?? null,
    citedCount,
    diagnosticId,
    attempts:        trace.attempts,
    embeddingMs:     trace.embeddingMs,
    retrievalMs:     trace.retrievalMs,
    generationMs:    trace.generationMs,
    stage:           trace.stage,
    codeVersion:     CODE_VERSION,
    corpusVersion:   trace.corpusVersion,
    search:          trace.search,
    decision:        trace.reply === undefined ? undefined : {
      ...trace.decision,
      reply:   trace.reply,
      rewrite: trace.timing.rewrite?.attempts,
      rerank:  trace.timing.rerank?.attempts,
    },
  }, trace.timing, trace.startTime + elapsedMs);
  return elapsedMs;
}

// ─── Answer cache ─────────────────────────────────────────────────────────────
// Common questions (e.g. the widget's suggested ones) repeat across visitors.
// Caching their answers skips embedding + vector search + the LLM entirely,
// which both speeds up responses and conserves the Groq token budget.

interface CachedAnswer {
  answer:  string;
  sources: string[];
}

async function readCache(key: string): Promise<CachedAnswer | null> {
  const cutoff = new Date(Date.now() - CACHE_TTL_DAYS * 86_400_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('chat_cache')
    .select('answer, sources, created_at')
    .eq('cache_key', key)
    .gt('created_at', cutoff)
    .maybeSingle();

  if (error) {
    console.warn('[chat] cache read failed');
    return null; // fail open — fall through to the live pipeline
  }
  if (!data) return null;
  const sources = (data.sources ?? []) as string[];
  if (!isCacheFresh(data.created_at as string, sources)) return null;
  return { answer: data.answer as string, sources };
}

const PROFILE_METRICS_GENERATION_TIMEOUT_MS = 300;

async function readCacheGeneration(
  rpc: 'get_cronix_cache_generation' | 'get_profile_metrics_cache_generation',
): Promise<string | null> {
  try {
    const request = supabaseAdmin.rpc(rpc);
    // The optional profile lookup must not hold up retrieval on a cache miss.
    if (rpc === 'get_profile_metrics_cache_generation') {
      request.abortSignal(AbortSignal.timeout(PROFILE_METRICS_GENERATION_TIMEOUT_MS));
    }
    const { data, error } = await request;
    return !error && typeof data === 'string' && isValidUUIDv4(data) ? data : null;
  } catch {
    return null;
  }
}

/** Which texts answered. Never delays nor breaks an answer. */
async function readCorpusVersion(): Promise<string | null> {
  try {
    const request = supabaseAdmin.rpc('current_corpus_version');
    request.abortSignal(AbortSignal.timeout(PROFILE_METRICS_GENERATION_TIMEOUT_MS));
    const { data, error } = await request;
    return error ? null : corpusVersion(data);
  } catch {
    return null;
  }
}

async function writeCache(
  key: string, lang: Lang, answer: string, sources: string[], cronixGeneration: string | null,
  profileMetricsGeneration: string | null,
): Promise<void> {
  const citesCronix = sources.includes('cronix-stats.json');
  const citesProfileMetrics = sources.includes('profile-metrics.json');
  // Keep answering if a cited source's generation is unavailable; do not cache the result.
  if ((citesCronix && !cronixGeneration) || (citesProfileMetrics && !profileMetricsGeneration)) return;
  const { error } = await supabaseAdmin
    .from('chat_cache')
    .upsert(
      { cache_key: key, lang, answer, sources, created_at: new Date().toISOString(),
        ...(citesCronix ? { cronix_generation: cronixGeneration } : {}),
        ...(citesProfileMetrics ? { profile_metrics_generation: profileMetricsGeneration } : {}) },
      { onConflict: 'cache_key' }
    );
  if (error) console.warn('[chat] cache write failed');
}

// ─── RAG pipeline ─────────────────────────────────────────────────────────────

async function runRagPipeline(
  trace: QuestionTrace,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const { message, startTime } = trace;
  let { lang } = trace;
  const finish = (result: ChatResponse, event: Omit<Parameters<typeof emitChatTelemetry>[0], 'elapsedMs'>) => {
    trace.reply = result.answer;
    const elapsedMs = logQuestion(trace, event.outcome,
      event.outcome === 'no_evidence' ? 0 : event.retrievedCount, event.citedCount, event.diagnosticId ?? null);
    emitChatTelemetry({ ...event, elapsedMs });
    return jsonResponse({
      answer: result.answer,
      sources: result.sources,
      ...(result.providerRetryAfterSeconds === undefined
        ? {} : { providerRetryAfterSeconds: result.providerRetryAfterSeconds }),
    }, 200, corsHeaders);
  };
  // A follow-up is rewritten first; everything below answers the standalone question.
  let question = message;
  let rewriteFailed = false;
  if (trace.history.length) {
    const startMs = Date.now();
    const rewrite = await rewriteQuestion(message, trace.history, { providers: LLM_PROVIDERS });
    trace.timing.rewrite = { startMs, attempts: rewrite.attempts };
    for (const { outcome, httpStatus } of rewriteWarnings(rewrite.attempts)) {
      console.warn(`[chat] rewrite failed: ${outcome}${httpStatus === undefined ? '' : ` ${httpStatus}`}`);
    }
    rewriteFailed = rewrite.outcome === 'failed';
    question = rewrite.question;
    if (rewrite.outcome === 'rewritten') {
      trace.standalone = question;
      // "¿con quién?" alone does not show its language; the whole question does.
      trace.lang = lang = resolveMessageLang(question, lang);
    }
  }
  // Cache lookup — serve repeated questions instantly, skipping embed + RAG + LLM
  const key    = await cacheKey(question, lang);
  let cached: CachedAnswer | null = null;
  if (!trace.skipCache) {
    const lookupStart = Date.now();
    cached = await readCache(key);
    trace.timing.cacheLookup = { startMs: lookupStart, durationMs: Date.now() - lookupStart };
  }
  if (cached) {
    trace.stage = 'cache';
    return finish(cached, { route: 'cache', outcome: 'cache_hit', cache: 'hit', retrievedCount: 0, citedCount: null });
  }

  // Read both generations before retrieval so the database can reject late writes after a refresh.
  let cronixGeneration: string | null;
  let profileMetricsGeneration: string | null;
  let chunks: ChunkResult[];
  try {
    const [vector, cronixToken, profileMetricsToken, textsVersion] = await Promise.all([
      (async () => {
        const start = Date.now();
        try {
          return await generateEmbedding(question);
        } finally {
          trace.embeddingMs = Date.now() - start;
          trace.timing.embedding = { startMs: start, durationMs: trace.embeddingMs };
        }
      })(),
      readCacheGeneration('get_cronix_cache_generation'),
      readCacheGeneration('get_profile_metrics_cache_generation'),
      readCorpusVersion(),
    ]);
    trace.corpusVersion = textsVersion;
    cronixGeneration = cronixToken;
    profileMetricsGeneration = profileMetricsToken;
    const retrievalStart = Date.now();
    try {
      chunks = await retrieveChunks(vector, question, lang);
    } finally {
      trace.retrievalMs = Date.now() - retrievalStart;
      trace.timing.retrieval = { startMs: retrievalStart, durationMs: trace.retrievalMs };
    }
  } catch (err) {
    trace.failure = 'retrieval_error';
    trace.stage = 'error';
    emitChatTelemetry({ route: 'retrieval', outcome: 'retrieval_error', cache: 'miss', retrievedCount: 0,
      citedCount: 0, elapsedMs: Date.now() - startTime });
    throw err;
  }

  const search: SearchTrace = { retrieved: chunks };
  trace.search = search;

  // A failed rewrite, re-ranking or check is transient and weakens the reply: do not keep it for days.
  let rerankFailed = false;
  const keep = (answer: string, sources: string[], outcome: 'answered' | 'abstained' | 'no_evidence') => {
    if (trace.skipCache || rewriteFailed || rerankFailed || !shouldCacheAnswer(outcome, sources)) return;
    void writeCache(key, lang, answer, sources, cronixGeneration, profileMetricsGeneration).catch(() => {});
  };
  // Nothing resembles the question: send the fixed "no" without invoking a model
  const noEvidence = (stage: 'similarity' | 'rerank_cut', retrievedCount: number) => {
    trace.stage = stage;
    keep(FALLBACK[lang], [], 'no_evidence');
    return finish({ answer: FALLBACK[lang], sources: [] },
      { route: 'retrieval', outcome: 'no_evidence', cache: 'miss', retrievedCount, citedCount: 0 });
  };
  if (shouldUseFallback(chunks)) return noEvidence('similarity', Math.min(chunks.length, RAG_MATCH_COUNT));

  if (RERANKERS.length && chunks.length > 1) {
    const startMs = Date.now();
    const ranked = await rerankChunks(question, chunks, { rerankers: RERANKERS });
    trace.timing.rerank = { startMs, attempts: ranked.attempts };
    for (const { outcome, httpStatus } of rerankWarnings(ranked.attempts)) {
      console.warn(`[chat] rerank failed: ${outcome}${httpStatus === undefined ? '' : ` ${httpStatus}`}`);
    }
    rerankFailed = ranked.outcome !== 'reranked';
    chunks = ranked.chunks;
    search.ranking = ranked.ranking;
    if (ranked.topScore !== undefined && ranked.topScore < RERANK_MIN_SCORE) return noEvidence('rerank_cut', chunks.length);
  }

  // Correlate only these provider attempts and their terminal decision, never visitor sessions.
  const diagnosticId = crypto.randomUUID();
  const generation = { route: 'generation', cache: 'miss', retrievedCount: chunks.length, diagnosticId } as const;
  const recorded: StoredAttempt[] = [];
  trace.attempts = recorded;
  trace.diagnosticId = diagnosticId;
  trace.chunks = chunks.length;
  const generationStart = Date.now();
  trace.timing.generationStartMs = generationStart;
  search.finalists = chunks;
  try {
    const result = await answerQuestion(question, chunks, lang, {
      providers: LLM_PROVIDERS,
      observeAttempt: event => {
        // The row names the model that wrote the answer, not the one that checked it.
        if (event.step !== 'check') trace.lastAttempt = event;
        const { retryAfterClass: _class, retryAfterRange: _range, ...stored } = event;
        recorded.push(stored);
        emitChatModelAttempt({ ...event, diagnosticId });
      },
      observe: ({ stage, approved, cited, reading, discarded, ...steps }) => {
        if (stage) trace.stage = stage;
        if (approved) search.approved = approved;
        if (cited) search.cited = cited;
        Object.assign(trace.decision, steps);
        if (reading) (trace.decision.checks ??= []).push(reading);
        if (discarded) (trace.decision.discarded ??= []).push(discarded);
      },
    });
    trace.generationMs = Date.now() - generationStart;
    if (result.verified) keep(result.answer, result.sources, result.outcome);
    return finish(result, { ...generation, outcome: result.outcome, citedCount: result.citedCount,
      retryDecision: 'not_needed' });
  } catch (err) {
    trace.generationMs = Date.now() - generationStart;
    // A call that throws left no decision behind: the step that was asking made it.
    const step = recorded.at(-1)?.step;
    trace.stage = step === 'check' ? 'check' : step === 'answer' || step === 'judgement' ? 'writer' : 'grader';
    if (err instanceof GroqRateLimitError) {
      // At least one model reported a rate limit. Keep the busy response even
      // when other outcomes or unusable waits make a retry offer unsafe.
      // Not cached — this is a transient state, not a real answer.
      const retryAfterSeconds = err.retryAfterSeconds;
      const retryDecision = retryAfterSeconds !== undefined ? 'offered'
        : err.retryChainIncomplete ? 'suppressed_incomplete_chain' : 'suppressed_unusable_hint';
      return finish({ answer: BUSY_MESSAGE[lang], sources: [], providerRetryAfterSeconds: retryAfterSeconds },
        { ...generation, outcome: 'rate_limited', citedCount: 0, retryDecision, retryAfterSeconds });
    }
    if (err instanceof InvalidLlmResponseError) {
      return finish({ answer: FALLBACK[lang], sources: [] }, { ...generation, outcome: err.outcome, citedCount: 0,
        retryDecision: 'not_eligible' });
    }
    trace.failure = 'provider_error';
    trace.stage = 'error';
    emitChatTelemetry({ ...generation, outcome: 'provider_error', citedCount: 0, elapsedMs: Date.now() - startTime,
      retryDecision: 'not_eligible' });
    throw err;
  }
}

// ─── Widget failure reports ───────────────────────────────────────────────────

// Failures only the browser sees. No pipeline: one row with the kind and, when
// the widget sends it, the question that failed.
async function handleClientReport(
  body: ChatRequest, ip: string, sessionToken: string, traffic: 'visitor' | 'eval',
  corsHeaders: Record<string, string>, startTime: number,
): Promise<Response> {
  const { report, message } = body;
  if (!isClientReportKind(report) || ('message' in body && !isValidMessage(message))) {
    return jsonResponse({ error: 'invalid_report' }, 422, corsHeaders);
  }
  const limitStart = Date.now();
  const rateLimit = await checkRateLimit(`report:${ip}`, REPORT_RATE_LIMIT_MAX);
  const limitPhase = { startMs: limitStart, durationMs: Date.now() - limitStart };
  if (!rateLimit.allowed) {
    return jsonResponse({ error: 'rate_limit_exceeded', retry_after: rateLimit.retryAfter }, 429, corsHeaders);
  }
  recordLog({
    sessionToken, traffic, outcome: `client_${report}`, message: message ?? null, lang: null,
    chunksRetrieved: null, responseTimeMs: null, provider: null, model: null, citedCount: null,
    diagnosticId: null, attempts: null, embeddingMs: null, retrievalMs: null, generationMs: null,
  }, { startMs: startTime, rateLimit: limitPhase }, Date.now());
  return new Response(null, { status: 204, headers: corsHeaders });
}

// ─── Request handler ──────────────────────────────────────────────────────────

async function handleChatRequest(req: Request, state: RequestState): Promise<Response> {
  const origin      = req.headers.get('origin');
  const corsHeaders = buildCorsHeaders(origin, ALLOWED_ORIGINS);

  // ── CORS preflight ───────────────────────────────────────────────────────
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // ── Origin guard ─────────────────────────────────────────────────────────
  if (!isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    return new Response(JSON.stringify({ error: 'forbidden' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // ── Session token ────────────────────────────────────────────────────────
  const sessionToken = req.headers.get('x-session-token');
  if (!isValidUUIDv4(sessionToken)) {
    return jsonResponse({ error: 'invalid_session_token' }, 400, corsHeaders);
  }

  // ── Body parsing & validation ─────────────────────────────────────────────
  let body: ChatRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(
      { error: 'invalid_message', max_length: MAX_MESSAGE_LENGTH },
      422,
      corsHeaders
    );
  }

  const ip = (
    req.headers.get('x-real-ip') ??
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    'unknown'
  );
  const traffic = resolveTraffic(req.headers.get('x-chat-traffic'));

  if (body !== null && typeof body === 'object' && 'report' in body) {
    return await handleClientReport(body, ip, sessionToken, traffic, corsHeaders, state.startTime);
  }

  if (!isValidMessage(body.message)) {
    return jsonResponse(
      { error: 'invalid_message', max_length: MAX_MESSAGE_LENGTH },
      422,
      corsHeaders
    );
  }

  const message = body.message;

  // ── Rate limiting ─────────────────────────────────────────────────────────
  const limitStart = Date.now();
  const rateLimit = await checkRateLimit(ip, RATE_LIMIT_MAX);
  state.rateLimit = { startMs: limitStart, durationMs: Date.now() - limitStart };
  if (!rateLimit.allowed) {
    return jsonResponse(
      { error: 'rate_limit_exceeded', retry_after: rateLimit.retryAfter },
      429,
      corsHeaders
    );
  }

  // ── RAG pipeline ──────────────────────────────────────────────────────────
  const lang = resolveMessageLang(message, body.lang);
  state.question = {
    sessionToken, traffic, lang, message, history: normalizeHistory(body.history),
    skipCache: skipsCache(req.headers.get('x-chat-cache')),
    startTime: state.startTime, failure: 'unhandled_error', chunks: 0,
    timing: { startMs: state.startTime, rateLimit: state.rateLimit },
    diagnosticId: null, lastAttempt: null, attempts: null, embeddingMs: null, retrievalMs: null, generationMs: null,
    decision: {},
  };
  return await runRagPipeline(state.question, corsHeaders);
}

// ─── Entry point ──────────────────────────────────────────────────────────────

Deno.serve(async (req: Request): Promise<Response> => {
  const state: RequestState = { startTime: Date.now() };
  try {
    return await handleChatRequest(req, state);
  } catch {
    console.error('[chat] Unhandled error');
    const trace = state.question;
    if (trace) {
      trace.stage = 'error';
      trace.reply = 'internal_error';
      logQuestion(trace, trace.failure, trace.chunks, 0, trace.diagnosticId);
    }
    return new Response(JSON.stringify({ error: 'internal_error' }), {
      status:  500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
});
