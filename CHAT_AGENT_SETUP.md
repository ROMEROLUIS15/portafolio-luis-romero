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
Dashboard. Preview and apply migrations `001` through `014` with the CLI.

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
The hosted runtime injects `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and
`SUPABASE_SERVICE_ROLE_KEY`. Keep the root `.env` file for local tooling.

---

## Step 3 — Deploy the Edge Functions

`chat` calls `embed` to generate query embeddings. Apply migration `008` before deploying
`chat`. This version uses the `chat-answer-v6` cache namespace so old retrieval decisions are
not reused.

Apply migration `014` before deploying this `chat` version. Without it the chat still
answers, but no `chat_logs` row is stored.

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
them in the shell environment. All four data scripts load the optional `.env`
file, and existing environment variables take precedence. `dedupe` requires
only the URL and service role key.

```bash
npm run ingest
npm run seed:availability
npm run seed:contact
npm run seed:profile
```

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
    → In-process gte-small embedding (HTTP fallback to embed Edge Function)
    → match_documents_hybrid RPC: RRF across query language and shared Cronix stats; keeps the best vector match in the top six
    → Uses match_documents only if the hybrid RPC is unavailable, not if it fails during execution
    → If max similarity < 0.75: returns fallback without calling the LLM
    → Groq generates an answer from context chunks, with optional OpenRouter fallback (unwraps JSON fences and expanded false refusals)
    → Caches only answered responses with sources; logs SHA-256 hash + outcome/provider/model/cited_count to chat_logs (never plaintext)
    → Returns { answer, sources } to widget
  → Widget renders response with source chips
```

---

## Observability

Each pipeline response stores one `chat_logs` row: SHA-256 of the question, language,
session token, outcome, chunk and citation counts, total time, and `embedding_ms`,
`retrieval_ms`, `generation_ms` (null when the phase did not run). Generated responses
also store `diagnostic_id` (the one in the console events) and `attempts`: one entry per
model call, in order, with `provider`, `upstream` (the host OpenRouter reports), `model`,
`outcome`, `reason` (why it was rejected, from a closed list), `httpStatus`, `latencyMs`,
`promptTokens`, `completionTokens` and `costUsd`. Absent values are omitted. Requests
that end in an error (HTTP 500) store no row, as before.

Never stored or logged: question or answer text, retrieved content, prompts, raw provider
bodies, error messages, keys, IPs or cited IDs.

Read-only queries for the last 24 hours (rejected attempts, share answered by each step,
busy rate, p50/p95 per phase, cost per day) are in
[`supabase/queries/chat-health.sql`](supabase/queries/chat-health.sql). Run them in the
Supabase SQL editor.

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
