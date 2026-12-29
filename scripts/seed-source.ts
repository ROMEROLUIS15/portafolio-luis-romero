/**
 * Shared by the seeds: replaces one source in the `documents` vector store with its ES and EN
 * chunks through the guarded load (load-source.ts).
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, OPENROUTER_API_KEY
 */

import { loadRuntime } from './load-runtime.ts';
import { guardedLoad } from './load-source.ts';

export async function seedSource(source: string, content: Record<'es' | 'en', string[]>): Promise<void> {
  const created_at = new Date().toISOString();
  const rows = (['es', 'en'] as const).flatMap((lang) =>
    content[lang].map((text, chunk_index) => ({ content: text, metadata: { source, lang, chunk_index, created_at } }))
  );
  const code = await guardedLoad([{ source, rows }], loadRuntime().deps, { noEval: Deno.args.includes('--no-eval') });
  if (code) Deno.exit(code);
}
