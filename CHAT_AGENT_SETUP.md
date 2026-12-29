# Chat Agent — Setup Guide

The portfolio chat uses Supabase Edge Functions, pgvector, and Supabase's
`gte-small` model for 384-dimensional embeddings. Groq generates answers, with
OpenRouter available as an optional paid fallback.

---

## Prerequisites

- [Supabase CLI v3](https://supabase.com/docs/guides/cli) installed
- Node.js 24 (for npm scripts)
- [Deno](https://deno.land/) installed (for ingest script)
- A Supabase project created at [supabase.com](https://supabase.com)
- Groq API key — **free tier** at [console.groq.com](https://console.groq.com) (no credit card needed)

---

## Step 1 — Run database migrations

Enable the `vector` extension under **Database → Extensions** in the Supabase
Dashboard. Preview and apply migrations `001` through `018` with the CLI.

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase db push --remote --dry-run --skip-vault
supabase db push --remote
```

The CLI records applied versions in `supabase_migrations.schema_migrations`.
Running migration SQL in the Dashboard SQL editor does not register that history.
On an IPv4-only network, use the [Session pooler preview command](README.md#2-base-de-datos).

---

## Step 2 — Set Edge Function secrets

Set `GROQ_API_KEY` and `ALLOWED_ORIGINS` under **Edge Functions → Secrets** in
the Supabase Dashboard. Use a comma-separated list for multiple origins.
```
ALLOWED_ORIGINS=https://your-portfolio.vercel.app,https://your-custom-domain.com
```

`OPENROUTER_API_KEY` is optional, and unlike the rest of the setup it is
**paid** (OpenRouter bills the same `openai/gpt-oss-120b` per token). Create the
key with a spending limit in OpenRouter. When it is set, the chain is Groq
`gpt-oss-120b`, OpenRouter, Groq `gpt-oss-20b`. Without it the agent uses only
Groq.
Re-ranking is optional and uses the `rerank-3` model: `chat` retrieves 40 chunks and
hands the model the 6 most relevant. It tries Voyage first (`VOYAGE_API_KEY`, free
quota of 3 requests and 10K tokens per minute), then OpenRouter
(`OPENROUTER_API_KEY`, paid per use, about 0.0002 USD per question). The chain has
1.8 s at most (1 s for Voyage, the rest for OpenRouter); if it fails, 6 in hybrid order are used and the answer is not cached.
With neither key, `chat` retrieves 6 and does not re-rank. `OPENROUTER_API_KEY`
enables both the generation fallback and re-ranking.

The hosted runtime injects `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and
`SUPABASE_SERVICE_ROLE_KEY`. Keep the root `.env` file for local tooling.
OpenRouter requests skip the Google host (`google-vertex`), which returned answers
outside the schema or with invalid citations.

---

## Step 3 — Deploy the Edge Functions

`chat` calls `embed` to generate query embeddings. Apply migration `008` before deploying
`chat`. This version uses the `chat-answer-v23` cache namespace so old retrieval decisions are
not reused.

Apply migrations `014` and `015` before deploying this `chat` version. Without them the
chat still answers, but no `chat_logs` row is stored.

Apply migration `016` before deploying `chat` with conversation memory. Without it the
chat still answers, but the rows of rewritten follow-ups are not stored.

Apply migration `017` before deploying this `chat` version, before running any data script
and before the Cronix workflow runs from `main` (both fail without it).

Apply migration `018` before deploying this `chat` version. If a column of `017` or `018`
is missing, the row is still stored, without the optional columns, and the console says so.

On this repository's project, deploy `chat` with `npm run release:chat` (see
[Releasing](#releasing)). For a new project:

```bash
supabase functions deploy embed --remote=YOUR_PROJECT_REF
supabase functions deploy chat --remote=YOUR_PROJECT_REF --no-verify-jwt
```

The function URL will be:
```
https://YOUR_PROJECT_REF.supabase.co/functions/v1/chat
```

---

## Step 4 — Run the ingestion script

This populates the vector store with chunks from the CV Markdown files and
`cronix-stats.json`. Place `LuisRomero_CV_ATS_EN.md` and `LuisRomero_CV_ATS_ES.md`
in the repository root.

Copy `.env.example` to `.env` at the repository root and fill in
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_ANON_KEY`, or provide
them in the shell environment. All six data scripts load the optional `.env`
file, and existing environment variables take precedence. `dedupe` requires
only the URL and service role key.

```bash
npm run ingest
npm run seed:availability
npm run seed:contact
npm run seed:chat
npm run seed:stories
npm run seed:criteria
npm run seed:profile
```

The first load of an empty project is not measured: there are no texts to lose. Every later one is.

`seed:stories` writes the `profile-stories` source: the stories behind the work
(hardest problem, rejected alternatives, a mistake, an incident). They come from
merged pull requests and the code of the project each one names. Edit both
languages in `scripts/seed-stories.ts` together.

`seed:criteria` writes the `profile-criteria` source: what Luis would do and why,
by topic. He approves every text. A question whose best-ranked chunk is one of
them, or that the model marks as asking for his judgement while one of them is
among its chunks, gets an answer built from checked parts.

Every one of these loads is guarded: it backs up the source to `evals/reports/backups/`,
measures retrieval before and after (paid, needs `OPENROUTER_API_KEY`), and puts the old rows
back if a case that was found is lost. See `scripts/load-source.ts`.

Use `npm run dedupe` to remove duplicate document rows. The markdown chunker in
`scripts/ingest-content.ts` splits long sections on complete bullet boundaries
with repeated headers and divides technical skills into bounded thematic chunks.

Apply migration `009` before running `npm run seed:profile`. The script generates
both embeddings before one service-role RPC replaces the bilingual overview.
If embedding or writing fails, the previous pair stays in place. Use
`READ COMMITTED` for direct SQL calls to the RPC so a waiting replacement sees
the previous committed pair.

---

## Step 5 — Update the endpoint in the HTML files

If you deploy to a different Supabase project, update `window.__CHAT_ENDPOINT__` in both HTML files:

**`index.html`** (line near `</body>`):
```html
<script>
  window.__CHAT_ENDPOINT__ = 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/chat';
</script>
```

**`spanish/index.html`** (same pattern):
```html
<script>
  window.__CHAT_ENDPOINT__ = 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/chat';
</script>
```

---

## Step 6 — Deploy the portfolio

Push to your repo. Vercel will auto-deploy. The chat widget will appear as a floating bubble bottom-right on both EN and ES versions.

---

## Architecture at a glance

```
Visitor clicks bubble
  → chat-widget.js sends POST to Edge Function
    → Validates origin, session token, message, atomic check_rate_limit RPC
    → With history (last 3 turns), one short LLM call rewrites the message as a standalone question, used by every step below; the generator never sees the history
    → In-process gte-small embedding (HTTP fallback to embed Edge Function)
    → match_documents_hybrid RPC: RRF across query language and shared Cronix stats; keeps the best vector match in the top six
    → Uses match_documents only if the hybrid RPC is unavailable, not if it fails during execution
    → If max similarity < 0.75, or the best re-rank score is < 0.33: returns the fixed FALLBACK without calling a model
    → A grader points to the sentences that answer in each chunk; code checks the numbers. No approved chunk: FALLBACK. Grader failing twice: BUSY_MESSAGE
    → Groq (temperature 0) writes an answer from the approved chunks only, with optional OpenRouter fallback (unwraps JSON fences and expanded false refusals)
    → If the question asks for his judgement and a profile-criteria chunk was approved, the judgement generator writes it instead, as parts that cite their sources
    → A second model call compares the answer with its sources and corrects it (all within one deadline; on failure BUSY_MESSAGE is sent, never the unchecked draft)
    → Caches answers with sources for 7 days and FALLBACK for 1 day (never BUSY_MESSAGE); logs the question, its SHA-256 hash and outcome/provider/model/cited_count to chat_logs (never the answer)
    → Returns { answer, sources } to widget
  → Widget renders response with source chips
```

---

## Observability

Each question that passes the rate limit stores one `chat_logs` row: the question text
(`question`) and its SHA-256, language, session token, `traffic` (`visitor`, or `eval`
for our evaluation), outcome, chunk and citation counts, total time, and `embedding_ms`,
`retrieval_ms`, `generation_ms` (null when the phase did not run). Generated responses
also store `diagnostic_id` (the one in the console events) and `attempts`: one entry per
model call, in order, with `provider`, `upstream` (the host OpenRouter reports), `model`,
`outcome`, `reason` (why it was rejected, from a closed list), `httpStatus`, `latencyMs`,
`promptTokens`, `completionTokens` and `costUsd`. Absent values are omitted.

A rewritten follow-up also stores `standalone_question`, erased after 90 days like
`question`. Rewrite attempts are exported to Langfuse as `rewrite` spans, without text.

Failure outcomes: `retrieval_error`, `provider_error`, `unhandled_error` (HTTP 500);
`rate_limited`, `invalid_output`, `invalid_evidence` (no usable answer); and, reported by
the widget, `client_timeout`, `client_network`, `client_http_error`,
`client_bad_response`. Reports have their own limit of 5 per minute per IP.

Question text lives only in the database, readable by the project owner (dashboard or
`service_role` key), never by visitors. It is set to null after 90 days and the row
stays. That cleanup is opportunistic, so on low traffic it can run late; run
`SELECT * FROM public.cleanup_expired_chat_state();` to force it. Outside `decision`, `chat_logs`
holds no answers or retrieved content, and no column holds prompts, raw provider bodies, error messages, keys or cited IDs,
and the question is never written to the console.

With migration `017` each question also stores `stage` (which step decided: `cache`,
`similarity`, `rerank_cut`, `grader`, `writer`, `check`, `error`), `code_version` (the
deployment), `corpus_version` (the texts) and `retrieval`: per candidate the source, a
fingerprint of the text (never the text), positions, score and whether it was approved
and cited. `chat-health.yml` checks the last day once a day and fails on any error or busy
reply, 3 client reports, or over 30 % of at least 10 questions without an answer.

With migration `018`, `decision` holds the whole decision of each question: the reply sent
(also a cached one, `internal_error` on a failure), what the grader said, the draft or parts
as written, and for each statement of the check its quotes, whether it stayed and the rule
that dropped it (`no_text`, `not_helpful`, `no_quote`, `wrong_owner`, `figure`, `name`,
`comparison`, `project`, `no_verdict`), plus the rewrite and re-ranking attempts. It holds
texts: visitors cannot read it, it is erased after 90 days with the question, and it never
goes to Langfuse or the console.

### Releasing

`npm run release:chat` refuses a dirty tree or a commit that is not `origin/main`, runs the
free suites, compares retrieval with `evals/retrieval-baseline.json`, deploys, asks five
questions and checks their `chat_logs` rows. It needs `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_CLI` and `OPENROUTER_API_KEY` in `.env`.
Apply migrations first. Each attempted deploy, good or bad, adds a line with the answers to
`evals/releases.jsonl`: commit it
afterwards; until then it does not block the next release.

Read-only queries (rejected attempts, share answered by each step, busy rate, p50/p95 per
phase, cost per day, failures, unanswered and most repeated questions) are in
[`supabase/queries/chat-health.sql`](supabase/queries/chat-health.sql). Run them in the
Supabase SQL editor.

### Langfuse export (optional)

Set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` (`https://`)
under **Edge Functions → Secrets**. To turn it off, delete any of the three and
redeploy `chat`.

- **Sent:** one trace per `chat_logs` row, with timed spans for the rate limit, cache
  lookup, embedding, retrieval and each model attempt (model, tokens, cost, provider,
  upstream, outcome, reason), plus outcome, traffic, language and chunk and citation
  counts. Visitors land in environment `production`, evaluation in `evaluation`.
- **Never sent:** question, answer, prompts, retrieved content, session token, message
  hash, IP addresses or keys.
- It runs after the response, with a 3 s limit and no retries. A failure prints
  `[chat] langfuse export failed:` with the HTTP status, `timeout` or `network`, and
  changes nothing else.

**From a trace to its row:** take `diagnostic_id` from the trace metadata (it is also
the trace id, with dashes) and run
`SELECT * FROM public.chat_logs WHERE diagnostic_id = '<id>';`. Traces without one
(cache hits, no evidence, widget reports, failures before generation) share no id with
their row: match on `created_at`, `outcome` and `traffic`.

---

## Repeated evaluation

`npm run eval:chat` asks the deployed `chat` each case several times and writes a JSON and
a Markdown report under `evals/reports/`, compared with `evals/baseline.json` when it
exists. It needs `SUPABASE_URL` and no key. Options, measures and exit codes are in
[`evals/README.md`](evals/README.md).

It sends `x-chat-cache: skip`, which makes the function neither read nor write the answer
cache for that request; rate limit and everything else apply. **Deploy `chat` with that
header before the first run**: an older function ignores it and serves stored answers.

From GitHub: **Actions → Agent Evaluation → Run workflow**, suite `evaluation`; the report
is the `chat-evaluation` artifact.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| Widget doesn't appear | Script not loaded | Check browser console for JS errors |
| 403 on all requests | ALLOWED_ORIGINS mismatch | Add your domain to the secret |
| Answers are always fallback | Vector store empty | Run `scripts/ingest.ts` |
| Embeddings fail | `embed` is unavailable | Check that `embed` is deployed and inspect its logs |
| Rate limit errors immediately | IP already at limit | Wait 60s or check `rate_limits` table |
| CORS error in browser | Origin not in ALLOWED_ORIGINS | Add `localhost:PORT` for local dev |

---

## Local development

Start the local stack with Docker, then copy the Edge template. The stack
supplies the local Supabase URL and keys to the Edge runtime. Set the Groq key
and include the frontend origin in `ALLOWED_ORIGINS`.

```bash
supabase start
cp supabase/functions/chat/.env.example supabase/functions/chat/.env.local
# Fill in the local values before serving.
supabase functions serve --env-file supabase/functions/chat/.env.local --no-verify-jwt
```
