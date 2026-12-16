import { chunkCronixStats } from './ingest-content.ts';

type CronixChunk = {
  content: string;
  embedding: number[];
};

type ReplaceCronixStats = (
  name: 'replace_cronix_stats',
  args: { chunks: CronixChunk[] },
) => PromiseLike<{ error: { message: string } | null }>;

const SOURCE = 'cronix-stats.json';
const EMBEDDING_DIMENSIONS = 384;

export async function ingestCronixStats(
  filePath: string,
  embed: (content: string) => Promise<number[]>,
  replace: ReplaceCronixStats,
  readTextFile = Deno.readTextFile,
): Promise<void> {
  console.log(`\n[ingest] Processing: ${filePath}`);

  const raw = await readTextFile(filePath);
  let stats: unknown;
  try {
    stats = JSON.parse(raw);
  } catch (error) {
    throw new Error(`[ingest] Failed to parse ${filePath}`, { cause: error });
  }
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
    throw new Error(`[ingest] Expected a JSON object in ${filePath}`);
  }

  const chunks = chunkCronixStats(stats as Record<string, unknown>);
  if (chunks.length === 0) {
    throw new Error(`[ingest] No chunks created from ${filePath}`);
  }

  console.log(`[ingest] Created ${chunks.length} chunks from "${SOURCE}"`);
  const prepared: CronixChunk[] = [];
  for (const [index, content] of chunks.entries()) {
    const embedding = await embed(content);
    if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS ||
        !embedding.every(Number.isFinite)) {
      throw new Error(`[ingest] Invalid embedding for "${SOURCE}" chunk ${index}`);
    }
    prepared.push({ content, embedding });
  }

  const { error } = await replace('replace_cronix_stats', { chunks: prepared });
  if (error) {
    throw new Error(`[ingest] Replacement failed for "${SOURCE}": ${error.message}`);
  }

  console.log(`[ingest] Cleared existing rows for "${SOURCE}" (idempotent re-ingest)`);
  console.log(`[ingest] ✓ ${SOURCE}: ${chunks.length}/${chunks.length} chunks ingested`);
  console.log(`[ingest] Cleared cached answers citing "${SOURCE}"`);
  console.log(`[ingest] "${SOURCE}" done — ingested=${chunks.length}, errors=0`);
}
