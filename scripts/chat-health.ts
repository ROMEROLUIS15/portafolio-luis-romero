/**
 * Says whether the last day of visitor traffic needs a look. Prints counts only.
 *
 * Usage:
 *   deno run --allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY --allow-net scripts/chat-health.ts
 *
 * Exit code: 0 healthy, 1 a limit was passed, 2 the numbers could not be read.
 */

export interface Health {
  questions:            number;
  errors:               number;
  busy:                 number;
  client_reports:       number;
  no_answer:            number;
  without_code_version: number;
  p95_ms:               number | null;
}

interface HealthDeps {
  env:   (name: string) => string | undefined;
  fetch: typeof fetch;
  log:   (line: string) => void;
}

const HOURS = 24;
const MAX_NO_ANSWER_SHARE = 0.3;
// Fewer questions than this make a share meaningless.
const MIN_QUESTIONS_FOR_SHARE = 10;
const COUNTS = ['questions', 'errors', 'busy', 'client_reports', 'no_answer', 'without_code_version'] as const;

export function breaches(health: Health): string[] {
  const share = health.questions ? health.no_answer / health.questions : 0;
  return [
    health.errors >= 1 && 'errors: 1 or more',
    health.busy >= 1 && 'busy: 1 or more',
    health.client_reports >= 3 && 'client reports: 3 or more',
    health.questions >= MIN_QUESTIONS_FOR_SHARE && share > MAX_NO_ANSWER_SHARE &&
    `no answer: over ${MAX_NO_ANSWER_SHARE * 100} % of questions`,
  ].filter((breach): breach is string => Boolean(breach));
}

async function read(deps: HealthDeps): Promise<Health> {
  const url = deps.env('SUPABASE_URL');
  const key = deps.env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const res = await deps.fetch(new URL('/rest/v1/rpc/chat_health', url), {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body:    JSON.stringify({ p_hours: HOURS }),
    signal:  AbortSignal.timeout(30_000),
  });
  // The body is not shown: this log is public.
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const [health] = await res.json() as Health[];
  if (!health || !COUNTS.every((name) => typeof health[name] === 'number')) {
    throw new Error('the reply is not a health row');
  }
  return health;
}

export async function chatHealth(deps: HealthDeps): Promise<number> {
  let health: Health;
  try {
    health = await read(deps);
  } catch (error) {
    deps.log(`[health] The numbers could not be read: ${(error as Error).message}`);
    return 2;
  }
  deps.log(`[health] Last ${HOURS} h, visitor traffic`);
  for (const name of COUNTS) deps.log(`${name}: ${health[name]}`);
  deps.log(`p95_ms: ${health.p95_ms ?? 'none'}`);
  const passed = breaches(health);
  for (const limit of passed) deps.log(`::error::Limit passed, ${limit}`);
  return passed.length ? 1 : 0;
}

if (import.meta.main) {
  Deno.exit(await chatHealth({
    env:   (name) => Deno.env.get(name),
    fetch: globalThis.fetch,
    log:   (line) => console.log(line),
  }));
}
