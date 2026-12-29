import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

/**
 * Clears cached answers that cited the refreshed source, and every cached "no" (no sources), which
 * the new text may answer, so visitors do not wait for them to expire.
 *
 * `sources` is jsonb: supabase-js turns an array argument into a Postgres array
 * literal (`{...}`), which jsonb rejects, so the value goes as JSON text.
 */
export async function clearCachedAnswers(
  client: Pick<SupabaseClient, 'from'>,
  source: string,
): Promise<string | null> {
  const cited = await client
    .from('chat_cache')
    .delete()
    .contains('sources', JSON.stringify([source]));
  if (cited.error) return cited.error.message;
  const { error } = await client.from('chat_cache').delete().eq('sources', '[]');
  return error?.message ?? null;
}
