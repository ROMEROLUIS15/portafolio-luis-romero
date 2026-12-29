/**
 * Ingestion script — Portfolio Conversational Agent
 * Processes the curated CV markdown + cronix-stats.json → embeddings → Supabase pgvector
 * Embeddings: Supabase built-in gte-small (384 dims, FREE — no OpenAI key needed)
 *
 * The CV source is the hand-curated `LuisRomero_CV_ATS_{EN,ES}.md` (clean, already
 * categorized, no duplicates), NOT the PDF — PDF text extraction produced noisy,
 * duplicated chunks and was out of date (it still said 150 appointments).
 *
 * The CV files are one guarded load and the Cronix figures another (load-source.ts). The figures
 * accept --no-eval, which the automation uses; --source=<file> limits the run to one file.
 *
 * Usage:
 *   npm run ingest
 *
 * Requirements: 2.1, 2.2, 2.3, 2.4
 */

import { ingestCronixStats } from './cronix-ingest.ts';
import {
  chunkCronixStats,
  chunkMarkdown,
  chunkText,
  estimateTokens,
  parseIngestSourceFilter,
} from './ingest-content.ts';
import { loadRuntime } from './load-runtime.ts';
import { guardedLoad, type SourceLoad } from './load-source.ts';

export { chunkCronixStats, chunkMarkdown, chunkText, estimateTokens, parseIngestSourceFilter };

// ─── Types ────────────────────────────────────────────────────────────────────

type Lang = 'en' | 'es';

interface SourceConfig {
  path: string;
  lang: Lang;
  type: 'markdown' | 'json';
}

const SOURCES: SourceConfig[] = [
  { path: './LuisRomero_CV_ATS_EN.md', lang: 'en', type: 'markdown' },
  { path: './LuisRomero_CV_ATS_ES.md', lang: 'es', type: 'markdown' },
  { path: './cronix-stats.json',       lang: 'en', type: 'json'     },
];

const baseName = (path: string) => path.split('/').pop() ?? path;

// ─── Source processors ────────────────────────────────────────────────────────

/** Null when there is nothing to load from the file. */
async function markdownLoad(filePath: string, lang: Lang): Promise<SourceLoad | null> {
  console.log(`\n[ingest] Processing markdown: ${filePath} (lang=${lang})`);

  let text: string;
  try {
    text = await Deno.readTextFile(filePath);
  } catch {
    // Requirement 2.4: log and continue — do not abort the whole run
    console.error(`[ingest] ✗ File not found: ${filePath} — skipping`);
    return null;
  }

  if (!text?.trim()) {
    console.warn(`[ingest] ⚠ Empty file: ${filePath}`);
    return null;
  }

  const source = baseName(filePath);
  const chunks = chunkMarkdown(text, lang);
  console.log(`[ingest] Created ${chunks.length} chunks from "${source}"`);
  const created_at = new Date().toISOString();
  return {
    source,
    rows: chunks.map((content, chunk_index) => ({ content, metadata: { source, lang, chunk_index, created_at } })),
  };
}

// ─── Main (only runs when executed directly, not when imported) ───────────────

async function main(): Promise<void> {
  const sourceFilter = parseIngestSourceFilter(Deno.args);
  const noEval = Deno.args.includes('--no-eval');
  const selected = sourceFilter
    ? SOURCES.filter((src) => baseName(src.path) === sourceFilter || src.path === sourceFilter)
    : SOURCES;

  if (selected.length === 0) {
    console.error(`[ingest] Unknown --source filter: "${sourceFilter}"`);
    Deno.exit(1);
  }

  console.log(
    sourceFilter
      ? `[ingest] Starting filtered ingestion for "${sourceFilter}"...\n`
      : '[ingest] Starting portfolio knowledge base ingestion...\n',
  );
  const { deps, supabase } = loadRuntime();

  // Both languages of the CV change together, so they are measured and restored together.
  const cv = [];
  for (const src of selected.filter((src) => src.type === 'markdown')) {
    const load = await markdownLoad(src.path, src.lang);
    if (load) cv.push(load);
  }
  if (cv.length) {
    const code = await guardedLoad(cv, deps, { noEval });
    if (code) Deno.exit(code);
  }

  for (const src of selected.filter((src) => src.type === 'json')) {
    await ingestCronixStats(src.path, deps.embed, async (name, { chunks }) => {
      const source = baseName(src.path);
      const created_at = new Date().toISOString();
      const code = await guardedLoad([{
        source,
        rows: chunks.map((chunk, chunk_index) => ({
          ...chunk, metadata: { source, lang: src.lang, chunk_index, created_at },
        })),
        // Its own RPC moves the cache generation in the same transaction.
        write: async (rows) => {
          const { error } = await supabase.rpc(name, {
            chunks: rows.map(({ content, embedding }) => ({ content, embedding })),
          });
          if (error) throw new Error(error.message);
        },
      }], deps, { noEval });
      return { error: code ? { message: 'the guarded load did not finish, see above' } : null };
    });
  }

  console.log('\n[ingest] ✓ Ingestion complete.');
}

if (import.meta.main) {
  await main();
}
