/**
 * Publishes profile-metrics.json to the vector store in both languages.
 *
 * Usage:
 *   deno run --allow-read --allow-net --allow-env scripts/profile-metrics-ingest.ts
 */

import { profileMetricsDocuments } from './profile-metrics-content.mjs';

type ProfileMetricsChunk = {
  source: string;
  lang: string;
  content: string;
  embedding: number[];
};

type ReplaceProfileMetrics = (
  name: 'replace_profile_metrics',
  args: { chunks: ProfileMetricsChunk[] },
) => PromiseLike<{ error: { message: string } | null }>;

const SOURCE = 'profile-metrics.json';
const EMBEDDING_DIMENSIONS = 384;

export async function ingestProfileMetrics(
  filePath: string,
  embed: (content: string) => Promise<number[]>,
  replace: ReplaceProfileMetrics,
  readTextFile = Deno.readTextFile,
): Promise<void> {
  console.log(`\n[ingest] Processing: ${filePath}`);

  const raw = await readTextFile(filePath);
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(raw);
  } catch (error) {
    throw new Error(`[ingest] Failed to parse ${filePath}`, { cause: error });
  }

  // profileMetricsDocuments validates the snapshot before anything is embedded.
  const documents = ['en', 'es'].flatMap((lang) => profileMetricsDocuments(snapshot, lang));
  if (documents.length === 0) {
    throw new Error(`[ingest] No chunks created from ${filePath}`);
  }

  const chunks: ProfileMetricsChunk[] = [];
  for (const [index, document] of documents.entries()) {
    const embedding = await embed(document.content);
    if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS ||
        !embedding.every(Number.isFinite)) {
      throw new Error(`[ingest] Invalid embedding for "${SOURCE}" chunk ${index}`);
    }
    chunks.push({ ...document, embedding });
  }

  const { error } = await replace('replace_profile_metrics', { chunks });
  if (error) {
    throw new Error(`[ingest] Replacement failed for "${SOURCE}": ${error.message}`);
  }

  console.log(`[ingest] ✓ ${SOURCE}: ${chunks.length} chunks ingested, cached answers citing it cleared`);
}

async function main(): Promise<void> {
  const url = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anonKey || !serviceKey) {
    throw new Error('[ingest] Set SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY');
  }

  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
  const supabase = createClient(url, serviceKey);

  await ingestProfileMetrics(
    './profile-metrics.json',
    async (input) => {
      const response = await fetch(`${url}/functions/v1/embed`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
      });
      if (!response.ok) {
        throw new Error(`[ingest] Embedding failed: HTTP ${response.status}: ${await response.text()}`);
      }
      return (await response.json()).embedding;
    },
    (name, args) => supabase.rpc(name, args),
  );
  // Unmeasured automated figures: only the text version is recorded.
  const { error } = await supabase.rpc('record_corpus_version', { p_source: SOURCE });
  if (error) throw new Error(`[ingest] Recording the text version failed: ${error.message}`);
}

if (import.meta.main) {
  await main();
}
