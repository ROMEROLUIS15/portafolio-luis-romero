/**
 * The dependencies of load-source.ts against the real project.
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, and OPENROUTER_API_KEY to
 * measure retrieval (without it a measured load changes nothing). Apply migration 017 first.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { CASES, COMPLETE_CASES } from '../evals/retrieval-cases.ts';
import { clearCachedAnswers } from './cached-answers.ts';
import { measureRetrieval } from './eval-retrieval.ts';
import type { LoadDeps, StoredRow } from './load-source.ts';

const EMBED_MAX_RETRIES = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function loadRuntime() {
  const env = (name: string) => {
    const value = Deno.env.get(name);
    if (!value) throw new Error(`Missing env var: ${name}`);
    return value;
  };
  const url     = env('SUPABASE_URL');
  const anonKey = env('SUPABASE_ANON_KEY');
  const supabase = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'));
  const log = (line: string) => console.log(line);
  const check = (what: string, error: { message: string } | null) => {
    if (error) throw new Error(`${what} failed: ${error.message}`);
  };

  async function embed(text: string): Promise<number[]> {
    for (let attempt = 1;; attempt++) {
      const res = await fetch(`${url}/functions/v1/embed`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ input: text }),
      });
      if (res.ok) return (await res.json()).embedding;
      const failure = `embed HTTP ${res.status}: ${await res.text()}`;
      if (attempt === EMBED_MAX_RETRIES) throw new Error(failure);
      await sleep(2 ** attempt * 500);
    }
  }

  const deps: LoadDeps = {
    embed,
    read: async (source) => {
      // Fails here, before anything is written, on a project without the migration.
      check('current_corpus_version (migration 017)', (await supabase.rpc('current_corpus_version')).error);
      const { data, error } = await supabase
        .from('documents')
        .select('content, embedding, metadata')
        .eq('metadata->>source', source)
        .order('id');
      check('reading the current rows', error);
      // PostgREST returns a vector as its text form, which is JSON.
      return (data ?? []).map((row) => ({
        ...row,
        embedding: typeof row.embedding === 'string' ? JSON.parse(row.embedding) : row.embedding,
      })) as StoredRow[];
    },
    isEmpty: async () => {
      const { data, error } = await supabase.from('documents').select('id').limit(1);
      check('reading the stored texts', error);
      return !data?.length;
    },
    replace: async (source, rows) => {
      // The RPC refuses an empty list: a source that did not exist is removed.
      const { error } = rows.length
        ? await supabase.rpc('replace_document_source', { p_source: source, p_rows: rows })
        : await supabase.from('documents').delete().eq('metadata->>source', source);
      check('replace', error);
    },
    writeBackup: async (path, text) => {
      await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      await Deno.writeTextFile(path, text);
    },
    measure: () =>
      measureRetrieval({
        fetch: globalThis.fetch,
        now:   () => Date.now(),
        sleep,
        log,
        readText:      (path) => Deno.readTextFile(path),
        writeText:     () => Promise.resolve(),
        commit:        () => Promise.resolve(''),
        openrouterKey: Deno.env.get('OPENROUTER_API_KEY') ?? '',
      }, CASES, COMPLETE_CASES, { orphans: 'measure' }),
    record: async (source, evaluation) => {
      const { data, error } = await supabase.rpc('record_corpus_version', {
        p_source: source, p_evaluation: evaluation,
      });
      check('record_corpus_version', error);
      return data as string;
    },
    clearCache: (source) => clearCachedAnswers(supabase, source),
    now: () => Date.now(),
    log,
  };

  return { deps, supabase };
}
