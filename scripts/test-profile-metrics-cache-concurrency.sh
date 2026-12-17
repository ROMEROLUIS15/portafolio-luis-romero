#!/usr/bin/env bash
set -euo pipefail

if (( $# != 0 )); then
  printf 'Usage: bash scripts/test-profile-metrics-cache-concurrency.sh\n' >&2
  exit 2
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
image=public.ecr.aws/supabase/postgres:17.12.0.006
scratch=$(mktemp -d)
container="profile-metrics-smoke-${scratch##*.}-$$"
docker_bounded() {
  timeout --kill-after=2s "$1" env -u DOCKER_CONTEXT -u DOCKER_HOST \
    docker --host unix:///var/run/docker.sock "${@:2}"
}

cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    for log in "$scratch"/{refresh,upsert}.log; do
      if [[ -s $log ]]; then cat -- "$log" >&2; fi
    done
  fi
  if [[ -s $scratch/cid ]] && ! docker_bounded 8s stop --time 1 "$(cat "$scratch/cid")" >/dev/null; then
    printf 'Could not stop disposable container %s (maximum lifetime: 120 seconds).\n' "$container" >&2
    status=1
  fi
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker_bounded 10s run --detach --pull=never --network none --rm --tmpfs /scratch \
  --name "$container" --cidfile "$scratch/cid" --entrypoint /bin/sh "$image" \
  -c 'exec sleep 120' >/dev/null

docker_bounded 45s exec -i "$container" /bin/sh -eu <<'BOOT'
export PATH=/usr/lib/postgresql/17/bin:/usr/lib/postgresql/bin:$PATH
chown postgres:postgres /scratch
if command -v gosu >/dev/null 2>&1; then
  run_pg() { gosu postgres /bin/sh -c "$1"; }
elif command -v runuser >/dev/null 2>&1; then
  run_pg() { runuser -u postgres -- /bin/sh -c "$1"; }
else
  run_pg() { su -s /bin/sh -c "$1" postgres; }
fi
run_pg 'exec initdb -D /scratch/data --no-locale --auth=trust' >/dev/null
run_pg 'exec pg_ctl -D /scratch/data -l /scratch/postgres.log -t 15 -w -o "-c listen_addresses= -k /scratch" start' || {
  cat /scratch/postgres.log >&2
  exit 1
}
BOOT

sql() {
  docker_bounded "$1" exec -i -e "PGAPPNAME=$2" "$container" psql \
    -X -qAt -v ON_ERROR_STOP=1 -h /scratch -U postgres -d postgres "${@:3}"
}
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# Bootstrap just the roles and privileges supplied by Supabase to these migrations.
sql 10s setup <<'SQL'
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
SQL
for migration in 001_create_documents 004_create_chat_cache 011_replace_cronix_stats \
  012_fence_cronix_cache_writes 013_fence_profile_metrics_cache_writes; do
  sql 10s setup < "$repo/supabase/migrations/$migration.sql"
done

sql 10s setup <<'SQL'
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_cache TO service_role;
GRANT SELECT, INSERT, DELETE ON public.documents TO service_role;
GRANT USAGE ON SEQUENCE public.documents_id_seq TO service_role;
SET ROLE service_role;

INSERT INTO public.documents (content, embedding, metadata)
VALUES ('old profile', array_fill(0.1::real, ARRAY[384]), '{"source":"profile-metrics.json","lang":"en"}');
INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
VALUES (
  'mixed', 'en', 'original mixed answer', '["cronix-stats.json","profile-metrics.json"]',
  public.get_cronix_cache_generation(), public.get_profile_metrics_cache_generation()
), (
  'unrelated', 'en', 'original unrelated answer', '["cronix-stats.json"]',
  public.get_cronix_cache_generation(), NULL
);
SQL
old_profile=$(sql 5s setup -c 'SET ROLE service_role; SELECT public.get_profile_metrics_cache_generation();')

wait_for() {
  local description=$1 query=$2 observed deadline=$((SECONDS + 8))
  while (( SECONDS < deadline )); do
    observed=$(sql 3s observer -c "$query") || fail "could not observe $description"
    if [[ $observed == t ]]; then return; fi
    sleep 0.1
  done
  fail "did not observe $description before the deadline"
}

# Keep stdin open between SQL steps; a bounded psql process owns the refresh transaction.
mkfifo "$scratch/refresh.fifo"
exec 3<> "$scratch/refresh.fifo"
sql 40s profile_refresh <&3 3>&- > "$scratch/refresh.log" 2>&1 &
refresh_pid=$!
cat >&3 <<'SQL'
SET ROLE service_role;
SET idle_in_transaction_session_timeout = '30s';
SET statement_timeout = '5s';
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1380009808, 3);
SQL

wait_for 'refresh holding the exclusive profile lock before deletion' "
  SELECT EXISTS (
    SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE a.application_name = 'profile_refresh' AND a.state = 'idle in transaction'
      AND l.locktype = 'advisory' AND l.classid = 1380009808 AND l.objid = 3 AND l.objsubid = 2
      AND l.mode = 'ExclusiveLock' AND l.granted
  )"

# A direct UPDATE can already hold the cache row lock when its BEFORE trigger runs.
sql 5s profile_update <<'SQL'
SET ROLE service_role;
SET statement_timeout = '2s';
DO $check$
DECLARE
  affected integer;
BEGIN
  UPDATE public.chat_cache SET answer = 'unexpected update' WHERE cache_key = 'mixed';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'Expected direct UPDATE to affect zero rows, got %', affected;
  END IF;
  IF (SELECT answer FROM public.chat_cache WHERE cache_key = 'mixed')
      IS DISTINCT FROM 'original mixed answer' THEN
    RAISE EXCEPTION 'Expected the original mixed answer to remain unchanged';
  END IF;
END;
$check$;
SQL
printf 'PASS: direct mixed UPDATE returned zero without waiting and preserved its answer.\n'

cat >&3 <<'SQL'
SELECT public.replace_profile_metrics(jsonb_agg(jsonb_build_object(
  'source', 'profile-metrics.json', 'lang', lang, 'content', 'new profile ' || lang,
  'embedding', to_jsonb(array_fill(0.1::real, ARRAY[384]))
) ORDER BY lang))
FROM (VALUES ('en'), ('es')) AS languages(lang);
SQL
wait_for 'replacement to finish while its transaction stays open' "
  SELECT EXISTS (
    SELECT 1 FROM pg_stat_activity WHERE application_name = 'profile_refresh'
      AND state = 'idle in transaction' AND query LIKE 'SELECT public.replace_profile_metrics(%'
  )"

# Only release the replacement after the stale upsert actually waits on its profile lock.
sql 20s profile_upsert -v "old_profile=$old_profile" 3>&- > "$scratch/upsert.log" 2>&1 <<'SQL' &
SET ROLE service_role;
SET statement_timeout = '15s';
WITH written AS (
  INSERT INTO public.chat_cache (cache_key, lang, answer, sources, cronix_generation, profile_metrics_generation)
  VALUES ('mixed', 'en', 'unexpected stale upsert', '["cronix-stats.json","profile-metrics.json"]',
          public.get_cronix_cache_generation(), :'old_profile'::uuid)
  ON CONFLICT (cache_key) DO UPDATE SET
    answer = EXCLUDED.answer, sources = EXCLUDED.sources,
    cronix_generation = EXCLUDED.cronix_generation,
    profile_metrics_generation = EXCLUDED.profile_metrics_generation
  RETURNING 1
)
SELECT count(*) FROM written;
SQL
upsert_pid=$!
wait_for 'mixed upsert waiting on the profile advisory lock' "
  SELECT EXISTS (
    SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    JOIN pg_stat_activity r ON r.pid = ANY(pg_blocking_pids(a.pid))
    WHERE a.application_name = 'profile_upsert' AND a.wait_event_type = 'Lock' AND a.wait_event = 'advisory'
      AND r.application_name = 'profile_refresh'
      AND l.locktype = 'advisory' AND l.classid = 1380009808 AND l.objid = 3 AND l.objsubid = 2
      AND l.mode = 'ShareLock' AND NOT l.granted
  )"
printf 'COMMIT;\n\\q\n' >&3
exec 3>&-
wait "$refresh_pid" || fail 'refresh session failed'
wait "$upsert_pid" || fail 'upsert session failed'
[[ $(cat "$scratch/upsert.log") == 0 ]] || fail 'expected stale upsert to return zero rows'

sql 5s verify -v "old_profile=$old_profile" <<'SQL'
SET ROLE service_role;
SELECT set_config('test.old_profile', :'old_profile', false) AS old_profile \gset
DO $check$
BEGIN
  IF EXISTS (SELECT FROM public.chat_cache WHERE cache_key = 'mixed') THEN
    RAISE EXCEPTION 'Stale mixed answer survived replacement';
  END IF;
  IF (SELECT answer FROM public.chat_cache WHERE cache_key = 'unrelated')
      IS DISTINCT FROM 'original unrelated answer' THEN
    RAISE EXCEPTION 'Unrelated cached answer did not survive replacement';
  END IF;
  IF (SELECT array_agg(content ORDER BY content) FROM public.documents
      WHERE metadata->>'source' = 'profile-metrics.json')
      IS DISTINCT FROM ARRAY['new profile en', 'new profile es'] THEN
    RAISE EXCEPTION 'Replacement did not commit both new documents';
  END IF;
  IF public.get_profile_metrics_cache_generation() IS NOT DISTINCT FROM current_setting('test.old_profile')::uuid THEN
    RAISE EXCEPTION 'Replacement did not advance the profile generation';
  END IF;
END;
$check$;
SQL
printf 'PASS: stale mixed upsert waited, then wrote zero rows; replacement and unrelated cache verified.\n'
