/**
 * Shared by the seeds: replaces one source in the `documents` vector store with
 * its ES and EN chunks, and clears the cached answers that cited it.
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { clearCachedAnswers } from './cached-answers.ts';

export async function seedSource(source: string, content: Record<'es' | 'en', string[]>): Promise<void> {
  const env = (name: string) => {
    const value = Deno.env.get(name);
    if (!value) throw new Error(`Missing env var: ${name}`);
    return value;
  };
  const url     = env('SUPABASE_URL');
  const anonKey = env('SUPABASE_ANON_KEY');
  const supabase = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'));

  const rows = [];
  for (const lang of ['es', 'en'] as const) {
    for (const [chunk_index, text] of content[lang].entries()) {
      const res = await fetch(`${url}/functions/v1/embed`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ input: text }),
      });
      if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
      const { embedding } = await res.json();
      rows.push({ content: text, embedding, metadata: { source, lang, chunk_index, created_at: new Date().toISOString() } });
    }
  }

  // Embedded first, so a failed request leaves the previous rows in place.
  const del = await supabase.from('documents').delete().eq('metadata->>source', source);
  if (del.error) throw new Error(`delete failed: ${del.error.message}`);
  const { error } = await supabase.from('documents').insert(rows);
  if (error) throw new Error(`insert failed: ${error.message}`);
  const cacheError = await clearCachedAnswers(supabase, source);
  if (cacheError) throw new Error(`rows inserted, but clearing cached answers failed: ${cacheError}`);
  console.log(`[seed] Inserted ${rows.length} "${source}" rows and cleared the cached answers that cited it.`);
}
