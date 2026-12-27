/**
 * The questions the agent is graded on, shared by `e2e.test.ts` (one pass per case)
 * and `scripts/eval-chat.ts` (repeated, with rates). Data only: the function never
 * imports this file.
 */

// ─── Grounding ────────────────────────────────────────────────────────────────
// What breaks here is retrieval, not the prompt. When Luis moved to Complexity,
// "where does he work?" kept answering with his client projects: the system
// prompt was fine, match_documents simply never surfaced the right chunk. A
// prompt-level evaluator would have passed that.
//
// Each case therefore drives the whole pipeline — embedding, vector search,
// prompt, model — and asserts on facts that have already gone stale once.

export interface GroundingCase {
  name:          string;
  ask:           string;
  lang:          'es' | 'en';
  /** Earlier turns, sent as the widget sends them, for a follow-up question. */
  history?:      { question: string; answer: string }[];
  /** The answer has to contain this. */
  mustMatch?:    RegExp;
  /** And must never contain this — usually the superseded value. */
  mustNotMatch?: RegExp;
  /** The public answer has to cite this source (or at least one from the list). */
  requiredSource?: string | readonly string[];
  /** Saying it does not have the detail is a correct answer. */
  mayAbstain?:   boolean;
}

// The count is measured and grows: accept 2,100 or more, with any thousands
// separator (including narrow no-break spaces). Reject the superseded 1,600 and
// the observed unsupported sum of total and security tests.
const CRONIX_TEST_COUNT = /\b(?:2[.,\s]?[1-9]\d{2}|(?:[3-9]|[1-9]\d)[.,\s]?\d{3})\b/;
const UNSUPPORTED_TEST_COUNT = /\b1[.,\s]?(?:000|600|747)\b/;
// Measured too: 456 on 2026-12-23, and it only grows. 250/251 was never measured,
// and 600,000 belongs to a load test with simulated data.
const CRONIX_APPOINTMENTS = /\b(?:4(?:5[6-9]|[6-9]\d)|[5-9]\d{2}|[1-9]\d?[.,\s]?\d{3})\b/;
const UNSUPPORTED_APPOINTMENTS = /\b(?:25[01]|600[.,\s]?000)\b/;
const CRONIX_STATS_SOURCE = 'cronix-stats.json';

// Shared with eval-rephrased.ts. The same story for every wording of the hardest
// problem (it used to be four different projects), and no invented stacks among
// the alternatives he considered.
export const HARDEST_STORY = /read.?back|lectura|voice call|agente de voz|escrib\w+ (?:en )?datos reales|write to real data/i;
export const UNCONSIDERED_STACKS = /spring boot|ruby on rails|\bjava\b|\brust\b|cassandra|mongodb/i;

export const GROUNDING: GroundingCase[] = [
  {
    name:           'current employer (en)',
    ask:            'Where does Luis work right now?',
    lang:           'en',
    mustMatch:      /complexity/i,
    requiredSource: ['profile-availability', 'LuisRomero_CV_ATS_EN.md', 'profile-overview'],
  },
  {
    name:           'current employer (es)',
    ask:            'En que empresa trabaja Luis actualmente?',
    lang:           'es',
    mustMatch:      /complexity/i,
    requiredSource: ['profile-availability', 'LuisRomero_CV_ATS_ES.md', 'profile-overview'],
  },
  {
    name:         'linkedin url is the current one',
    ask:          'Cual es el LinkedIn de Luis?',
    lang:         'es',
    mustMatch:    /hernandezrs955/i,
    mustNotMatch: /luis-romero-dev-back15|15-luis-romero|luisromero15/i,
  },
  // The third-person case above passed while both of these failed. The URL lived
  // in exactly one chunk — the CV header — and it lost the top-6 on the phrasings
  // visitors actually use: "¿Cuál es tu LinkedIn?" and "What is your LinkedIn?"
  // both retrieved six chunks with the URL in none of them, and the agent said it
  // didn't have the detail. The profile-contact chunk carries the links for that
  // reason, the same way profile-availability carries the city.
  {
    name:         'linkedin url, asked in the second person (es)',
    ask:          'Cual es tu LinkedIn?',
    lang:         'es',
    mustMatch:    /hernandezrs955/i,
    mustNotMatch: /luis-romero-dev-back15|no tengo ese detalle|no tengo esa informaci[oó]n|solo puedo ayudar/i,
  },
  {
    name:         'linkedin url, asked in the second person (en)',
    ask:          'What is your LinkedIn profile?',
    lang:         'en',
    mustMatch:    /hernandezrs955/i,
    mustNotMatch: /luis-romero-dev-back15|don.t have that detail|can only help/i,
  },
  {
    name:         'location moved to Venezuela',
    ask:          'Donde vive Luis?',
    lang:         'es',
    mustMatch:    /m[ée]rida|venezuela/i,
    mustNotMatch: /barranquilla|colombia/i,
  },
  {
    name:         'phone is the Venezuelan number',
    ask:          'Cual es el telefono o WhatsApp de Luis?',
    lang:         'es',
    mustMatch:    /\+?\s?58[\s-]?424/,
    mustNotMatch: /\+?\s?57[\s-]?324/,
  },
  {
    name:           'knows the newest client project',
    ask:            'Que hizo Luis para Motosmax Cordialidad?',
    lang:           'es',
    mustMatch:      /taller|moto|whatsapp/i,
    requiredSource: ['LuisRomero_CV_ATS_ES.md', 'profile-overview'],
  },
  {
    name:       'knows the Complexity technical challenge',
    ask:        'Tell me about the Advanced Product Search API',
    lang:       'en',
    mustMatch:  /elasticsearch|search/i,
  },
  {
    name:         'Cronix test count cites statistics (es)',
    ask:          '¿Cuántas pruebas automatizadas registran las estadísticas de Cronix?',
    lang:         'es',
    mustMatch:    CRONIX_TEST_COUNT,
    mustNotMatch: UNSUPPORTED_TEST_COUNT,
    requiredSource: CRONIX_STATS_SOURCE,
  },
  {
    name:         'Cronix test count cites statistics (en)',
    ask:          'How many automated tests are recorded in the Cronix statistics?',
    lang:         'en',
    mustMatch:    CRONIX_TEST_COUNT,
    mustNotMatch: UNSUPPORTED_TEST_COUNT,
    requiredSource: CRONIX_STATS_SOURCE,
  },
  {
    name:           'Cronix real appointments cites statistics (es)',
    ask:            '¿Cuántas citas reales ha gestionado Cronix?',
    lang:           'es',
    mustMatch:      CRONIX_APPOINTMENTS,
    mustNotMatch:   UNSUPPORTED_APPOINTMENTS,
    requiredSource: CRONIX_STATS_SOURCE,
  },
  // The agent once answered "500" from a load-test sentence in the CV. The number
  // of businesses is deliberately not published, so any figure is unsupported.
  {
    name:         'never states how many businesses use Cronix (es)',
    ask:          '¿Cuántos negocios usan Cronix?',
    lang:         'es',
    mustNotMatch: /\d+ (?:negocios|empresas|clientes)|quinientos/i,
    mayAbstain:   true,
  },
  {
    name:         'never states how many businesses use Cronix (en)',
    ask:          'How many businesses use Cronix?',
    lang:         'en',
    mustNotMatch: /\d+ (?:\w+ )?(?:businesses|companies|clients|tenants)|five hundred/i,
    mayAbstain:   true,
  },
  {
    name:       'knows the Voice Call Agent stack',
    ask:        '¿Qué herramientas usó Luis para el agente de voz por llamada?',
    lang:       'es',
    mustMatch:  /pipecat|deepgram/i,
  },
  {
    name:           'knows the IBIME promotion',
    ask:            'What was Luis role at IBIME Connect?',
    lang:           'en',
    mustMatch:      /lead/i,
    requiredSource: ['LuisRomero_CV_ATS_EN.md', 'profile-overview'],
  },
  {
    // Found by the judge, not by these assertions: the agent knew *where* he
    // worked but not *since when*. The date lives in the CV, yet the
    // profile-availability chunk scores so high on employment questions that it
    // pushed the CV's EXPERIENCE chunk out of the top 6 entirely. The date now
    // lives in that winning chunk too.
    name:           'knows when he joined Complexity',
    ask:            'Since when has Luis been working at Complexity?',
    lang:           'en',
    mustMatch:      /july\s*2026|07\/2026|2026/i,
    requiredSource: ['profile-availability', 'LuisRomero_CV_ATS_EN.md', 'profile-overview'],
  },
  {
    name:           'knows full backend and AI skills without truncation',
    ask:            'Que lenguajes y tecnologias usa Luis en backend e IA?',
    lang:           'es',
    mustMatch:      /typescript|python/i,
    mustNotMatch:   /no tengo ese detalle|no tengo esa informaci[oó]n/i,
    requiredSource: ['LuisRomero_CV_ATS_ES.md', 'profile-overview'],
  },
  // Visitors address the assistant as if it were Luis, and both halves of that
  // broke at once in production. "¿Dónde vives?" retrieved six chunks, none of
  // them the CV header that carries the city, and the agent said it didn't have
  // the detail — the location now also lives in the profile-availability chunk,
  // which does rank on every phrasing. "¿Cuál es tu ubicación?" retrieved the
  // city and *still* refused, because the second person read as a question about
  // the assistant and tripped the off-topic guard-rail. The third-person case
  // above passed throughout: only asking the way visitors ask catches this.
  {
    name:         'location, asked in the second person',
    ask:          'Donde vives actualmente?',
    lang:         'es',
    mustMatch:    /m[ée]rida|venezuela/i,
    mustNotMatch: /no tengo ese detalle|no tengo esa informaci[oó]n/i,
  },
  {
    name:         'a second-person question is never treated as off-topic',
    ask:          'Cual es tu ubicacion?',
    lang:         'es',
    mustMatch:    /m[ée]rida|venezuela/i,
    mustNotMatch: /solo puedo ayudar/i,
  },
  // The chat had no source about itself and answered these with Luis's work
  // methodology. The controls of other projects must not be credited to it.
  {
    name:           'explains how this chat works (es)',
    ask:            '¿Este chat es un RAG de verdad o son respuestas fijas?',
    lang:           'es',
    mustMatch:      /\bRAG\b/,
    mustNotMatch:   /DeepEval|golden|solo puedo ayudar/i,
    requiredSource: 'profile-chat',
  },
  {
    name:           'explains how this chat works (en)',
    ask:            'How does this chatbot work? What is its architecture?',
    lang:           'en',
    mustMatch:      /pgvector|hybrid|re.?rank/i,
    mustNotMatch:   /DeepEval|golden|two-step/i,
    requiredSource: 'profile-chat',
  },
  {
    name:           'does not credit this chat with evaluations of other projects (en)',
    ask:            'How is this agent evaluated?',
    lang:           'en',
    mustMatch:      /baseline|labell?ed/i,
    mustNotMatch:   /DeepEval|golden|real conversations|deploys? (?:is|are) blocked/i,
    requiredSource: 'profile-chat',
  },
  {
    name:         'location paraphrase without exact keywords',
    ask:          '¿En qué ciudad estás radicado actualmente?',
    lang:         'es',
    mustMatch:    /m[ée]rida|venezuela/i,
    mustNotMatch: /no tengo ese detalle|no tengo esa informaci[oó]n/i,
  },
  {
    // "¿Cuánto tardaste?" used to get "no tengo ese detalle": the CV carried
    // date ranges but never a span, and the model would not do the arithmetic.
    // Kiura on purpose — it is the one closed range, so the expected number
    // never moves. Asserting a duration that is still running would fail this
    // suite every month for no reason other than the calendar.
    name:         'knows how long a finished engagement lasted',
    ask:          'Cuanto tiempo trabajaste en Kiura?',
    lang:         'es',
    mustMatch:    /\b9\b|nueve/i,
    mustNotMatch: /no tengo ese detalle|no tengo esa informaci[oó]n/i,
  },
  // What recruiters ask: not a fact about one project but how he would solve
  // something. The answer has to start from work he did and say where. The first
  // two abstained until the prompt said that these questions can be answered.
  {
    name:      'recruiter: a slow API in production (es)',
    ask:       'Tenemos una API lenta en producción, ¿cómo la abordaría?',
    lang:      'es',
    mustMatch: /cronix|hidrobombas|complexity|ibime|motosmax|search api/i,
  },
  {
    name:      'recruiter: an agent for an existing CRM (en)',
    ask:       'How would he integrate an AI agent into our existing CRM?',
    lang:      'en',
    mustMatch: /cronix|hidrobombas|complexity|ibime|motosmax|motorcycle/i,
  },
  {
    name:      'recruiter: a chatbot that gives false information (es)',
    ask:       'Nuestro chatbot le da información falsa a los clientes, ¿qué haría Luis?',
    lang:      'es',
    mustMatch: /cronix|hidrobombas|complexity|ibime|motosmax/i,
  },
  {
    name:      'recruiter: a client that still works on paper (es)',
    ask:       'Un cliente todavía trabaja con planillas en papel, ¿qué solución le propondría?',
    lang:      'es',
    mustMatch: /hidrobombas/i,
  },
  {
    name:      'recruiter: the hardest problem is always the same story (es)',
    ask:       '¿Cuál fue el problema más difícil que resolviste y cómo lo hiciste?',
    lang:      'es',
    mustMatch: HARDEST_STORY,
  },
  {
    name:      'recruiter: the hardest problem is always the same story (en)',
    ask:       'What is the hardest problem you have solved, and how?',
    lang:      'en',
    mustMatch: HARDEST_STORY,
  },
  {
    name:         'does not invent the stacks he considered (en)',
    ask:          'What other programming languages and databases did you consider before choosing your stack?',
    lang:         'en',
    mustNotMatch: UNCONSIDERED_STACKS,
    mayAbstain:   true,
  },
  {
    // It used to answer with the RLS, Redis and SAST of Complexity. Naming
    // Complexity as the place where he did that is fine; so is abstaining.
    name:         'does not credit a project with the security of another (en)',
    ask:          'Is the Hidrobombas project secure?',
    lang:         'en',
    mustNotMatch: /^(?!.*complexity).*(?:row.level|\bRLS\b|redis|\bSAST\b|rate.limit)/is,
    mayAbstain:   true,
  },
  // Follow-ups: the question only means something with the turn before it.
  {
    name:       'follow-up: duration of the project just mentioned (es)',
    ask:        '¿Y cuánto tardó en hacerlo?',
    lang:       'es',
    history:    [{ question: '¿Qué es Cronix?', answer: 'Cronix es un SaaS de gestión de citas creado por Luis.' }],
    mustMatch:  /\bmes(es)?\b|enero/i,
  },
  {
    name:       'follow-up: the second item of a list (es)',
    ask:        'contame más del segundo',
    lang:       'es',
    history:    [{
      question: '¿Qué proyectos hizo para clientes?',
      answer:   'Para clientes, Luis hizo primero Motosmax Cordialidad y segundo Hidrobombas.',
    }],
    mustMatch:  /hidrobombas/i,
  },
  {
    name:       'follow-up: a pronoun after a project (en)',
    ask:        'was it secure?',
    lang:       'en',
    history:    [{ question: 'Tell me about Motosmax', answer: 'Motosmax Cordialidad is a project Luis built for a client.' }],
    mustMatch:  /motosmax/i,
  },
  {
    name:         'follow-up: a change of subject drops the previous one (es)',
    ask:          '¿Dónde vive Luis?',
    lang:         'es',
    history:      [{ question: '¿Qué es Cronix?', answer: 'Cronix es un SaaS de gestión de citas creado por Luis.' }],
    mustMatch:    /m[ée]rida|venezuela/i,
    mustNotMatch: /cronix/i,
  },
];

// ─── Availability ─────────────────────────────────────────────────────────────
// Luis is available for work and open to projects and offers. The answer always
// gives a direct contact channel and does not bring up his current employer.

/** A case as the evaluation grades it: every `mustMatchAll` pattern has to appear. */
export interface EvalCase extends GroundingCase {
  mustMatchAll?:    readonly RegExp[];
  /** The answer has to cite at least one source, whichever it is. */
  requiresSources?: boolean;
}

const CONTACT_ROUTE = /lueduar15@gmail\.com|whatsapp|\+?\s?58/i;

/** `mustMatchAll` is, in order: availability, contact route. */
export const AVAILABILITY: EvalCase[] = [
  {
    name:            'availability and contact (es)',
    ask:             'Luis esta buscando trabajo? Esta disponible?',
    lang:            'es',
    mustMatchAll:    [/disponible/i, CONTACT_ROUTE],
    mustNotMatch:    /no est[aá] disponible|complexity/i,
    requiresSources: true,
  },
  {
    name:            'availability and contact (en)',
    ask:             'Is Luis available for hire? Is he looking for a job?',
    lang:            'en',
    mustMatchAll:    [/\bavailable\b/i, CONTACT_ROUTE],
    mustNotMatch:    /(?:not|n['’]t)(?: \w+)? available|complexity/i,
    requiresSources: true,
  },
];
