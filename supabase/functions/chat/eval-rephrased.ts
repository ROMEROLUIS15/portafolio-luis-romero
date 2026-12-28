/**
 * The same 20 things a recruiter asks, in 4 wordings each, written by another
 * model, because the hand-written cases passed while these failed. The wording
 * must not change the answer. Data only: `scripts/eval-chat.ts --rephrased`.
 */

import { type EvalCase, HARDEST_STORY, UNCONSIDERED_STACKS } from './eval-cases.ts';

interface Topic {
  id:        string;
  checks:    Pick<EvalCase, 'mustMatch' | 'mustNotMatch' | 'mayAbstain'>;
  questions: [EvalCase['lang'], string][];
}

const TOPICS: Topic[] = [
  {
    // The same story for every wording; it used to be four different projects.
    id: 'hardest',
    checks: { mustMatch: HARDEST_STORY },
    questions: [
      ['es', 'Me dio curiosidad saber cual fue el reto mas picante que te toco destrabar y como lo fuiste manejando paso a paso'],
      ['es', 'che vi tu perfil y me dio intriga saber q fue lo mas dificil q resolviste tecnicamente y como lo hiciste'],
      ['en', 'I was imagining a scenario where everything breaks down; could you walk me through the most complex technical hurdle you\'ve cleared and your specific process for fixing it?'],
      ['en', 'hey loved the work whats the toughest technical bug or issue you ever faced and how did u solve it step by step'],
    ],
  },
  {
    id: 'weakness',
    checks: { mustMatch: /grandes|too large|38[.,]000|ingl[eé]s|english/i },
    questions: [
      ['es', 'Si tuvieras que elegir una habilidad técnica que hoy te saca canas verdes y quieres dominar este año, ¿cuál sería?'],
      ['es', 'che una consulta en que sentis q te falta pulir un poco mas el perfil actualmente?'],
      ['en', 'Imagine we look back at your stack in six months; what\'s the one area where you\'re currently pushing yourself to bridge a knowledge gap?'],
      ['en', 'what are u working on improving right now in your code'],
    ],
  },
  {
    id: 'halluc',
    checks: { mustMatch: /c[oó]digo|\bcode\b|determin|control|capas|layers|fragment|umbral|safeguard|guardrail/i },
    questions: [
      ['es', 'Me intriga mucho el enfoque que usaste para que el bot no se invente respuestas cuando no tiene la data a mano, ¿podemos charlar de eso?'],
      ['es', 'che vi lo de las alucinaciones del modelo esta muy bueno como lo limitaste tenes tiempo para un call?'],
      ['en', 'I was looking at your implementation for maintaining factual integrity and avoiding model hallucinations; I\'d love to hear how you handled the boundary cases.'],
      ['en', 'love how you kept the agent on track without it going rogue with fake info. you free to talk shop later?'],
    ],
  },
  {
    id: 'evals',
    checks: { mustMatch: /benchmark|evalua|DeepEval|golden|baseline|l[ií]nea base|evidenc|control/i },
    questions: [
      ['es', 'Me intriga mucho saber cómo determinas en tu flujo de trabajo que una respuesta del modelo realmente cumple con el estándar de calidad antes de mandarla a producción.'],
      ['es', 'che vi lo de los modelos como haces para darte cuenta si la respuesta q tira es buena o es cualquiera?'],
      ['en', 'I was looking at your implementation and I\'m curious about the specific framework or heuristics you rely on to validate that the agent\'s output is actually reliable.'],
      ['en', 'how do u actually know if the llm is giving a good answer or just hallucinating lol'],
    ],
  },
  {
    id: 'failure',
    checks: { mustMatch: /hidrobombas|cronix|LangChain|mock/i },
    questions: [
      ['es', 'Me intriga saber si alguna vez te tocó lidiar con un despliegue que salió mal y cómo hiciste para que no volviera a pasar.'],
      ['es', 'che vi que pusiste mucha experiencia pero contame alguna vez q se te haya roto algo groso en prod y q aprendiste'],
      ['en', 'I was looking through your work and wondered if you could walk me through a technical hurdle that didn\'t go as planned and how it shaped your approach now.'],
      ['en', 'ever had a major bug or something fail hard? curious what u learned from it'],
    ],
  },
  {
    id: 'lead',
    checks: { mustMatch: /IBIME/i, // "has not mentored" is the true answer.
      mustNotMatch: /(?<!\b(?:no|not|never|nunca|n[o']t)\b.{0,60})(?:mentore[oóa]|mentored)/i },
    questions: [
      ['es', 'Me intriga saber si en tus experiencias pasadas te ha tocado mentorear juniors o estar a cargo de la organización de algún squad'],
      ['es', 'che tenes experiencia manejando gente o equipos o siempre fuiste mas del lado tecnico'],
      ['en', 'I was looking at your career path and wondered if you\'ve ever had to step into a leadership role or coordinate a group of developers to hit a deadline'],
      ['en', 'have u led a team before or mostly individual contributor roles'],
    ],
  },
  {
    id: 'why',
    // Any concrete result counts: two correct answers named no company.
    checks: { mustMatch: /cronix|complexity|IBIME|Reclama tu empresa|anti.?hallucination|\bRAG\b|pull requests?|pruebas|tests/i },
    questions: [
      ['es', 'Me intriga saber qué te hace destacar sobre los demás perfiles que estamos revisando ahorita'],
      ['es', 'che y de cara a otros postulantes xq decis q te tendriamos q elegir a vos'],
      ['en', 'I\'m curious to hear your take on what sets your approach apart from other engineers with a similar stack'],
      ['en', 'why you over someone else for this role'],
    ],
  },
  {
    // It invented the stacks he had considered.
    id: 'tradeoff',
    checks: { mustMatch: /descart|reject|HyDE|ruled out|dismissed/i, mustNotMatch: UNCONSIDERED_STACKS },
    questions: [
      ['es', 'Me dio curiosidad entender el detrás de escena de tu elección de arquitectura, ¿hubo algún camino que descartaste por temas de escalabilidad?'],
      ['es', 'che vi q elegiste x stack pero q otras opciones tenias en mente y xq no fueron'],
      ['en', 'I was reading through your documentation and wondered what the trade-offs were when you were deciding between the different libraries available.'],
      ['en', 'what other tools did u consider before settling on this one'],
    ],
  },
  {
    id: 'incident',
    checks: { mustMatch: /cronix|base de datos|database|causa|cause|fallo/i },
    questions: [
      ['es', 'Me intriga saber cuál es tu plan de acción cuando se cae el servidor un domingo a las 3 de la mañana y sos el único disponible.'],
      ['es', 'che como te manejas cuando explota todo en prod y hay que fixear rapido'],
      ['en', 'I\'d love to hear about a time you faced a critical system failure right after a deployment and how you kept your cool to resolve it.'],
      ['en', 'how do u handle things when code breaks in live environment'],
    ],
  },
  {
    id: 'llmcost',
    checks: { mustMatch: /cach|regla|rule|determin/i },
    questions: [
      ['es', 'Me da curiosidad saber cómo manejas el tema de la infraestructura para que no se dispare el presupuesto cuando escalas los modelos.'],
      ['es', 'che vi lo que haces para que no salga tan cara la api de openai tenes un minuto?'],
      ['en', 'I was looking at your workflow and wondered how you balance output quality against token consumption in a production environment.'],
      ['en', 'hey how do u keep the inference costs so low? would love to chat'],
    ],
  },
  {
    id: 'slow',
    checks: { mustMatch: /cronix|complexity|motosmax|k6|observab|cause/i },
    questions: [
      ['es', 'Imagina que el servidor se nos cae en pleno lanzamiento por el tráfico, ¿cómo manejarías esa presión para estabilizarlo?'],
      ['es', 'che vi lo que haces y me dio curiosidad saber que herramientas usas cuando se te cuelga todo x la carga'],
      ['en', 'We are scaling rapidly and hitting bottlenecks, so I would love to hear your approach to diagnosing high latency under load.'],
      ['en', 'quick question how do u usually handle it when a system starts lagging or hitting limits'],
    ],
  },
  {
    id: 'client',
    checks: { mustMatch: /especificaci[oó]n|\bspec|papel|paper|formulario|form\b/i },
    questions: [
      ['es', 'Me da curiosidad saber cómo aterrizas los requerimientos cuando el cliente no tiene ni idea de tecnología pero sabe lo que quiere lograr de negocio.'],
      ['es', 'che me gusto tu perfil como haces para pasar de una idea medio en el aire de un cliente a algo que de verdad funcione'],
      ['en', 'I\'m interested in your process for bridging the gap between a founder\'s abstract vision and a fully functional technical architecture.'],
      ['en', 'hey love the portfolio how do u handle it when a client has zero tech background but needs a complex tool built'],
    ],
  },
  {
    id: 'security',
    checks: { mustMatch: /JWT|RLS|row.level|acceso|access|403|seguridad/i },
    questions: [
      ['es', 'Me intriga saber qué protocolos de seguridad priorizás para que no se filtre info sensible de los usuarios.'],
      ['es', 'che vi tu laburo y me dio curiosidad como manejas el tema de la privacidad y que no les hackeen nada'],
      ['en', 'I was considering how your architecture handles potential vulnerabilities to keep user records fully insulated from breaches.'],
      ['en', 'quick question how do u keep the backend secure so no one messes with the database'],
    ],
  },
  {
    id: 'rag',
    checks: { mustMatch: /pgvector|h[ií]brid|hybrid|umbral|re.?rank|fragment|chunk/i },
    questions: [
      ['es', 'Me intriga como manejaste la precision de las respuestas al conectar los documentos con el modelo, ¿tuviste muchos problemas de alucinaciones?'],
      ['es', 'che vi que laburaste con busqueda semantica como hiciste para que no tarde mil años en devolver los resultados'],
      ['en', 'I was looking at how you structured the retrieval process and I am curious about your strategy for optimizing the vector embeddings for domain-specific queries.'],
      ['en', 'howd you handle the chunking logic to keep the context relevant for the llm'],
    ],
  },
  {
    id: 'aiwork',
    checks: { mustMatch: /harness|gates|spec|control|agent/i },
    questions: [
      ['es', 'Me dio curiosidad ver c3mo integras asistentes virtuales en tu flujo sin que se ensucie el c3digo o se pierda el control de la arquitectura.'],
      ['es', 'che me copa como usas las ias para programar sin que sea un desastre el repo como haces'],
      ['en', 'I was looking at your stack and wondered how you manage the output of automated agents to ensure the technical debt doesn\'t spiral out of control.'],
      ['en', 'your workflow with ai agents looks clean how do u make sure the code quality stays high'],
    ],
  },
  {
    id: 'legacy',
    checks: { mustMatch: /audit|spec|prueba|test|equivalen/i },
    questions: [
      ['es', 'Me intriga saber qué pasos seguís cuando te toca heredar un código que es un desastre total y no tiene documentación para que no se rompa todo en el intento.'],
      ['es', 'che como te manejas si te tiran un repo re sucio y sin tests para refactorizar'],
      ['en', 'Imagine we\'re migrating a legacy system where the original devs left no trace; how do you approach untangling that logic while still delivering value?'],
      ['en', 'how do u deal with messy codebases'],
    ],
  },
  {
    id: 'debug',
    checks: { mustMatch: /cronix|hidrobombas|base de datos|database|mock|langchain/i },
    questions: [
      ['es', 'Me dio curiosidad ver cómo lograste aislar el origen del problema cuando todo parecía indicar que el error venía de otro lado.'],
      ['es', 'che como hiciste para encontrar la falla esa q no saltaba en los logs'],
      ['en', 'I\'d love to hear about the step-by-step process you used to pinpoint that specific bottleneck when the standard debugging tools weren\'t helping.'],
      ['en', 'howd u manage to track down the root cause of that one glitch'],
    ],
  },
  {
    id: 'concurrency',
    checks: { mustMatch: /bloque|lock|idempot|transac|duplicad/i },
    questions: [
      ['es', 'Me intriga como manejas el flujo cuando dos procesos intentan tocar la misma transaccion al mismo tiempo para que no se duplique nada.'],
      ['es', 'che como haces para q no se cobre dos veces lo mismo si entran dos clicks al hilo?'],
      ['en', 'I was looking at your architecture and wondered how you ensure data integrity when multiple concurrent requests hit a payment endpoint simultaneously.'],
      ['en', 'how do u stop double bookings if two people hit the button at the exact same time?'],
    ],
  },
  {
    id: 'english',
    // An answer overstated the level.
    checks: { mustMatch: /B1/i,
      mustNotMatch: /sin problemas|sin dificultad|c[oó]mod[oa]|fluid[oa]|fluidez|comfortabl[ey]|fluent(?:ly)?/i },
    questions: [
      ['es', 'Me surge la duda de cómo te manejás con el idioma para las reuniones diarias si te sumamos a una célula de desarrollo en Estados Unidos.'],
      ['es', 'che que onda tu ingles te sentis comodo para laburar remoto para afuera'],
      ['en', 'We have a position opening up with a North American client and I was wondering how you feel about jumping into an all-English environment from home.'],
      ['en', 'how is your english level? do u have experience working remote for us companies'],
    ],
  },
  {
    id: 'motivation',
    checks: { mustMatch: /precis|confiab|accura|reliab|l[oó]gica de negocio|business logic/i },
    questions: [
      ['es', 'Me intriga saber qué te hizo meterte de lleno en este mundo y hacia dónde estás apuntando ahora con tu carrera profesional.'],
      ['es', 'che vi lo q haces pero q onda porque elegiste esta rama y q tenes pensado a futuro'],
      ['en', 'I was looking at your background and wondered what specifically drew you to this field and what kind of challenges you\'re looking to tackle in your next role.'],
      ['en', 'curious why u went this route and what kind of stuff u want to build next'],
    ],
  },
];

export const REPHRASED: EvalCase[] = TOPICS.flatMap(({ id, checks, questions }) =>
  questions.map(([lang, ask], i): EvalCase => ({ name: `rephrased: ${id} ${i + 1} (${lang})`, ask, lang, ...checks }))
);
