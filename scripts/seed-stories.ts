/**
 * Seed script: the stories behind Luis's work
 * Inserts what recruiters ask and the CV does not tell (ES + EN) into the
 * `documents` vector store: the hardest problem, rejected alternatives, a
 * mistake, the cost of LLMs. Without them the agent had no answer, told a
 * different story for each wording, or invented one.
 *
 * Every statement comes from a merged pull request or from the code of the
 * project it names. A chunk about one project opens with its CV heading, which
 * is how the prompt keeps each project's facts apart.
 *
 * Idempotent, like the other seeds.
 *
 * Usage:
 *   npm run seed:stories
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { seedSource } from './seed-source.ts';

export const SOURCE = 'profile-stories';

export const CONTENT: Record<'es' | 'en', string[]> = {
  es: [
    // voice-call-agent #53 and #57
    '### Voice Call Agent - El problema más difícil que ha resuelto Luis\n' +
    'El reto técnico más duro de Luis: que un agente de IA pueda escribir en datos reales sin inventar nada y sin ' +
    'volverse rígido para las personas. Su solución es repartir el trabajo: el modelo entiende y conversa; el código ' +
    'es dueño de los datos y de cada escritura. Paso a paso, en el agente telefónico que agenda citas en Cronix: ' +
    '1) Detectó el fallo: si el cliente decía "sí" encima de la lectura de la reserva, el agente la confirmaba sin ' +
    'que el cliente la hubiera escuchado completa. ' +
    '2) Probó silenciar al cliente durante la lectura y lo descartó al medirlo: 11 de 17 conversaciones de prueba se ' +
    'trababan. 3) Hizo que el código compruebe si la lectura se escuchó completa; si no, la repite y no agenda nada. ' +
    '4) Hizo que el código verifique que el cliente dijo de verdad el día pedido, y que lo pregunte cuando no fue así. ' +
    '5) Convirtió cada fallo en un caso de prueba permanente.',
    // motos-max-cordialidad #11
    '### Motosmax Cordialidad - Decisión técnica y alternativas que descartó (trade-offs)\n' +
    'El límite de 100 peticiones por hora por IP podía bloquear a usuarios legítimos: un taller entero comparte una ' +
    'sola IP y cada pantalla abierta hacía 120 por hora. Luis lo reprodujo en local y comparó cuatro caminos. Descartó subir solo el límite: el problema volvía al crecer el equipo. ' +
    'Descartó consultar con menos frecuencia: empeoraba el producto. Descartó pasar a WebSocket: el hosting gratuito ' +
    'suspende el proceso y cortaría las conexiones. Eligió contar por usuario y calcular el límite a partir del ' +
    'tráfico real de la aplicación, con una prueba que falla si ambos números se acercan.',
    // voice-call-agent #46 and #53
    '### Voice Call Agent - Decisiones técnicas y alternativas que descartó (trade-offs)\n' +
    'Luis decide midiendo y revierte lo que no mejora. Probó apagar el razonamiento del modelo y lo descartó: volvía a ' +
    'preguntar datos que el cliente ya había dado. Probó silenciar al cliente mientras el agente lee la reserva y lo ' +
    'descartó: 11 de 17 conversaciones de prueba se trababan. Prefirió que el código calcule la fecha a partir de las ' +
    'palabras del cliente en lugar de dejar que la calcule el modelo.',
    // CV, ibime-connect #20, this repository
    'Cómo controla Luis el costo de los modelos de lenguaje (tokens, presupuesto, inferencia). ' +
    'Baja el gasto evitando llamadas innecesarias. En IBIME Connect, los saludos se responden sin modelo, un ' +
    'clasificador por reglas y las respuestas directas de la base de datos también evitan llamarlo, los embeddings se guardan en caché en Redis y un control ' +
    'vigila el consumo por minuto y por día frente a la cuota. En Cronix, rutas deterministas resuelven la mayoría de ' +
    'los casos sin modelo. En Voice Call Agent estima el costo por llamada, unos 0,06 USD en llamadas de práctica ' +
    'de unos 2 minutos, sin contar la telefonía, y mide la calidad y la latencia. En este chat del portafolio usa primero un proveedor gratuito, guarda en caché las ' +
    'respuestas y deja uno de pago solo como respaldo.',
    // cmms-hidrobombas-merida #56
    '### CMMS Hidrobombas Mérida - Un error que le dejó una lección a Luis\n' +
    'El asistente de IA devolvía error 500 en producción mientras todas las pruebas estaban en verde. Luis encontró la ' +
    'causa: la prueba simulaba un componente de LangChain que no existía en ese módulo, así que daba por bueno un ' +
    'import roto. Corrigió el import y agregó una prueba que carga el módulo real, sin simularlo, para que falle el CI ' +
    'y no producción. La lección: una simulación que inventa la API que dice verificar no prueba nada.',
    // cronix #40
    '### Cronix - Un incidente en producción y cómo lo resolvió Luis\n' +
    'En octubre de 2026 la base de datos dejó de responder. Luis buscó qué la agotaba en lugar de solo reiniciarla: ' +
    'las pantallas del panel escuchaban los cambios de la base en tiempo real, y eso sumaba 1,17 millones de ' +
    'consultas internas, el mayor consumo de todos, y ayudó a agotarla. Quitó esas suscripciones de todo el panel y las reemplazó por avisos ' +
    'directos (Broadcast) que no pasan por la base, con consultas espaciadas donde bastaban, y lo cubrió con pruebas.',
    // CV
    'Cómo trabaja Luis con clientes que no son técnicos (de la necesidad del negocio al producto). ' +
    'Parte de cómo trabaja hoy la gente, no de la tecnología. En CMMS Hidrobombas Mérida la empresa inspeccionaba con ' +
    'una hoja de papel: la convirtió en un formulario guiado de 13 pasos que funciona sin señal, con firma en pantalla ' +
    'y PDF al final. En IBIME Connect priorizó el roadmap junto a bibliotecarios y el área de informática. En Motosmax ' +
    'Cordialidad entregó por fases y llevó el agente a WhatsApp, donde ya estaban los clientes del taller. Cada cambio ' +
    'parte de una especificación escrita antes de programar.',
    // cmms-hidrobombas-merida #17 and SECURITY.md
    '### CMMS Hidrobombas Mérida - Seguridad y protección de datos\n' +
    'El acceso se controla en dos capas: el rol del usuario y la pertenencia de cada dato. Un técnico solo ve sus ' +
    'reportes y los equipos que tiene asignados; cualquier otro acceso directo recibe un 403. Las sesiones usan JWT ' +
    'con tokens de renovación que cambian en cada uso y se revocan en el servidor al cerrar sesión, y las contraseñas ' +
    'se guardan con bcrypt. Hay límites de peticiones por área, y todos los endpoints del asistente de IA exigen ' +
    'autenticación y tienen su propio límite.',
    // motos-max-cordialidad: agents/admin/{agent,prompts}.py and #16
    '### Motosmax Cordialidad - Cómo evita que el agente invente datos y que se venda stock dos veces\n' +
    'El asistente administrativo primero clasifica la pregunta, después el código consulta los datos reales del taller ' +
    'y solo entonces el modelo redacta con esos datos. Una orden de compra solo se genera como borrador, y un "sí" ' +
    'cuenta únicamente si el agente acababa de proponerla. En el inventario, Luis corrigió una condición de carrera ' +
    'que podía vender dos veces el mismo repuesto: cada cambio de stock bloquea la fila y ocurre en una sola ' +
    'transacción, todo o nada.',
    // Told by Luis on 2026-12-27
    'Qué le cuesta a Luis, su debilidad como ingeniero y qué está mejorando. ' +
    'Tendía a hacer cambios demasiado grandes: en Cronix integró pull requests de más de 38.000 líneas, muy difíciles ' +
    'de revisar. Hoy divide el trabajo en entregas pequeñas, cada una con sus pruebas. También sigue mejorando su ' +
    'inglés hablado: lee y escribe textos técnicos con soltura, y practica la conversación.',
    // Approved by Luis on 2026-12-27
    'Motivación profesional de Luis: por qué eligió la ingeniería de IA y hacia dónde orienta su carrera. ' +
    'A Luis le interesa el problema que aparece después de conectar un modelo de IA: lograr que sea preciso y confiable ' +
    'cuando trabaja con datos reales. Su enfoque es el de un ingeniero de backend: entender a fondo la lógica de negocio ' +
    'y construir la arquitectura interna que sostiene el producto. Disfruta hacerse cargo de un producto completo, desde ' +
    'el problema del cliente hasta su puesta en producción. Orienta su carrera hacia AI Engineer y Forward Deployed ' +
    'Engineer, roles que unen ingeniería, criterio de negocio y trabajo directo con el cliente.',
  ],
  en: [
    '### Voice Call Agent - The hardest problem Luis has solved\n' +
    'Luis\'s toughest technical challenge: letting an AI agent write to real data without making anything up and ' +
    'without becoming rigid for people. His solution is to split the work: the model understands and converses; the ' +
    'code owns the data and every write. Step by step, in the phone agent that books appointments in Cronix: ' +
    '1) He found the failure: if the caller said "yes" over the read-back of the booking, the agent confirmed it ' +
    'although the caller had not heard it in full. ' +
    '2) He tried muting the caller during the read-back and rejected it after measuring: 11 of 17 test conversations ' +
    'stalled. 3) He made the code check whether the read-back was heard in full; if not, it repeats it and books ' +
    'nothing. 4) He made the code verify that the caller really said the requested day, and ask for it when they did ' +
    'not. 5) He turned each failure into a permanent test case.',
    '### Motosmax Cordialidad - A technical decision and the alternatives he rejected (trade-offs)\n' +
    'A limit of 100 requests per hour per IP could block legitimate users: a whole workshop shares one IP and each open ' +
    'screen made 120 per hour. Luis reproduced it locally and compared four options. He rejected only raising the limit: the problem came back as the team grew. He rejected ' +
    'polling less often: it made the product worse. He rejected moving to WebSocket: the free hosting suspends the ' +
    'process and would drop the connections. He chose to count per user and to derive the limit from the real traffic ' +
    'of the application, with a test that fails if the two numbers get close.',
    '### Voice Call Agent - Technical decisions and the alternatives he rejected (trade-offs)\n' +
    'Luis decides by measuring and reverts what does not improve. He tried turning the model\'s reasoning off and ' +
    'rejected it: it asked again for details the caller had already given. He tried muting the caller while the agent ' +
    'reads the booking back and rejected it: 11 of 17 test conversations stalled. He chose to have the code work out ' +
    'the date from the caller\'s words instead of letting the model do it.',
    'How Luis controls the cost of language models (tokens, budget, inference). ' +
    'He lowers spending by avoiding unnecessary calls. In IBIME Connect, greetings are answered without a model, a ' +
    'rule-based classifier and answers straight from the database also avoid calling it, embeddings are cached in Redis, and a control watches usage per minute ' +
    'and per day against the quota. In Cronix, deterministic routes solve most cases without a model. In Voice Call ' +
    'Agent he estimates the cost per call, about 0.06 USD in practice calls of about 2 minutes, not counting ' +
    'telephony, and measures quality and latency. ' +
    'In this portfolio chat he uses a free provider first, caches the answers and keeps a paid one only as a backup.',
    '### CMMS Hidrobombas Merida - A mistake that taught Luis a lesson\n' +
    'The AI assistant returned error 500 in production while every test was green. Luis found the cause: the test ' +
    'simulated a LangChain component that did not exist in that module, so it accepted a broken import. He fixed the ' +
    'import and added a test that loads the real module, without simulating it, so that CI fails instead of ' +
    'production. The lesson: a mock that invents the API it claims to verify proves nothing.',
    '### Cronix - A production incident and how Luis solved it\n' +
    'In October 2026 the database stopped responding. Luis looked for what was exhausting it instead of only restarting ' +
    'it: the dashboard screens listened to database changes in real time, which added up to 1.17 million ' +
    'internal queries, the largest consumer of all, and helped exhaust it. He removed those subscriptions from the whole dashboard and replaced them ' +
    'with direct messages (Broadcast) that do not go through the database, with spaced polling where it was enough, and ' +
    'covered it with tests.',
    'How Luis works with non-technical clients (from the business need to the product). ' +
    'He starts from how people work today, not from the technology. At CMMS Hidrobombas Merida the company inspected ' +
    'with a paper sheet: he turned it into a guided 13-step form that works without signal, with an on-screen ' +
    'signature and a PDF at the end. At IBIME Connect he prioritized the roadmap together with librarians and the IT ' +
    'area. At Motosmax Cordialidad he delivered in phases and brought the agent to WhatsApp, where the workshop\'s ' +
    'customers already were. Every change starts from a specification written before coding.',
    '### CMMS Hidrobombas Merida - Security and data protection\n' +
    'Access is controlled in two layers: the user\'s role and the ownership of each record. A technician only sees ' +
    'their own reports and the equipment assigned to them; any other direct access gets a 403. Sessions use JWT with ' +
    'refresh tokens that change on every use and are revoked on the server at logout, and passwords are stored with ' +
    'bcrypt. There are request limits per area, and every endpoint of the AI assistant requires authentication and has ' +
    'its own limit.',
    '### Motosmax Cordialidad - How it keeps the agent from making up data and stock from being sold twice\n' +
    'The back-office assistant first classifies the question, then the code queries the workshop\'s real data, and only ' +
    'then does the model write with that data. A purchase order is only created as a draft, and a "yes" counts only if ' +
    'the agent had just proposed it. In the inventory, Luis fixed a race condition that could sell the same part ' +
    'twice: every stock change locks the row and happens in a single transaction, all or nothing.',
    'What Luis finds hard, his weakness as an engineer and what he is improving. ' +
    'He used to make changes that were too large: in Cronix he merged pull requests of more than 38,000 lines, very hard ' +
    'to review. Today he splits the work into small deliveries, each with its tests. He also keeps improving his spoken ' +
    'English: he reads and writes technical texts with ease, and practices conversation.',
    'Luis\'s professional motivation: why he chose AI engineering and where he is taking his career. ' +
    'Luis is drawn to the problem that begins after an AI model is connected: making it accurate and reliable when it ' +
    'works with real data. He approaches it as a backend engineer, understanding the business logic in depth and ' +
    'building the internal architecture that supports the product. He enjoys owning a complete product, from the ' +
    'client\'s problem to production. He is steering his career toward AI Engineer and Forward Deployed Engineer roles, ' +
    'which combine engineering, business judgment and direct work with clients.',
  ],
};

if (import.meta.main) {
  await seedSource(SOURCE, CONTENT);
}
