# Cronix Live Stats — Setup Guide

This document explains how to connect the Cronix repo to the portfolio
so `cronix-stats.json` updates automatically on every push.

---

## How it works

```
push to Cronix main
  → GitHub Action in Cronix fires
    → dispatches event to portafolio-luis-romero repo
      → GitHub Action in portfolio updates cronix-stats.json
        → re-ingests cronix-stats.json to pgvector & clears stale chat_cache entries
        → Vercel redeploys portfolio
          → live stats visible on site
```

---

## Prerequisite — Apply migration 011

Apply `011_replace_cronix_stats.sql` to the target Supabase database before running the new
ingestion script or enabling external dispatch. Applying the migration does not enable dispatch.

The script prepares all Cronix embeddings before replacing the indexed documents and
invalidating cached answers that cite them in one transaction. If preparation or the
replacement fails, ingestion exits with an error and leaves the previous indexed documents
and cache intact. This transaction does not include the workflow’s earlier Git update.

### Deploy the cache freshness fence

1. Pause incoming Cronix ingestion and wait for running or queued calls to
   `replace_cronix_stats` to finish. Do not start a new ingestion during the
   migration; an already-entered call can still be executing the previous function body.
2. Apply `012_fence_cronix_cache_writes.sql` before deploying Chat. It removes only
   legacy cache entries citing Cronix, including mixed-source entries. The older
   Chat version still serves Cronix answers during this window, but cannot repopulate
   their cache.
3. Deploy Chat, verify that a new Cronix answer can be cached, then resume ingestion.
   Every successful refresh rotates the cache generation atomically with replacement
   and selective invalidation. An in-flight answer can finish after a refresh, but is
   not eligible to repopulate the cache with its previous generation.

If Chat must be rolled back, retain migration 012: older code can still answer, but
Cronix caching stays disabled until a compatible version is deployed again. Avoid
removing the database fence as part of an application rollback.

## Step 1 — Create a Personal Access Token (PAT)

1. Go to GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens
2. Create a token with access to **portafolio-luis-romero** repo only
3. Permissions needed: **Contents → Read and Write**
4. Copy the token value

---

## Step 2 — Add the PAT as a secret in the Cronix repo

1. Go to the **Cronix repo** → Settings → Secrets and variables → Actions
2. Add a new secret named: `PORTFOLIO_PAT`
3. Paste the token value

---

## Step 3 — Add this workflow to the Cronix repo

Create the file `.github/workflows/notify-portfolio.yml` in the **Cronix repo**:

```yaml
name: Notify Portfolio Stats

on:
  push:
    branches: [main]

jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout Cronix
        uses: actions/checkout@v4
        with:
          fetch-depth: 2

      - name: Get commit info
        id: info
        run: |
          MSG=$(git log -1 --pretty=%s)
          TYPE=$(echo "$MSG" | grep -oP '^(feat|fix|perf|refactor|security|chore|docs|test)' || echo "feat")
          VERSION=$(cat package.json | jq -r '.version // "1.0.0"')
          echo "msg=$MSG"        >> $GITHUB_OUTPUT
          echo "type=$TYPE"      >> $GITHUB_OUTPUT
          echo "version=$VERSION" >> $GITHUB_OUTPUT

      # ---- Update these numbers manually or read from your DB/files ----
      - name: Dispatch to portfolio
        run: |
          curl -s -X POST \
            -H "Authorization: Bearer ${{ secrets.PORTFOLIO_PAT }}" \
            -H "Accept: application/vnd.github.v3+json" \
            https://api.github.com/repos/ROMEROLUIS15/portafolio-luis-romero/dispatches \
            -d '{
              "event_type": "cronix-stats-update",
              "client_payload": {
                "appointments_total":    251,
                "appointments_this_month": 38,
                "active_tenants":        4,
                "tests_total":           1600,
                "version":               "${{ steps.info.outputs.version }}",
                "last_commit_msg":       "${{ steps.info.outputs.msg }}",
                "commit_type":           "${{ steps.info.outputs.type }}"
              }
            }'
```

> **Note:** Update `appointments_total`, `appointments_this_month`, `active_tenants`
> and `tests_total` with real values each time, or read them from a file in your repo.
> When you implement Option A (public endpoint), this workflow will fetch them automatically.

---

## Step 4 — Verify the portfolio workflow

The portfolio already has `.github/workflows/update-cronix-stats.yml`.
It listens for the `cronix-stats-update` dispatch event and validates that the `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` secrets are set. If any is missing, the workflow fails before updating `cronix-stats.json`, without logging secret values. Otherwise it updates the file and runs `scripts/ingest.ts --source=cronix-stats.json` to refresh pgvector and purge cached answers that cited `cronix-stats.json`.

To test manually:
1. Go to portafolio-luis-romero → Actions → "Update Cronix Stats"
2. Click "Run workflow"
3. Fill in the values and run

---

## Updating stats manually (without Cronix push)

Just edit `cronix-stats.json` directly in the portfolio repo and commit.
The GitHub Action only automates what you could do manually.

## Fields in cronix-stats.json

| Field | Description |
|---|---|
| `appointments_total` | All-time appointments managed autonomously |
| `appointments_this_month` | Appointments in current calendar month |
| `active_tenants` | Businesses using Cronix right now |
| `uptime_pct` | Service uptime percentage |
| `tests_total` | Total tests in the test suite |
| `rls_policies` | PostgreSQL RLS policies |
| `rls_tables` | Tables protected by RLS |
| `edge_functions` | Deno Edge Functions deployed |
| `anti_hallucination_layers` | AI architecture layers (currently 6) |
| `anti_hallucination_mechanisms` | Total mechanisms (~13) |
| `ci_checks` | pgTAP assertions in CI |
| `version` | Cronix version |
| `last_updated` | ISO timestamp of last update |
| `last_commit_msg` | Last commit message from Cronix |
| `changelog` | Array of last 9 updates (date, type, msg) |
