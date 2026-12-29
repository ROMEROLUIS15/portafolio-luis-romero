/**
 * Seed script: the stories behind Luis's work
 * Inserts what recruiters ask and the CV does not tell (ES + EN) into the
 * `documents` vector store: the hardest problem, rejected alternatives, a
 * mistake, the cost of LLMs. Without them the agent had no answer, told a
 * different story for each wording, or invented one.
 *
 * Every statement comes from a merged pull request, from the code of the
 * project it names, or from Luis. A chunk about one project opens with its CV heading, which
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
    'En octubre de 2026 la base de datos dejó de responder. Este incidente no fue por un despliegue: se agotó su ' +
    'presupuesto de lectura y escritura en disco. Luis buscó qué la agotaba en lugar de solo reiniciarla: las ' +
    'pantallas del panel escuchaban los cambios de la base en tiempo real, y eso sumaba 1,17 millones de consultas ' +
    'internas, el mayor consumo de todos, y ayudó a agotarla. Quitó esas suscripciones de todo el panel y las ' +
    'reemplazó por avisos directos (Broadcast) que no pasan por la base, con consultas espaciadas donde bastaban, y ' +
    'lo cubrió con pruebas.',
    // CV
    'Cómo trabaja Luis con clientes que no son técnicos (de la necesidad del negocio al producto). ' +
    'Parte de cómo trabaja hoy la gente, no de la tecnología. En CMMS Hidrobombas Mérida la empresa inspeccionaba con ' +
    'una hoja de papel: la convirtió en un formulario guiado de 13 pasos que funciona sin señal, con firma en pantalla ' +
    'y PDF al final. En IBIME Connect priorizó el roadmap junto a bibliotecarios y el área de informática. En Motosmax ' +
    'Cordialidad entregó por fases y llevó el agente a WhatsApp, donde ya estaban los clientes del taller. Los ' +
    'proyectos nuevos y los cambios grandes parten de una especificación escrita antes de programar.',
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
    // cronix: fn_finalize_paypal_payment and app/api/webhooks/nowpayments
    '### Cronix - Cómo evita procesar dos veces el mismo pago\n' +
    'Cómo evita Cronix procesar dos veces el mismo pago. En PayPal, la base de datos bloquea la fila de la factura ' +
    'antes de confirmar el pago; si esa factura ya estaba pagada, no vuelve a extender el plan. En NOWPayments, los ' +
    'avisos pasan por una cola que descarta los repetidos del mismo pago y estado.',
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
    // Told by Luis on 2026-12-28; mobile-app-server #984 and #537, BACFAC-1065
    'Cómo responde Luis ante una caída del servidor o un incidente en producción, también de madrugada. Primero ' +
    'recupera el servicio: si la caída la causó un cambio reciente, vuelve a la versión anterior. Después busca la ' +
    'causa en registros y métricas, la corrige y agrega una prueba o una alerta. En Complexity (Proyecto Factory) ' +
    'operó y reforzó el despliegue automático en AWS (Auto Scaling con instance refresh): agregó un control que marca ' +
    'como fallido el despliegue si la aplicación no responde, y envió los registros de staging a CloudWatch para ' +
    'detectar caídas sin entrar a la máquina. Son mejoras del proceso de despliegue; aquí no se ' +
    'relata ningún despliegue fallido.',
    // Told by Luis on 2026-12-28
    'Inglés de Luis: nivel B1+ (intermedio). Lee y escribe textos técnicos con soltura. En una reunión sigue gran ' +
    'parte de la conversación: escuchar le resulta más fácil que hablar, y hablar es lo que está practicando.',
    // Told by Luis on 2026-12-28
    'Experiencia de Luis con equipos, liderazgo y mentoría. No ha sido mentor formal de desarrolladores junior; ha ' +
    'dado consejos puntuales. Su experiencia de liderazgo es la coordinación del desarrollo de software en IBIME ' +
    'Connect.',
    // Approved by Luis on 2026-12-28; from the CV and the documentation of each project
    'Técnicas que usa Luis para crear agentes de IA y cómo construye un agente de IA, proyecto por proyecto. En ' +
    'Cronix orquesta con un motor propio, sin framework; aplica enrutamiento determinista (el código resuelve las ' +
    'intenciones claras sin llamar al modelo) y tool calling restringido (el modelo solo ve las herramientas y los ' +
    'argumentos permitidos). También en Cronix evalúa con golden conversations, DeepEval y LLM-as-a-Judge, y bloquea ' +
    'el despliegue si el agente empeora, y observa trazas, tokens, latencia p50/p95 y errores con LangSmith. En ' +
    'IBIME Connect orquesta con un grafo de estado en LangGraph (un extractor, un validador y un corrector, con ' +
    'reintentos limitados) y usa RAG con embeddings en pgvector y umbral de similitud. En CMMS Hidrobombas Mérida ' +
    'combina varios grafos de LangGraph con RAG sobre el historial real de reportes. En Motosmax Cordialidad usa ' +
    'LangGraph con memoria de sesión. En Voice Call Agent guía la conversación con Pipecat Flows. También en Voice ' +
    'Call Agent evalúa el agente con un dataset golden de 29 casos, cada uno repetido 3 veces. En Complexity mide ' +
    'con evals y trazas en Langfuse. En el chat de este portafolio usa RAG con búsqueda híbrida (semántica y por ' +
    'palabras), Reciprocal Rank Fusion y re-ranking, reescribe la pregunta según la conversación, y pide salidas ' +
    'estructuradas con esquema JSON y fallback entre modelos y proveedores.',
    'Técnicas anti-alucinación de Luis: cómo evita que un agente de IA invente datos o actúe mal (guardrails). Modelo ' +
    'fuera del camino crítico: si el dato está en la base, responde el código (IBIME Connect, Cronix). Confirmation ' +
    'gate de dos turnos: las herramientas quedan bloqueadas hasta que el usuario confirma (agente de WhatsApp de ' +
    'Cronix). Filtro de argumentos: descarta los que el modelo agrega sin estar declarados (Cronix). Anclaje a lo ' +
    'dicho (grounding): cada nombre, teléfono, fecha y hora debe venir del usuario; si no, se rechaza (Cronix). ' +
    'Fechas calculadas por código, no por el modelo (Cronix). Resolución de entidades: comparación fonética y ' +
    'aproximada con umbral de 0,80; ante la duda, pregunta (agente de voz de Cronix). Deduplicación, aislamiento por ' +
    'negocio y reglas en la base de datos antes de escribir (Cronix). LLM-as-a-Judge: un segundo modelo revisa la ' +
    'operación y puede vetarla (Cronix). Guardrail de salida: detecta afirmaciones falsas y las reemplaza por un ' +
    'mensaje seguro (IBIME Connect). Cita de la fuente y acuerdo entre dos modelos para cada dato extraído ' +
    '(Complexity). Citas obligatorias y abstención: sin evidencia, no responde (el chat de este portafolio).',
    // Approved by Luis on 2026-12-28; from the CV, the pull requests and the code of each project
    'Cómo protege Luis los datos y la privacidad de los usuarios y cómo evita hackeos y accesos indebidos ' +
    '(seguridad), proyecto por proyecto. En Complexity llevó la seguridad a nivel de fila (RLS) de PostgreSQL de 0 a ' +
    '63 tablas, con pruebas pgTAP que bloquean el merge, y añadió rate limiting con Redis. En Cronix auditó su propia seguridad y descubrió que 13 ' +
    'funciones de base de datos permitían que un negocio leyera los datos de otro: reprodujo el ataque, lo cerró con ' +
    'una verificación de propiedad y lo cubrió con 206 pruebas de seguridad. En IBIME Connect bloqueó las escrituras ' +
    'anónimas en tablas sensibles y definió cuánto tiempo se conserva cada dato personal y cómo se borra. En Motosmax ' +
    'Cordialidad un rol de solo lectura podía cambiar la configuración del taller: Luis cerró esa escalada de ' +
    'privilegios con permisos por rol y una prueba. Aparte, en Motosmax Cordialidad el agente de IA se conecta con ' +
    'credenciales que expiran en 5 minutos y los campos sensibles van cifrados. En CMMS Hidrobombas Mérida cada ' +
    'técnico solo ve sus reportes y los equipos que tiene asignados.',
    'Cómo programa Luis con agentes de IA sin desordenar el repositorio ni perder el control del código. Luis dirige ' +
    'a los agentes, y revisa y aprueba cada cambio. Cada tarea va en su propio worktree de git, con agentes por rol: ' +
    'orquestador, implementador y validador. Los proyectos nuevos y los cambios grandes parten de una especificación; ' +
    'los cambios chicos no la llevan. El contexto queda en archivos de tareas en Markdown dentro del repositorio: lo ' +
    'que se pidió, lo decidido y lo que falta, para que cualquier LLM pueda retomar el trabajo. Antes de llegar a un ' +
    'pull request, cada cambio pasa por reglas de arquitectura y calidad, un control que pide evidencia de lo que ' +
    'afirma el agente y una validación independiente. Lo hace en Herdr, su entorno de desarrollo, con Gentle AI como ' +
    'capa de workflow y Engram como memoria de los agentes.',
    'Si Luis aprende rápido y se adapta a nuevas herramientas, lenguajes y tecnologías: lo muestran tres proyectos en ' +
    'los que aprendió una tecnología nueva y entregó algo funcionando con ella, Elasticsearch en el reto técnico de ' +
    'Complexity, Pipecat en Cronix y .NET 8 en el reto técnico de AHVA. Con Elasticsearch entregó un motor de ' +
    'búsqueda desplegado, con más de 500 tests, y con él entró al equipo de Complexity. Con Pipecat construyó un ' +
    'agente de voz que atiende el teléfono y agenda citas en tiempo real. Con .NET 8 entregó un portal web en ASP.NET ' +
    'Core con Clean Architecture y pruebas.',
    'Qué ha hecho Luis con código heredado, desordenado o sin documentación (legacy, auditoría, refactorización). En Complexity ' +
    'heredó un backend con módulos muy acoplados: lo auditó al llegar, presentó los hallazgos y dirigió el plan de ' +
    'remediación aprobado sin frenar el roadmap. En Complexity también refactorizó de forma incremental: bajó las ' +
    'dependencias circulares de 31 a 0 y llevó la lógica de negocio a casos de uso sobre arquitectura hexagonal. Como ' +
    'allí ningún pull request ejecutaba pruebas, construyó el pipeline que hoy valida cada cambio. En IBIME Connect ' +
    'reemplazó el sistema legacy (HTML/CSS) de una red pública de bibliotecas por una plataforma digital completa, ' +
    'que la institución adoptó como su plataforma oficial. En el hackathon ' +
    'Frontier BOG26 hizo ingeniería inversa de un servicio HTTP sin documentar: registró 84 experimentos, los ' +
    'convirtió en pruebas de equivalencia y comparó su réplica con el original, lo que destapó una regla de negocio ' +
    'oculta.',
    'Cómo hace Luis para que una búsqueda semántica o un RAG responda rápido (velocidad, latencia). En IBIME Connect ' +
    'guarda los embeddings en caché en Redis durante 24 horas, para no volver a calcular los de una consulta ' +
    'repetida. En el chat de este portafolio el embedding se calcula dentro de la misma función, sin una llamada ' +
    'externa, la búsqueda vectorial usa un índice HNSW, el re-ranking tiene un tiempo máximo y las respuestas se ' +
    'guardan en caché. Cada respuesta nueva se compara con sus fuentes antes de enviarse, y eso suma unos segundos; ' +
    'las repetidas salen de la caché.',
    'Trade-offs de Luis: herramientas, librerías y alternativas que comparó y descartó, proyecto por proyecto. En el ' +
    'chat de este portafolio escribió el pipeline a mano en lugar de usar un framework de orquestación, y descartó ' +
    'query rewrite, multi-query y HyDE para la búsqueda porque casi no respondían más preguntas y sumaban una llamada ' +
    'al modelo. En Motosmax Cordialidad descartó WebSocket porque el hosting gratuito suspende el proceso y cortaría ' +
    'las conexiones; eligió contar las peticiones por usuario. En Voice Call Agent descartó apagar el razonamiento ' +
    'del modelo y silenciar al cliente durante la lectura de la reserva, después de medir ambos.',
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
    'In October 2026 the database stopped responding. This incident was not caused by a deployment: its disk read and ' +
    'write budget ran out. Luis looked for what was exhausting it instead of only restarting it: the dashboard ' +
    'screens listened to database changes in real time, which added up to 1.17 million internal queries, the largest ' +
    'consumer of all, and helped exhaust it. He removed those subscriptions from the whole dashboard and replaced ' +
    'them with direct messages (Broadcast) that do not go through the database, with spaced polling where it was ' +
    'enough, and covered it with tests.',
    'How Luis works with non-technical clients (from the business need to the product). ' +
    'He starts from how people work today, not from the technology. At CMMS Hidrobombas Merida the company inspected ' +
    'with a paper sheet: he turned it into a guided 13-step form that works without signal, with an on-screen ' +
    'signature and a PDF at the end. At IBIME Connect he prioritized the roadmap together with librarians and the IT ' +
    'area. At Motosmax Cordialidad he delivered in phases and brought the agent to WhatsApp, where the workshop\'s ' +
    'customers already were. New projects and large changes start from a specification ' +
    'written before coding.',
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
    '### Cronix - How it avoids processing the same payment twice\n' +
    'How Cronix avoids processing the same payment twice. With PayPal, the database locks the invoice row before ' +
    'confirming the payment; if that invoice was already paid, it does not extend the plan again. With NOWPayments, ' +
    'notifications go through a queue that discards repeats of the same payment and status.',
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
    'How Luis responds to a server outage or a production incident, also in the middle of the night. He first ' +
    'restores the service: if a recent change caused the outage, he goes back to the previous version. Then he looks ' +
    'for the cause in logs and metrics, fixes it and adds a test or an alert. At Complexity (Factory project) he ' +
    'operated and strengthened the automatic deployment on AWS (Auto Scaling with instance refresh): he added a check ' +
    'that marks the deployment as failed if the application does not answer, and sent the staging logs to CloudWatch ' +
    'to detect outages without entering the machine. These are improvements to the deployment ' +
    'process; no failed deployment is described here.',
    'Luis\'s English: B1+ level (intermediate). He reads and writes technical texts with ease. In a meeting he follows ' +
    'much of the conversation: listening is easier for him than speaking, and speaking is what he is practicing.',
    'Luis\'s experience with teams, leadership and mentoring. He has not been a formal mentor of junior developers; he ' +
    'has given occasional advice. His leadership experience is coordinating software development at IBIME Connect.',
    'Techniques Luis uses to create AI agents and how he builds an AI agent, project by project. In Cronix he ' +
    'orchestrates with his own engine, without a framework; he applies deterministic routing (the code solves clear ' +
    'intents without calling the model) and restricted tool calling (the model only sees the allowed tools and ' +
    'arguments). Also in Cronix he evaluates with golden conversations, DeepEval and LLM-as-a-Judge, and blocks the ' +
    'deployment if the agent gets worse, and he observes traces, tokens, p50/p95 latency and errors with LangSmith. ' +
    'At IBIME Connect he orchestrates with a state graph in LangGraph (an extractor, a validator and a corrector, ' +
    'with bounded retries) and uses RAG with embeddings in pgvector and a similarity threshold. In CMMS Hidrobombas ' +
    'Merida he combines several LangGraph graphs with RAG over the real history of reports. In Motosmax Cordialidad ' +
    'he uses LangGraph with session memory. In Voice Call Agent he guides the conversation with Pipecat Flows. Also ' +
    'in Voice Call Agent he evaluates the agent with a golden dataset of 29 cases, each repeated 3 times. At ' +
    'Complexity he measures with evals and traces in Langfuse. In this portfolio chat he uses RAG with hybrid search ' +
    '(semantic and by words), Reciprocal Rank Fusion and re-ranking, rewrites the question from the conversation, ' +
    'and asks for structured outputs with a JSON schema and fallback between models and providers.',
    'Luis\'s anti-hallucination techniques: how he keeps an AI agent from making up data or acting wrongly ' +
    '(guardrails). Model out of the critical path: if the fact is in the database, the code answers (IBIME Connect, ' +
    'Cronix). Two-turn confirmation gate: the tools stay blocked until the user confirms (Cronix WhatsApp agent). ' +
    'Argument filter: drops the ones the model adds without being declared (Cronix). Grounding in what was said: ' +
    'every name, phone, date and time must come from the user; otherwise it is rejected (Cronix). Dates computed by ' +
    'code, not by the model (Cronix). Entity resolution: phonetic and fuzzy matching with a 0.80 threshold; when in ' +
    'doubt, it asks (Cronix voice agent). Deduplication, isolation per business and rules in the database before ' +
    'writing (Cronix). LLM-as-a-Judge: a second model reviews the operation and can veto it (Cronix). Output ' +
    'guardrail: detects false claims and replaces them with a safe message (IBIME Connect). Source citation and ' +
    'agreement between two models for each extracted fact (Complexity). Mandatory citations and abstention: without ' +
    'evidence, it does not answer (this portfolio chat).',
    'How Luis protects users\' data and privacy and prevents hacking and improper access (security), project by ' +
    'project. At Complexity he took PostgreSQL row-level security (RLS) from 0 to 63 tables, with pgTAP tests that ' +
    'block the merge, and added rate limiting with Redis. In Cronix he audited his own security and discovered that 13 database functions let one ' +
    'business read another\'s data: he reproduced the attack, closed it with an ownership check and covered it with ' +
    '206 security tests. At IBIME Connect he blocked anonymous writes to sensitive tables and defined how long each ' +
    'piece of personal data is kept and how it is deleted. In Motosmax Cordialidad a read-only role could change the ' +
    'workshop\'s settings: Luis closed that privilege escalation with permissions by role and a test. Separately, in ' +
    'Motosmax Cordialidad the AI agent connects with credentials that expire in 5 minutes and sensitive fields are ' +
    'encrypted. In CMMS Hidrobombas Merida each technician only sees their own reports and the equipment assigned to ' +
    'them.',
    'How Luis codes with AI agents without making a mess of the repository or losing control of the code. Luis ' +
    'directs the agents, and reviews and approves every change. Each task goes in its own git worktree, with agents ' +
    'by role: orchestrator, implementer and validator. New projects and large changes start from a specification; ' +
    'small changes do not have one. The context stays in Markdown task files inside the repository: what was asked, ' +
    'what was decided and what is missing, so that any LLM can resume the work. Before reaching a pull request, every ' +
    'change goes through architecture and quality rules, a check that asks for evidence of what the agent claims and ' +
    'an independent validation. He does it in Herdr, his development environment, with Gentle AI as the workflow ' +
    'layer and Engram as the agents\' memory.',
    'Whether Luis learns fast and adapts to new tools, languages and technologies: three projects show it, in which ' +
    'he learned a new technology and delivered something working with it, Elasticsearch in the Complexity technical ' +
    'challenge, Pipecat in Cronix and .NET 8 in the AHVA technical challenge. With Elasticsearch he delivered a ' +
    'deployed search engine with more than 500 tests, which got him into the Complexity team. With Pipecat he built a ' +
    'voice agent that answers the phone and books appointments in real time. With .NET 8 he delivered a web portal in ' +
    'ASP.NET Core with Clean Architecture and tests.',
    'What Luis has done with inherited, messy or undocumented code (legacy, auditing, refactoring). At Complexity he inherited ' +
    'a backend with tightly coupled modules: he audited it on arrival, presented the findings and led the approved ' +
    'remediation plan without stopping the roadmap. Also at Complexity he refactored incrementally: he took circular ' +
    'dependencies from 31 to 0 and moved the business logic to use cases on a hexagonal architecture. As no pull ' +
    'request was running tests there, he built the pipeline that validates every change today. At IBIME Connect he replaced a ' +
    'public library network\'s legacy HTML/CSS system with a complete digital platform, which the institution ' +
    'adopted as its official platform. At the Frontier BOG26 ' +
    'hackathon he reverse-engineered an undocumented HTTP service: he recorded 84 experiments, turned them into ' +
    'equivalence tests and compared his replica with the original, which uncovered a hidden business rule.',
    'How Luis makes a semantic search or a RAG answer fast (speed, latency). At IBIME Connect he caches embeddings in ' +
    'Redis for 24 hours, so that those of a repeated query are not computed again. In this portfolio chat the ' +
    'embedding is computed inside the same function, without an external call, the vector search uses an HNSW index, ' +
    're-ranking has a time limit and the answers are cached. Each new answer is compared with its sources before it ' +
    'is sent, which adds a few seconds; repeated ones come from the cache.',
    'Luis\'s trade-offs: tools, libraries and alternatives he compared and rejected, project by project. In this ' +
    'portfolio chat he wrote the pipeline by hand instead of using an orchestration framework, and rejected query ' +
    'rewriting, multi-query and HyDE for the search because they answered hardly any more questions and added a model ' +
    'call. In Motosmax Cordialidad he rejected WebSocket because the free hosting suspends the process and would drop ' +
    'the connections; he chose to count requests per user. In Voice Call Agent he rejected turning the model\'s ' +
    'reasoning off and muting the caller during the read-back of the booking, after measuring both.',
  ],
};

if (import.meta.main) {
  await seedSource(SOURCE, CONTENT);
}
