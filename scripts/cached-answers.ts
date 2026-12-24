import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

/**
 * Clears cached answers that cited the refreshed source so visitors immediately
 * receive updated facts instead of waiting up to CACHE_TTL_DAYS.
 *
 * `sources` is jsonb: supabase-js turns an array argument into a Postgres array
 * literal (`{...}`), which jsonb rejects, so the value goes as JSON text.
 */
export async function clearCachedAnswers(
  client: Pick<SupabaseClient, 'from'>,
  source: string,
): Promise<string | null> {
  const { error } = await client
    .from('chat_cache')
    .delete()
    .contains('sources', JSON.stringify([source]));
  return error?.message ?? null;
}
