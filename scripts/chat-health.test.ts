import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { chatHealth, breaches, type Health } from './chat-health.ts';

const quiet: Health = {
  questions: 20, errors: 0, busy: 0, client_reports: 2, no_answer: 6, without_code_version: 3, p95_ms: 4000,
};

Deno.test('health — the limits: any error or busy, three client reports, over 30 % without answer', () => {
  assertEquals(breaches(quiet), []);
  assertEquals(breaches({ ...quiet, errors: 1 }).length, 1);
  assertEquals(breaches({ ...quiet, busy: 1 }).length, 1);
  assertEquals(breaches({ ...quiet, client_reports: 3 }).length, 1);
  assertEquals(breaches({ ...quiet, no_answer: 7 }).length, 1);
  // Under 10 questions a share says nothing.
  assertEquals(breaches({ ...quiet, questions: 9, no_answer: 9 }), []);
  assertEquals(breaches({ ...quiet, questions: 10, no_answer: 4 }).length, 1);
  assertEquals(breaches({ ...quiet, questions: 0, no_answer: 0, p95_ms: null }), []);
});

function run(reply: () => Response | Promise<Response>, env: Record<string, string> = {
  SUPABASE_URL: 'https://project.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service',
}) {
  const output: string[] = [];
  const requests: Request[] = [];
  const code = chatHealth({
    env: (name) => env[name],
    fetch: ((input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(reply());
    }) as typeof fetch,
    log: (line) => { output.push(line); },
  });
  return code.then((exit) => ({ exit, text: output.join('\n'), requests }));
}

Deno.test('health — asks for one day and prints the numbers, green', async () => {
  const { exit, text, requests } = await run(() => Response.json([quiet]));
  assertEquals(exit, 0);
  assertEquals(requests[0].url, 'https://project.invalid/rest/v1/rpc/chat_health');
  assertEquals([requests[0].method, requests[0].headers.get('apikey')], ['POST', 'synthetic-service']);
  assertStringIncludes(text, 'questions: 20');
  assert(!text.includes('synthetic-service'));
});

Deno.test('health — a passed limit is red and named', async () => {
  const { exit, text } = await run(() => Response.json([{ ...quiet, busy: 2 }]));
  assertEquals(exit, 1);
  assertStringIncludes(text, 'busy');
});

Deno.test('health — a failed request is red, never green', async () => {
  for (const reply of [
    () => new Response('synthetic-service', { status: 404 }),
    () => Response.json([]),
    () => Response.json([{ questions: 1 }]),
    () => Promise.reject(new Error('network')),
  ]) {
    const { exit, text } = await run(reply);
    assertEquals(exit, 2);
    assert(!text.includes('synthetic-service'));
  }
  assertEquals((await run(() => Response.json([quiet]), {})).exit, 2);
});
