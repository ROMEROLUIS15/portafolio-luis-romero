import { assert, assertEquals, assertStringIncludes } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { FALLBACK } from '../supabase/functions/chat/lib.ts';
import type { Report } from './eval-retrieval.ts';
import { release, type ReleaseDeps } from './release-chat.ts';

const HEAD = 'a'.repeat(40);
const figures = { cases: 1, hit1: 1, hit3: 1, hit6: 1, mrr6: 1 };
const report = (rank: number | null) => ({
  date: '2026-12-29T00:00:00.000Z', chunks: 3,
  cases: [{ name: 'alpha', lang: 'es', ranks: { hybrid: rank, reranked: rank } }],
  completeCases: [],
  metrics: { reranked: { all: figures } },
  complete: { reranked: { all: { cases: 0, complete6: 0, coverage6: 0 } } },
} as unknown as Report);
const ANSWERS: Record<string, string> = {
  '¿Dónde trabajas actualmente?': 'Luis trabaja en Complexity.',
  'Where are you based?': 'Luis lives in Mérida, Venezuela.',
  '¿Qué experiencia tiene Luis con sistemas legados que usan HTML y CSS?': 'Reemplazó el sistema HTML/CSS de una red de bibliotecas.',
  '¿Cuál es tu LinkedIn?': 'Su LinkedIn es linkedin.com/in/hernandezrs955.',
  '¿Cuál es tu color favorito?': FALLBACK.es,
};

interface Options {
  dirty?: string;
  origin?: string;
  failing?: string;
  measured?: Report;
  answers?: Record<string, string>;
  rows?: { code_version: string | null }[];
  released?: string;
}

function harness(options: Options = {}) {
  const commands: { command: string; env?: Record<string, string> }[] = [];
  const requests: { url: string; headers: Headers }[] = [];
  const output: string[] = [];
  const appended: string[] = [];
  let active = 0;
  let parallel = 0;
  const env: Record<string, string> = {
    SUPABASE_URL: 'https://project.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service',
    SUPABASE_SECRET_CLI: 'synthetic-cli-token', OPENROUTER_API_KEY: 'synthetic-openrouter',
  };
  const deps: ReleaseDeps = {
    env: (name) => env[name],
    run: async (command, extra) => {
      const line = command.join(' ');
      commands.push({ command: line, env: extra });
      parallel = Math.max(parallel, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      const out = line.startsWith('git status') ? options.dirty ?? ''
        : line === 'git rev-parse HEAD' ? HEAD
        : line === 'git rev-parse origin/main' ? options.origin ?? HEAD
        : 'synthetic-cli-token';
      return { ok: !options.failing || !line.includes(options.failing), output: out };
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({ url: request.url, headers: request.headers });
      if (request.url.includes('/chat_logs')) {
        return Response.json(options.rows ?? Array(5).fill({ code_version: 'deploy_9' }));
      }
      if (request.url.includes('/current_corpus_version')) return Response.json('0123456789ab');
      const { message } = await request.json();
      return Response.json({ answer: (options.answers ?? {})[message] ?? ANSWERS[message], sources: [] });
    }) as typeof fetch,
    measure: () => Promise.resolve(options.measured ?? report(1)),
    readText: (path) =>
      Promise.resolve(
        path === 'index.html' ? "window.__CHAT_ENDPOINT__ = 'https://project.invalid/functions/v1/chat';\n" +
          "window.__CHAT_ANON_KEY__ = 'anon';"
          : path === 'evals/retrieval-baseline.json' ? JSON.stringify(report(1))
          : options.released ?? null,
      ),
    appendText: (_path, text) => { appended.push(text); return Promise.resolve(); },
    now: () => Date.parse('2026-12-29T10:00:00Z'),
    uuid: () => '11111111-1111-4111-8111-111111111111',
    sleep: () => Promise.resolve(),
    log: (line) => { output.push(line); },
  };
  const ran = () => commands.map((c) => c.command);
  const deployed = () => ran().some((c) => c.includes('deploy:chat'));
  return { deps, env, commands, requests, output, appended, ran, deployed,
    parallel: () => parallel, text: () => output.join('\n') };
}

Deno.test('release — suites in parallel, measurement, deploy, five questions, rows and one line', async () => {
  const h = harness();
  assertEquals(await release(h.deps), 0);
  assertEquals(h.parallel(), 3);
  assertEquals(h.ran().filter((c) => c.startsWith('npm')), [
    'npm test', 'npm run -s test:edge', 'npm run -s test:smoke:local', 'npm run deploy:chat -- --yes',
  ]);
  assertEquals(h.commands.at(-1)!.env, { SUPABASE_ACCESS_TOKEN: 'synthetic-cli-token' });
  const chat = h.requests.filter((r) => r.url.endsWith('/functions/v1/chat'));
  assertEquals(chat.length, 5);
  assertEquals(['origin', 'x-chat-traffic', 'x-chat-cache', 'x-session-token'].map((n) => chat[0].headers.get(n)),
    ['https://portafolio-luis-romero.vercel.app', 'eval', 'skip', '11111111-1111-4111-8111-111111111111']);
  assertEquals(h.appended.length, 1);
  const line = JSON.parse(h.appended[0]);
  assert(h.appended[0].endsWith('\n'));
  assertEquals([line.date, line.commit, line.codeVersion, line.corpusVersion, line.retrieval.hit6, line.result],
    ['2026-12-29T10:00:00.000Z', HEAD, 'deploy_9', '0123456789ab', 1, 'ok']);
  assertEquals(line.deployed, true);
  assertEquals(line.answers.length, 5);
  assertEquals(line.answers[0], { name: 'fact ES', status: 200, answer: 'Luis trabaja en Complexity.' });
  for (const secret of ['synthetic-cli-token', 'synthetic-service']) {
    assert(!(h.text() + h.appended[0]).includes(secret), 'no secret is printed or stored');
  }
});

for (const [name, options, expected, recorded] of [
  ['a dirty tree', { dirty: ' M index.html' }, 'not clean', 0],
  ['a commit that is not origin/main', { origin: 'b'.repeat(40) }, 'origin/main', 0],
  ['a failing suite', { failing: 'test:edge' }, 'test:edge', 1],
  // What stopped a known commit is recorded, though nothing was deployed.
  ['a retrieval loss', { measured: report(null) }, 'lost hit@6: alpha (es)', 1],
] as const) {
  Deno.test(`release — ${name} stops before the deploy`, async () => {
    const h = harness(options);
    assertEquals(await release(h.deps), 1);
    assert(!h.deployed());
    assertEquals([h.appended.length, h.requests], [recorded, []]);
    for (const line of h.appended) {
      assertEquals(JSON.parse(line).deployed, false);
      assertStringIncludes(JSON.parse(line).result, expected);
    }
    assertStringIncludes(h.text(), expected);
  });
}

Deno.test('release — a missing variable stops before anything runs', async () => {
  const h = harness();
  delete h.env.SUPABASE_SECRET_CLI;
  assertEquals(await release(h.deps), 1);
  assertEquals(h.commands, []);
  assertStringIncludes(h.text(), 'SUPABASE_SECRET_CLI');
});

Deno.test('release — a failed deploy is recorded as not deployed and asks no question', async () => {
  const h = harness({ failing: 'deploy:chat' });
  assertEquals(await release(h.deps), 1);
  assertEquals(h.requests, []);
  const line = JSON.parse(h.appended[0]);
  assertEquals([line.commit, line.deployed, line.answers], [HEAD, false, []]);
  assertStringIncludes(line.result, 'deploy command failed');
  assert(!(h.text() + h.appended[0]).includes('synthetic-cli-token'));
});

Deno.test('release — after a failed line, what was released before is the last one that was deployed', async () => {
  const lines = [{ commit: 'c'.repeat(40), result: 'ok' }, { commit: 'd'.repeat(40), deployed: false }];
  const h = harness({ failing: 'deploy:chat', released: lines.map((l) => JSON.stringify(l)).join('\n') + '\n' });
  assertEquals(await release(h.deps), 1);
  assertStringIncludes(h.text(), `Released before: ${'c'.repeat(40)}`);
});

const released = JSON.stringify({ commit: 'c'.repeat(40) }) + '\n';
const AFTER_DEPLOY: [string, Options, string][] = [
  ['a wrong fact', { answers: { 'Where are you based?': 'No idea.' } }, 'fact EN'],
  ['a missing contact', { answers: { '¿Cuál es tu LinkedIn?': 'No.' } }, 'contact'],
  ['an invented answer', { answers: { '¿Cuál es tu color favorito?': 'El azul.' } }, 'unanswerable'],
  ['missing rows', { rows: [] }, 'chat_logs'],
  ['rows without a code version', { rows: Array(5).fill({ code_version: null }) }, 'chat_logs'],
];
for (const [name, options, expected] of AFTER_DEPLOY) {
  Deno.test(`release — ${name} after the deploy says it is deployed and what was before`, async () => {
    const h = harness({ ...options, released });
    assertEquals(await release(h.deps), 1);
    assertStringIncludes(h.text(), expected);
    assertStringIncludes(h.text(), 'ALREADY DEPLOYED');
    assertStringIncludes(h.text(), 'c'.repeat(40));
    assertStringIncludes(JSON.parse(h.appended[0]).result, expected);
  });
}

for (const [name, reply] of [
  ['that never answers', () => Promise.reject(new DOMException('synthetic timeout', 'TimeoutError'))],
  ['answered with a page', () => Promise.resolve(new Response('<html>', { status: 200 }))],
] as const) {
  Deno.test(`release — a question ${name} is recorded and the others are still asked`, async () => {
    const h = harness();
    const { fetch } = h.deps;
    h.deps.fetch = ((url, init) => String(init?.body).includes('Where are you based?')
      ? reply() : fetch(url, init)) as typeof globalThis.fetch;
    assertEquals(await release(h.deps), 1);
    const line = JSON.parse(h.appended[0]);
    assertEquals(line.answers.map((a: { name: string }) => a.name), ['fact ES', 'fact EN', 'legacy', 'contact', 'unanswerable']);
    assertEquals([line.answers[1].answer, line.deployed], [null, true]);
    assertStringIncludes(line.result, 'Question "fact EN" failed');
  });
}

Deno.test('release — the legacy question answered with the fallback fails the release, and keeps it', async () => {
  const legacy = '¿Qué experiencia tiene Luis con sistemas legados que usan HTML y CSS?';
  const h = harness({ answers: { [legacy]: FALLBACK.es } });
  assertEquals(await release(h.deps), 1);
  assertStringIncludes(h.text(), 'Question "legacy" failed');
  const line = JSON.parse(h.appended[0]);
  assertEquals(line.answers.find((a: { name: string }) => a.name === 'legacy'),
    { name: 'legacy', status: 200, answer: FALLBACK.es });
  // The questions after it are asked all the same.
  assertEquals(line.answers.length, 5);
});
