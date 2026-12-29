# Luis Romero — AI Engineer & Backend Developer

Portfolio personal de [Luis Romero](https://www.linkedin.com/in/hernandezrs955),
AI Engineer y Backend Developer con base en Mérida, Venezuela. Construido con
HTML/CSS/JS vanilla — sin frameworks. Incluye un **agente conversacional RAG**
embebido en producción, un terminal interactivo CLI, y estadísticas en vivo de
[Cronix](https://cronix-app.vercel.app) sincronizadas automáticamente desde su
repositorio via GitHub Actions.

🌐 **Demo en vivo:** [portafolio-luis-romero.vercel.app](https://portafolio-luis-romero.vercel.app) (EN) · `/spanish/index.html` (ES)

## AI Engineering Highlights

Más allá de un portafolio estático, el asistente embebido resuelve un pipeline RAG completo en producción sobre planes gratuitos, con un respaldo opcional de pago por uso:

- **Sin frameworks de orquestación:** sin LangChain ni LlamaIndex; todo el pipeline corre en TypeScript/Deno sobre Supabase Edge Functions (`gte-small` 384 dims en proceso + Groq + respaldo opcional de pago en OpenRouter).
- **Búsqueda híbrida real en SQL (`pgvector` + FTS + RRF):** combina similitud coseno (HNSW) y búsqueda léxica bilingüe (`tsvector` + GIN) mediante *Reciprocal Rank Fusion* (`k = 60`), preservando siempre el mejor candidato vectorial, con cortes previos al modelo (coseno `0.75` y puntaje del reordenador `0.33`).
- **Grounding estricto:** salida estructurada con allowlist de citas reales, chips verificables en la UI, caché selectiva (`213 ms` promedio en hit vs `1066 ms` en inferencia primaria en telemetría de producción) y registro privado de preguntas, borrado a los 90 días.
- **Consistencia transaccional en vivo:** sincronización automática por webhook desde el repo de Cronix con RPCs atómicas en Postgres (`READ COMMITTED` + *advisory locks*) y tokens de generación (`012`) que rechazan escrituras tardías en caché.
- **Verificación multi-capa:** 13 propiedades formales (Spec-Driven Development), *property-based testing* (`fast-check`), pruebas SQL reales en Postgres (`pgTAP`), smoke/carga offline y evaluación E2E desplegada con *LLM-as-judge*.

---

## Tabla de contenidos

- [AI Engineering Highlights](#ai-engineering-highlights)
- [Demo en vivo](#demo-en-vivo)
- [Características](#características)
- [Arquitectura del agente conversacional](#arquitectura-del-agente-conversacional)
- [Estructura del proyecto](#estructura-del-proyecto)
- [Stack tecnológico](#stack-tecnológico)
- [Setup local](#setup-local)
- [Agente conversacional — Setup de infraestructura](#agente-conversacional--setup-de-infraestructura)
- [Tests](#tests)
- [GitHub Actions — Sincronización de Cronix Stats](#github-actions--sincronización-de-cronix-stats)
- [Spec-Driven Development](#spec-driven-development)
- [Variables de entorno](#variables-de-entorno)

---

## Demo en vivo

🌐 EN:
[portafolio-luis-romero.vercel.app](https://portafolio-luis-romero.vercel.app)\
🌐 ES: `/spanish/index.html`

---

## Características

### Portafolio

- **Bilingüe** — versión completa en inglés (`/`) y español (`/spanish`)
- **Dark / Light mode** con persistencia en `localStorage`
- **Secciones**: Hero, About, Experience (timeline), Projects, Cronix Live
  Stats, Terminal CLI, Contact
- **CV descargable** en PDF (perfiles Full Stack, AI Engineer y Backend en EN y
  ES) vía modal
- **Responsive** — mobile-first, breakpoints en 600 / 768 / 900 / 1024 / 1280px
- **Scroll reveal** con `IntersectionObserver` — sin librerías externas
- **Formulario de contacto** via [FormSubmit](https://formsubmit.co) — sin
  backend propio

### Agente conversacional RAG

- **Burbuja flotante** en esquina inferior derecha, presente en ambas versiones
  del portafolio
- **Pipeline RAG completo**: query → embedding → búsqueda vectorial → LLM →
  respuesta con fuentes
- **Bilingüe**: detecta `document.documentElement.lang` en el momento exacto del
  envío
- **Anti-hallucination**: el LLM solo responde usando los chunks recuperados del
  vector store
- **Rate limiting**: 10 req/min por IP con ventana deslizante
- **Retry exponencial**: 2 reintentos (1s, 2s) ante errores 5xx o timeout
- **Privacidad**: la pregunta se guarda hasta 90 días, visible solo para quien
  administra el proyecto, y el widget lo avisa; las respuestas no se guardan en
  el registro
- **Fallback graceful**: mensaje de contacto directo si el agente no está
  disponible

### Cronix Live Stats

- Métricas reales de Cronix cargadas desde `cronix-stats.json`
- Changelog de los últimos 9 commits del proyecto
- Diagrama interactivo de la arquitectura anti-alucinación de 6 capas
- Actualización automática via GitHub Actions webhook desde el repo de Cronix

### Terminal CLI interactivo

Comandos disponibles: `help`, `ls`, `dir`, `whoami`, `skills`, `experience`,
`projects`, `cronix`, `contact`, `open [github|linkedin|cronix|whatsapp]`,
`clear`, `exit`. Ver referencia completa en
[TERMINAL_COMMANDS.md](./TERMINAL_COMMANDS.md).

---

## Arquitectura del agente conversacional

El agente es un sistema RAG (Retrieval-Augmented Generation) con dos capas:

```mermaid
flowchart TD
    V["Visitor (chat-widget.js IIFE EN/ES)"] -->|"POST /functions/v1/chat"| G["CORS + UUID v4 + Mensajes 1-1000 chars"]
    G --> RL["Rate Limit 10/min/IP (check_rate_limit RPC)"]
    RL --> MEM["Con historial: un modelo reescribe la pregunta como pregunta completa"]
    MEM --> C{"Hit en chat_cache?"}
    C -->|"Si"| R1["Respuesta instantanea + chips"]
    C -->|"No"| E["Embedding gte-small 384 dims + token cronix_generation"]
    E --> H["Hybrid Search: pgvector HNSW + tsvector GIN + RRF (18 con reordenador, 6 sin el)"]
    H --> T{"max similarity >= 0.75?"}
    T -->|"No"| FB["Abstencion limpia sin llamar al LLM"]
    T -->|"Si"| RR["Reordenamiento opcional: Voyage, luego OpenRouter; quedan 6"]
    RR --> S{"Mejor puntaje >= 0.33?"}
    S -->|"No"| FB
    S -->|"Si o sin puntaje"| GR{"Grader: alguna fuente responde, con una oración real?"}
    GR -->|"No"| FB
    GR -->|"Si, solo las aprobadas"| LLM["Groq (120b/20b) u OpenRouter fallback + allowlist citas"]
    LLM --> W["Cache selectiva con fencing 012 + Registro privado de la pregunta"]
    W --> R2["Respuesta + chips de fuentes verificadas"]
```

```
Visitor
  │
  ▼
chat-widget.js          ← Vanilla JS IIFE, burbuja flotante, i18n EN/ES
  │  POST /functions/v1/chat
  │  Headers: X-Session-Token (UUID v4)
  │  Body: { message, lang, history? }
  ▼
Edge Function (Deno)    ← Supabase, serverless, runs on Deno
  │
  ├─ CORS validation    ← Origen permitido en ALLOWED_ORIGINS
  ├─ Session token      ← UUID v4 RFC 4122
  ├─ Message validation ← 1–1000 caracteres
  ├─ Idioma             ← El del mensaje (language.ts: palabras gramaticales y detector ELD); si no se distingue, el de la página
  ├─ Rate limiting      ← 10 req/min/IP vía RPC atómica check_rate_limit()
  ├─ Memoria            ← Solo con historial: una llamada corta reescribe la pregunta; el generador no ve el historial
  ├─ Cache lookup       ← sha256(namespace + lang + normalized), hit corta el pipeline
  ├─ Embedding + token  ← gte-small en proceso (fallback HTTP a embed) + get_cronix_cache_generation()
  ├─ Hybrid search      ← match_documents_hybrid() RPC (pgvector + FTS + RRF con el mejor candidato vectorial; 18 si hay reordenador, 6 si no)
  │   └─ Threshold 0.75 ← Si max(similarity) < 0.75 → fallback sin LLM
  ├─ Re-ranking         ← Opcional: Voyage y luego OpenRouter (rerank-3), quedan 6; si fallan, los primeros 6 híbridos
  │   └─ Puntaje 0.33   ← Si el mejor puntaje del reordenador es menor → fallback sin LLM
  ├─ Grader             ← Una llamada: señala las oraciones que responden en cada fragmento; el código verifica los números. Sin fuentes aprobadas → fallback
  ├─ Ruta               ← Si la pregunta pide su criterio y hay un criterio (profile-criteria) aprobado: respuesta por partes
  ├─ System prompt      ← Instrucciones anti-alucinación + solo los chunks aprobados
  ├─ LLM                ← Groq a temperatura 0, con OpenRouter como respaldo opcional (limpieza de fences JSON y falsas abstenciones)
  ├─ Control            ← Compara la respuesta con sus fuentes y corrige lo que sobra, dentro del mismo plazo
  ├─ Cache (async)      ← Respuestas con fuentes (7 días) y el fallback fijo (1 día); el trigger 012 rechaza escrituras tardías de Cronix
  ├─ Log (async)        ← pregunta (y la reescrita) + SHA-256 + outcome/provider/model/cited_count + decisión completa en chat_logs
  └─ Response           ← { answer: string, sources: string[] }
```

### Base de conocimiento

El almacén vectorial contiene estas fuentes lógicas:

| Fuente (`metadata.source`) | Idioma  | Origen                              | Cómo se actualiza                                  |
| -------------------------- | ------- | ----------------------------------- | -------------------------------------------------- |
| `LuisRomero_CV_ATS_EN.md`  | EN      | CV Markdown local (en `.gitignore`) | `npm run ingest`                                   |
| `LuisRomero_CV_ATS_ES.md`  | ES      | CV Markdown local (en `.gitignore`) | `npm run ingest`                                   |
| `cronix-stats.json`        | EN y ES | Métricas de Cronix en el repo       | `npm run ingest` (o automático vía GitHub Actions) |
| `profile-overview`         | EN y ES | `scripts/seed-profile.ts`           | `npm run seed:profile`                             |
| `profile-availability`     | EN y ES | `scripts/seed-availability.ts`      | `npm run seed:availability`                        |
| `profile-contact`          | EN y ES | `scripts/seed-contact.ts`           | `npm run seed:contact`                             |
| `profile-chat`             | EN y ES | `scripts/seed-chat.ts`              | `npm run seed:chat`                                |
| `profile-stories`          | EN y ES | `scripts/seed-stories.ts`           | `npm run seed:stories`                             |
| `profile-criteria`         | EN y ES | `scripts/seed-criteria.ts`          | `npm run seed:criteria`                            |

Para los CVs en Markdown, `scripts/ingest-content.ts` corta secciones largas por
viñetas completas (`SECTION_MAX_CHARS = 1200`) repitiendo encabezado y
metadatos, y divide las habilidades en bloques temáticos
(`SKILLS_MAX_CHARS = 1050`). Para texto plano o `cronix-stats.json` usa una
ventana de 350 tokens estimados con solapamiento de 40.

### Propiedades de corrección verificadas

El diseño del agente define 13 propiedades formales de corrección. Las críticas,
verificadas con property-based testing (fast-check):

| #  | Propiedad                                                                                 | Verifica     |
| -- | ----------------------------------------------------------------------------------------- | ------------ |
| 1  | Mensajes fuera de rango (vacío o >1000 caracteres) → HTTP 422, sin llamar al LLM          | Req 4.4      |
| 3  | Session token inválido → HTTP 400 en todo caso                                            | Req 4.3      |
| 4  | Si max(similarity) < 0.75 → fallback sin invocar LLM                                      | Req 3.2, 3.3 |
| 5  | System prompt refleja el idioma de la petición                                            | Req 6.1, 6.2 |
| 6  | System prompt siempre contiene instrucciones de restricción sobre Luis Romero             | Req 3.4      |
| 7  | El texto de la pregunta solo en `chat_logs.question`, hasta 90 días                       | Req 8.2      |
| 10 | Sugerencias ocultas tras primer intercambio                                               | Req 7.5      |
| 11 | Exactamente 3 intentos antes de mostrar fallback definitivo                               | Req 5.1, 5.4 |
| 13 | `lang` transmitido refleja `document.documentElement.lang` en el momento exacto del envío | Req 6.3      |

---

## Estructura del proyecto

```
portafolio_lerh/
│
├── index.html                          # Versión EN
├── spanish/
│   └── index.html                      # Versión ES
│
├── assets/
│   ├── css/
│   │   ├── style.css                   # Estilos principales + variables CSS
│   │   ├── terminal.css                # Terminal CLI
│   │   ├── casestudy.css               # Drawer case study Cronix
│   │   ├── cronix-live.css             # Sección Cronix Live Stats
│   │   └── chat-widget.css             # Agente conversacional
│   ├── js/
│   │   ├── main.js                     # Nav, dark mode, scroll reveal, typed.js
│   │   ├── terminal.js                 # Terminal CLI interactivo
│   │   ├── casestudy.js                # Drawer case study Cronix
│   │   ├── cronix-live.js              # Métricas + AI diagram desde cronix-stats.json
│   │   ├── chat-widget.js              # Agente conversacional (IIFE vanilla JS)
│   │   └── chat-widget.test.js         # Pruebas del widget con Vitest
│   ├── cv/
│   │   ├── LuisRomero_AIEngineer-FullStack_2026_EN.pdf
│   │   ├── LuisRomero_AIEngineer-FullStack_2026_ES.pdf
│   │   ├── LuisRomero_AIEngineer_2026_EN.pdf
│   │   ├── LuisRomero_AIEngineer_2026_ES.pdf
│   │   ├── LuisRomero_Backend-AIEngineer_2026_EN.pdf
│   │   └── LuisRomero_Backend-AIEngineer_2026_ES.pdf
│   └── images/
│       ├── profile-without-bg.png
│       ├── cronix.jpeg
│       ├── cmms hidrobombas merida.jpeg
│       ├── ibime-connet.jpeg
│       ├── motosmax cordialidad foto.jpeg
│       ├── x clone-reto tecnico.jpeg
│       └── logo rl.jpeg
│
├── supabase/
│   ├── functions/
│   │   ├── deno.json                         # Alcance de Deno para functions/ y scripts/
│   │   ├── embed/
│   │   │   └── index.ts                      # Edge Function — gte-small (384 dims)
│   │   └── chat/
│   │       ├── index.ts                      # Edge Function — wiring: env, clientes, orquestación
│   │       ├── lib.ts                        # Lógica pura, sin efectos de módulo — lo que se testea
│   │       ├── language.ts                   # Idioma del mensaje: palabras gramaticales + detector estadístico ELD
│   │       ├── structured-answer.ts          # Validación estructurada, citas y abstenciones
│   │       ├── chat.test.ts                  # Pruebas unitarias y de propiedades en Deno
│   │       ├── local-smoke.test.ts           # Smoke y línea base offline del handler real
│   │       ├── local-load.test.ts            # Carga escalonada, ráfaga y recuperación offline
│   │       ├── e2e.test.ts                   # Pruebas E2E contra el proyecto desplegado
│   │       ├── response.node-test.mjs        # Pruebas Node de respuestas y telemetría
│   │       └── .env.example                  # Variables de entorno para desarrollo local
│   ├── migrations/
│   │   ├── 001_create_documents.sql          # Tabla vector store + HNSW index + RLS
│   │   ├── 002_create_rate_limits_and_logs.sql # Rate limiting + observabilidad
│   │   ├── 003_match_documents_fn.sql        # RPC match_documents con prioridad por idioma
│   │   ├── 004_create_chat_cache.sql         # Caché de respuestas con TTL
│   │   ├── 005_enable_rls_rate_limits.sql    # RLS explícito en rate_limits
│   │   ├── 006_prioritize_cronix_stats.sql   # Estadísticas compartidas entre idiomas
│   │   ├── 007_hybrid_search.sql             # Columna fts GIN + RPC match_documents_hybrid (RRF)
│   │   ├── 008_preserve_hybrid_vector_candidate.sql # Conserva el mejor candidato vectorial
│   │   ├── 009_replace_profile_overview.sql  # Reemplazo atómico de profile-overview
│   │   ├── 010_hardening_and_observability.sql # Rate limit atómico, limpieza y telemetría chat_logs
│   │   ├── 011_replace_cronix_stats.sql      # Reemplazo atómico de Cronix + invalidación selectiva
│   │   ├── 012_fence_cronix_cache_writes.sql # Token cronix_generation y trigger anti-escritura tardía
│   │   ├── 013_fence_profile_metrics_cache_writes.sql # Fencing de caché de métricas del perfil
│   │   ├── 014_chat_attempt_observability.sql # Intentos por modelo y tiempos por fase en chat_logs
│   │   ├── 015_chat_failure_capture.sql      # Pregunta, origen del tráfico, fallas del widget y borrado a 90 días
│   │   ├── 016_chat_standalone_question.sql  # Pregunta reescrita de un seguimiento, con el mismo borrado
│   │   ├── 017_chat_retrieval_trace.sql      # Traza de la búsqueda, versiones de textos y salud del chat
│   │   └── 018_chat_decision.sql             # Decisión completa de cada pregunta, con el mismo borrado
│   ├── queries/
│   │   └── chat-health.sql                   # Consultas de solo lectura sobre la salud del chat
│   └── tests/
│       ├── chat_decision.test.sql            # pgTAP — decisión: privacidad y borrado a 90 días
│       ├── chat_retrieval_trace.test.sql     # pgTAP — traza, versiones de textos y reemplazo atómico
│       ├── cronix_cache_freshness.test.sql   # pgTAP — rechazo de escrituras tardías en chat_cache
│       ├── hardening_and_observability.test.sql # pgTAP — rate limit atómico, limpieza y chat_logs
│       ├── match_documents.test.sql          # pgTAP — prioridad por idioma y cronix-stats
│       ├── match_documents_hybrid.test.sql   # pgTAP — búsqueda híbrida y RRF
│       ├── replace_cronix_stats.test.sql     # pgTAP — reemplazo atómico Cronix e invalidación
│       ├── replace_profile_overview.test.sql # pgTAP — permisos y reversión del seed
│       ├── replace_profile_overview_isolation.test.sql # pgTAP — aislamiento READ COMMITTED
│       └── rls.test.sql                      # pgTAP — políticas RLS
│
├── scripts/
│   ├── ingest.ts                             # Deno — CLI de ingesta CV Markdown + cronix-stats
│   ├── ingest-content.ts                     # Chunking por viñetas/skills y filtro --source
│   ├── cronix-ingest.ts                      # Orquestación atómica de cronix-stats.json
│   ├── load-source.ts                        # Carga protegida: respaldo, medición y restauración
│   ├── release-chat.ts                       # Único camino para desplegar chat
│   ├── chat-health.ts                        # Alerta diaria sobre la salud del chat
│   ├── ingest.test.ts                        # Pruebas Deno de chunking, seed e ingesta Cronix
│   ├── cronix-workflow.node-test.mjs         # Pruebas Node del workflow update-cronix-stats.yml
│   ├── seed-availability.ts                  # Seed idempotente: situación laboral y ubicación
│   ├── seed-contact.ts                       # Seed idempotente: enlaces y canales de contacto
│   ├── seed-profile.ts                       # Seed atómico: resumen profesional bilingüe
│   └── dedupe-documents.ts                   # Utilidad de limpieza de filas duplicadas
│
├── .kiro/
│   └── specs/
│       └── portfolio-conversational-agent/
│           ├── requirements.md               # Requisitos funcionales con acceptance criteria
│           ├── design.md                     # Arquitectura, modelos, propiedades de corrección
│           └── tasks.md                      # Plan de implementación — 13 tareas, completadas
│
├── .github/
│   └── workflows/
│       ├── agent-eval.yml                    # Evaluación E2E + LLM-as-judge (manual)
│       ├── update-cronix-stats.yml           # Webhook desde repo Cronix → actualiza stats y pgvector
│       └── supabase-keepalive.yml            # Ping diario — evita que el free tier se pause
│
├── cronix-stats.json                         # Métricas en vivo de Cronix
├── deno.lock                                 # Dependencias Deno bloqueadas
├── .env.example                              # Plantilla de variables de entorno
├── .gitignore
├── package.json                              # Scripts de test, ingesta y migración
├── vitest.config.js                          # Config Vitest + jsdom
├── CHAT_AGENT_SETUP.md                       # Guía detallada de setup del agente
├── CRONIX_SETUP.md                           # Guía de webhook y sincronización desde Cronix
├── RAG_LOAD_TESTING.md                       # Guía de pruebas locales de carga y recuperación
├── TERMINAL_COMMANDS.md                      # Referencia de comandos de la terminal CLI
└── PENDIENTE_SETUP.md                        # Checklist histórico de setup inicial
```

---

## Stack tecnológico

### Portafolio

| Capa         | Tecnología                             |
| ------------ | -------------------------------------- |
| Frontend     | HTML5, CSS3, JavaScript ES2022 vanilla |
| Fuentes      | Inter + Space Grotesk (Google Fonts)   |
| Iconos       | Unicons, Font Awesome 6                |
| Animaciones  | CSS custom + IntersectionObserver API  |
| Formulario   | FormSubmit (sin backend)               |
| Typed effect | Typed.js 2.0                           |
| Deploy       | Vercel                                 |

### Agente conversacional

> **Sin frameworks de orquestación de IA.** El pipeline RAG completo está
> implementado desde cero: sin LangChain, sin LangGraph, sin LlamaIndex. Solo
> SDKs oficiales y `fetch` nativo de Deno llamando directamente a las APIs.
> Mismo patrón que Cronix.

| Capa            | Tecnología                                                                             |
| --------------- | -------------------------------------------------------------------------------------- |
| Widget frontend | Vanilla JS IIFE — zero dependencies                                                    |
| Edge Function   | Deno / TypeScript (Supabase) — pipeline RAG custom                                     |
| Embeddings      | Supabase `gte-small` — 384 dims (**gratis**) en proceso en `chat` (con fallback HTTP a `embed`) y vía `fetch` en ingesta/seeds |
| Vector DB       | PostgreSQL + pgvector, índice HNSW                                                     |
| LLM             | Groq `openai/gpt-oss-120b` y `openai/gpt-oss-20b`, con OpenRouter como respaldo opcional de pago |
| Rate limiting   | PostgreSQL `rate_limits` — ventana deslizante 60s vía RPC atómica `check_rate_limit()` |
| Logging         | PostgreSQL `chat_logs` — pregunta (90 días), SHA-256, RLS                              |
| Ingesta         | Script Deno — CV en Markdown y estadísticas en JSON, con `@supabase/supabase-js`       |

### Automatización

| Herramienta    | Uso                                                          |
| -------------- | ------------------------------------------------------------ |
| GitHub Actions | Webhook desde Cronix → actualiza `cronix-stats.json`         |
| GitHub Actions | Keep-alive diario contra Supabase (`supabase-keepalive.yml`) |

El free tier de Supabase pausa un proyecto tras ~7 días sin actividad. Un
proyecto pausado pierde su registro DNS y el widget falla con _"the agent is
currently unavailable"_ hasta restaurarlo a mano. El workflow ejecuta un
`SELECT` trivial sobre `documents` cada día: la consulta tiene que llegar a
Postgres para contar como actividad — la raíz de la API REST devuelve 401 y no
sirve.

Corre a diario, no semanalmente: GitHub retrasa los cron bajo carga y un
intervalo de 7 días no deja margen para una ejecución perdida. Falla en rojo
ante cualquier respuesta que no sea 200, para que un proyecto pausado se note.

> GitHub desactiva los workflows programados en repos sin actividad durante 60
> días. Si ocurre, se reactiva desde la pestaña Actions.

### Testing

| Herramienta    | Alcance                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| Vitest + jsdom | Chat Widget                                                                                               |
| Deno test      | Lógica de la Edge Function, chunking/ingesta, smoke local y E2E contra el proyecto desplegado             |
| Node test      | Respuestas estructuradas (`response.node-test.mjs`) y validación YAML del workflow (`cronix-workflow`)    |
| pgTAP          | RLS, búsqueda vectorial/híbrida, reemplazos atómicos (`profile-overview`, `cronix-stats`) y hardening     |
| fast-check     | Pruebas de propiedades del widget y la Edge Function                                                      |

```bash
npm test                                                                            # widget (Vitest)
npm run test:edge                                                                   # edge function + ingesta (Deno)
npm run test:db                                                                     # pgTAP — requiere `supabase start` (Docker)
npm run test:smoke:local                                                            # smoke y línea base locales con dependencias simuladas
npm run test:load:local                                                             # carga escalonada, ráfaga y recuperación offline
node --test scripts/cronix-workflow.node-test.mjs supabase/functions/chat/response.node-test.mjs # pruebas Node de workflow y respuestas
npm run test:e2e                                                                    # e2e — usa SUPABASE_URL del entorno
npm run test:all                                                                    # test + test:edge + test:db
```

El workflow `tests.yml` corre las pruebas del widget, de Deno, de smoke y de base de
datos en cada pull request y en `main`, sin secretos.

La lógica pura de la Edge Function vive en `supabase/functions/chat/lib.ts`, sin
efectos de módulo (no lee `Deno.env`, no crea clientes). `index.ts` la cablea al
runtime y `chat.test.ts` importa **exactamente las mismas funciones** — nada se
reimplementa del lado del test.

---

## Setup local

El portafolio es HTML estático — no requiere build.

```bash
git clone https://github.com/ROMEROLUIS15/portafolio-luis-romero.git
cd portafolio-luis-romero
```

Abre `index.html` directamente en el navegador, usa Live Server en VS Code, o
sirve el sitio localmente en `http://localhost:5502` (requiere Node.js 24):

```bash
npm ci
npm run dev
```

Para correr los tests del widget:

```bash
npm test
```

---

### Ensamblaje local de métricas del perfil

```bash
npm run --silent metrics:unify:local -- <rag-snapshot-json> <cronix-snapshot-json>
```

Requiere Node.js 24 y dos instantáneas JSON `v1`, en ese orden: una con solo
`portfolio.rag_smoke_cases_passed` y otra con solo `cronix.tests_passed`. Ambas
observaciones deben estar en estado `verified`, con su contexto original, y
cada medición debe ser anterior o igual a la fecha de su instantánea de
origen, que no puede ser posterior al ensamblaje.

El comando emite un candidato completo por la salida estándar. Conserva las
fechas de medición, revisiones y referencias de evidencia, y usa el momento
del ensamblaje como `publishedAt` del candidato. Si falta una fuente o es
inválida, termina con un error y sin salida estándar; no emite un candidato
parcial. Valida la estructura, no comprueba la procedencia de la evidencia
de forma independiente. No escribe archivos, publica ni actualiza el
portafolio. Utiliza las instantáneas de los productores, no reportes ni logs
en bruto, y no guardes esas entradas en el repositorio.

### Simulación local de publicación de métricas

```bash
npm run --silent metrics:publish:dry-run -- <candidate-json> <current-public-snapshot-json> [<embeddings-json>]
npm run --silent metrics:publish:dry-run -- --help
```

El comando solo lee las rutas indicadas y devuelve un plan JSON por la salida
estándar. Si la entrada es inválida, termina con un error y sin salida estándar.
Exige las dos mediciones verificadas. Ante una instantánea anterior no vacía,
el candidato debe tener un `publishedAt` estrictamente posterior y al menos
una medición con evidencia nueva y fecha posterior; la otra puede conservar
exactamente su observación. No cambia fechas: `candidatePublishedAt` es la
fecha declarada por el candidato, no la publicación web (`webPublishedAt: null`).

`publicSnapshot` contiene la instantánea normalizada para la web.
`baselineSha256` identifica la instantánea local de referencia normalizada;
no acredita el estado alojado ni su respaldo. `chunks` contiene los cuatro
documentos bilingües con su `chunkSha256`: SHA-256 en hexadecimal del UTF-8
de `JSON.stringify([source, lang, content])` de cada documento.

Sin el tercer archivo, `rpcPayload` es `null`. Para revisar el cuerpo de la
llamada, entrega un JSON con la forma
`{ "embeddings": [{ "chunkSha256": "...", "embedding": [...] }] }`:
exactamente una entrada por hash, en cualquier orden. Cada vector debe
tener 384 números finitos al convertir a float32 y al menos un componente
distinto de cero en float32. El plan normaliza los valores a float32 y
conserva el orden de los documentos. La coincidencia de hashes no verifica
el origen de los vectores. El comando no solicita embeddings, no escribe
archivos ni autoriza o ejecuta la publicación.

Si la referencia local está vacía, el RPC de reemplazo no permite volver
a ese estado: la publicación queda bloqueada hasta autorizar un
procedimiento de recuperación específico de la fuente. Si no está vacía,
aún se debe verificar el estado alojado y su respaldo antes de publicar.

### Simulación manual de métricas en GitHub Actions

`Profile Metrics Preview` solo ejecuta la validación si se inicia manualmente,
desde cualquier rama. Usa el smoke RAG local sin acceso a la red durante la prueba y
consulta la última ejecución pública exitosa de
`test.yml` por un push a `main` de Cronix. Valida el job unitario del intento
exacto y contrasta ambas mediciones con `profile-metrics.json`.

La consulta usa el token temporal que GitHub crea para cada ejecución
(`github.token`): alcanza porque Cronix es público y no hay nada que renovar.
Solo el paso de validación recibe el token y lo envía exclusivamente a la API
de Actions de Cronix, nunca al destino de descarga.

La simulación informa cuántas observaciones y documentos se validaron.
Si termina correctamente, en **Actions → Profile Metrics Preview → ejecución**
se puede descargar un artefacto que contiene únicamente
`profile-metrics-candidate.json`. Las personas con acceso de lectura al
repositorio pueden descargarlo durante siete días. El resumen de la ejecución
muestra el SHA-256 de los bytes del JSON (no del archivo comprimido), el ID y
el intento del workflow, y el commit del portafolio.

Antes de aprobar el candidato, verifica el SHA-256 y compara sus observaciones
con `profile-metrics.json` del commit indicado. El campo `publishedAt` del
candidato es una fecha propuesta, no una fecha de publicación efectiva.
No se modifica la referencia ni se conservan logs en bruto, credenciales o
embeddings en el artefacto. Los errores solo indican la etapa y, cuando
corresponde, el código HTTP.

El mismo archivo se puede generar localmente a partir de una instantánea de
smoke válida y la referencia local:

```bash
node scripts/profile-metrics-preview.mjs <rag-json> <baseline-json> --candidate-output <archivo-nuevo>
```

Sin `--candidate-output`, el comando solo valida; con la opción, no se
sobrescribe un archivo existente. Configurar el secreto, ejecutar el workflow
o publicar requieren autorización por separado.

### Vista de métricas verificadas

Las páginas en inglés y español leen `profile-metrics.json`. El workflow
`update-cronix-stats.yml` lo reemplaza con la evidencia verificada. Cuando recibe
un candidato válido, cada página muestra las dos mediciones con su fecha UTC original, su
referencia de evidencia y su estado. Si falta el archivo o es inválido, oculta
la sección en vez de usar cifras alternativas. La prueba del componente usa
una instantánea sintética; no modifica las cifras históricas del sitio.

### Prueba local del contexto de métricas en el chat

```bash
deno test --cached-only --no-prompt --deny-net --deny-env \
  --config supabase/functions/deno.json \
  supabase/functions/chat/local-profile-metrics.test.ts
```

La prueba usa la misma instantánea sintética que la web. Verifica que el
handler del chat recibe las cifras, fechas y referencias de evidencia en
inglés y español, y que cita `profile-metrics.json`. La recuperación y el
modelo están simulados: esta prueba no ejecuta la ingesta ni consulta pgvector.

La migración `013` se verifica solo en local. El RPC
`replace_profile_metrics(chunks jsonb)`, restringido a `service_role`, reemplaza
los documentos bilingües de `profile-metrics.json`, renueva su generación de
caché e invalida solo las respuestas que citan esa fuente, en una transacción.
Las escrituras tardías se rechazan. Si la consulta de generación falla o supera
300 ms, el chat sigue respondiendo, pero no guarda respuestas que citan la fuente.
`npm run ingest:profile-metrics` (`scripts/profile-metrics-ingest.ts`) publica
ese archivo mediante el RPC; `update-cronix-stats.yml` lo ejecuta solo cuando
actualizó el archivo.

Con la imagen local `public.ecr.aws/supabase/postgres:17.12.0.006`, ejecuta
`bash scripts/test-profile-metrics-cache-concurrency.sh` para verificar las
escrituras concurrentes en un PostgreSQL descartable, sin red ni descargas.

## Agente conversacional — Setup de infraestructura

> **Costo total: $0** con la configuración por defecto — Supabase free tier + Groq
> free tier. El respaldo opcional con OpenRouter es de pago.

### 1. Requisitos previos

- Cuenta en [Supabase](https://supabase.com) (gratis)
- Cuenta en [Groq](https://console.groq.com) (gratis, sin tarjeta)
- [Supabase CLI v3](https://supabase.com/docs/guides/cli)
- [Deno](https://deno.land) (para el script de ingesta)

### 2. Base de datos

```bash
# Habilitar extensión pgvector en el dashboard de Supabase:
# Database → Extensions → vector → Enable

supabase login
supabase link --project-ref TU_PROJECT_REF
supabase db push --remote --dry-run --skip-vault
supabase db push --remote
```

Para el proyecto de este repositorio,
`npm run db:migrate -- --dry-run --skip-vault` permite revisar las migraciones
pendientes mediante su referencia fija.

Si la red no admite IPv6, copie la URL de **Connect → Session pooler** en el
dashboard de Supabase. Guarde la URL en `SUPABASE_SESSION_DB_URL` en el archivo
`.env` de la raíz, con la contraseña de la base codificada para URL. El host de
este proyecto es `aws-1-us-east-2.pooler.supabase.com:5432`.

```bash
export SUPABASE_SESSION_DB_URL="$(node --env-file=.env -p 'process.env.SUPABASE_SESSION_DB_URL ?? ""')"
test -n "$SUPABASE_SESSION_DB_URL" &&
  supabase db push --remote="$SUPABASE_SESSION_DB_URL" --dry-run --skip-vault
```

Si la variable ya está exportada, ejecute solo el bloque que empieza con `test`.
Las migraciones de `001` a `012` crean el almacén vectorial `documents` (con
columna generada `fts` indexada en GIN), las tablas `rate_limits`, `chat_logs`
(incluyendo `outcome`, `provider`, `model` y `cited_count`), `chat_cache` y
`cronix_cache_state`, las reglas de RLS, el trigger `fence_cronix_cache_write` y
las funciones `match_documents()`, `match_documents_hybrid()`,
`replace_profile_overview()`, `replace_cronix_stats()`,
`get_cronix_cache_generation()`, `check_rate_limit()` y
`cleanup_expired_chat_state()`.

La migración `008` conserva el mejor fragmento vectorial entre los seis
resultados del chat si RRF lo deja fuera. El umbral sigue siendo `0.75`. El chat
usa `match_documents` solo si la RPC híbrida no está disponible; los errores
durante la ejecución de la RPC no activan ese respaldo.

Antes de escribir nada, hay dos cortes. Si el mejor puntaje del reordenador es
menor que `0.33`, se envía `FALLBACK` sin llamar a un modelo (sin reordenador no
hay puntaje). Después, un grader lee cada fragmento, con sus oraciones numeradas, y
señala las que responden; el código aprueba un fragmento solo si alguno de esos
números es de una oración suya. Sin fragmentos aprobados se envía `FALLBACK`; si el grader falla dos veces se
envía `BUSY_MESSAGE`. El redactor y el control leen solo los fragmentos aprobados, y
si el redactor se abstiene se envía `FALLBACK`, sin segunda lectura.

`FALLBACK` es el único texto de "no tengo ese dato" y da el contacto. Se guarda en
caché sin fuentes durante 1 día, y los comandos de carga que limpian la caché lo
borran. La temperatura 0 no garantiza el mismo texto; el fallback fijo y la caché sí
dan la misma respuesta a la misma pregunta.

Cuando el grader marca que la pregunta pide su criterio y aprueba un fragmento de
`profile-criteria`, la respuesta se arma
por partes (posición, caso real y dato que falta), cada una con sus fuentes. Toda
respuesta se compara, frase por frase, con sus fuentes antes de enviarse. El modelo
de control copia las citas textuales que respaldan cada frase y el código decide: una
afirmación se conserva solo si ayuda a responder, al menos una cita existe en la
fuente indicada y sus cifras y nombres de proyecto aparecen en las fuentes citadas
(las cifras también pueden venir de la pregunta). Los avisos de dato faltante y los
datos de contacto no necesitan cita. Si no queda ninguna afirmación, se envía
`FALLBACK`; si el control no puede ejecutarse, se envía `BUSY_MESSAGE` y nunca el borrador
sin revisar.

### 3. Secrets de la Edge Function

En el dashboard, en **Edge Functions → Secrets**, configure `GROQ_API_KEY` y
`ALLOWED_ORIGINS`.

`OPENROUTER_API_KEY` es un respaldo opcional **de pago** (mismo modelo
`openai/gpt-oss-120b`, facturado por token). Cree la clave en OpenRouter con un
límite de gasto. Si la configura, el orden es Groq `gpt-oss-120b`, OpenRouter,
Groq `gpt-oss-20b`. Si no la configura, el agente solo usa Groq.
Las solicitudes a OpenRouter excluyen el host Google (`google-vertex`), que devolvía
respuestas fuera del esquema o con citas inválidas.

El reordenamiento de los fragmentos es opcional y usa el modelo `rerank-3`: el chat
recupera 40 fragmentos y entrega al modelo los 6 más relevantes. Prueba primero
Voyage (`VOYAGE_API_KEY`, cuota gratuita de 3 solicitudes y 10.000 tokens por
minuto) y, si falla, OpenRouter (`OPENROUTER_API_KEY`, **de pago** por uso, unos
0,0002 USD por pregunta). La cadena tiene 1,8 s como máximo (1 s para Voyage; el resto queda para OpenRouter); si
falla, se usan 6 del orden híbrido y esa respuesta no se guarda en caché. Con una sola clave usa solo ese
proveedor; sin ninguna, recupera 6 y no reordena. `OPENROUTER_API_KEY` activa las
dos cosas: el respaldo de generación y el reordenamiento.

Los proveedores de reordenamiento reciben la pregunta del visitante y los fragmentos
públicos. A OpenRouter se le pide no recolectar datos. Una cuenta de Voyage sin medio
de pago no puede desactivar que Voyage guarde esos datos y los use para entrenar.

Supabase inyecta `SUPABASE_URL`, `SUPABASE_ANON_KEY` y
`SUPABASE_SERVICE_ROLE_KEY` en las funciones alojadas. Reserve el archivo `.env`
de la raíz para las herramientas locales y configure en el dashboard solo los
secrets de la función.

### 4. Deploy de la Edge Function

Aplique las migraciones hasta la `017` (incluyendo búsqueda híbrida `008`, rate
limit atómico `010`, fencing de caché `012`, observabilidad `014` y captura de
fallas `015` y pregunta reescrita `016`) antes de desplegar `chat`. Si despliega
la función sin la `015`, el chat responde igual, pero no se guarda ninguna fila en
`chat_logs`; sin la `016`, se pierden las filas de las preguntas reescritas. El
despliegue actual usa el espacio de caché `chat-answer-v24` para no reutilizar
respuestas calculadas con el comportamiento anterior.

Aplique también la `017` antes de desplegar `chat`, antes de cualquier carga de datos
y antes de que el workflow de Cronix corra desde `main`: sin ella las cargas fallan.

Aplique la `018` antes de desplegar `chat`. Si falta una columna de la `017` o la `018`,
la fila se guarda igual, sin las columnas opcionales, y la consola lo avisa.

En el proyecto de este repositorio, `chat` se despliega solo con
`npm run release:chat`: rechaza un árbol sucio o un commit distinto de `origin/main`,
corre las pruebas gratuitas, compara la búsqueda con la línea base, despliega, hace
cinco preguntas reales y verifica sus filas en `chat_logs`. Requiere `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_CLI` y `OPENROUTER_API_KEY`. Cada
intento de despliegue, bueno o malo, agrega una línea a `evals/releases.jsonl` con las
respuestas a esas preguntas: confírmela en git
después; mientras tanto no bloquea el siguiente despliegue. Los comandos manuales de abajo quedan para un proyecto nuevo.

La línea base de respuestas (`evals/baseline.json`) no se renovó: hacerlo requiere una
corrida paga.

```bash
supabase functions deploy embed --remote=TU_PROJECT_REF
supabase functions deploy chat --remote=TU_PROJECT_REF --no-verify-jwt
```

#### Qué se registra en `chat_logs`

Cada pregunta que pasa el límite de solicitudes guarda una fila: el texto de la
pregunta (`question`) y su hash SHA-256, idioma, token de sesión, origen
(`traffic`: `visitor`, o `eval` para nuestra evaluación), resultado, cantidad de
fragmentos y de citas, tiempo total y tiempos de `embedding_ms`, `retrieval_ms`
y `generation_ms` (nulos si la fase no se ejecutó). Las respuestas generadas
guardan además `diagnostic_id` (el mismo de los eventos de consola) y
`attempts`: un elemento por cada llamada a un modelo, en orden, con `provider`,
`upstream` (el host que informa OpenRouter), `model`, `outcome`, `reason`
(motivo del rechazo, de una lista cerrada), `httpStatus`, `latencyMs`,
`promptTokens`, `completionTokens` y `costUsd`. Los valores ausentes se omiten.

Si la pregunta dependía de la conversación y se reescribió, la fila guarda además
`standalone_question`, que se borra a los 90 días como `question`. El historial que
envía el navegador no se guarda, y cada intento de reescritura se exporta a
Langfuse como un span `rewrite`, sin texto.

El reordenamiento no tiene columnas propias: cada intento se exporta a Langfuse como
un span `rerank` (proveedor, modelo, resultado, estado HTTP y costo), en nivel
`WARNING` si falló; un 429 de Voyage que OpenRouter resuelve no lo es.

También quedan registradas las fallas:

- Del servidor (HTTP 500): `retrieval_error`, `provider_error` y
  `unhandled_error`.
- Sin respuesta útil: `rate_limited`, `invalid_output`, `invalid_evidence`,
  `abstained` y `no_evidence`.
- Las que solo ve el navegador, informadas por el widget: `client_timeout`,
  `client_network`, `client_http_error` y `client_bad_response`. Estos informes
  tienen su propio límite (5 por minuto por IP) y no consumen preguntas. Sin
  conexión, el widget los envía una vez cuando vuelve.

**Privacidad.** El texto de la pregunta se guarda solo en la base de datos y
únicamente puede leerlo quien administra el proyecto (panel de Supabase o clave
`service_role`); los visitantes no pueden leerlo. A los 90 días se borra el texto
y la fila se conserva. El borrado es oportunista (se ejecuta junto con la limpieza
del rate limit), así que con poco tráfico puede demorarse. Para forzarlo, ejecute
`SELECT * FROM public.cleanup_expired_chat_state();`. El widget lo avisa junto al
campo de texto. Fuera de `decision` (ver abajo), en `chat_logs` no se guardan las
respuestas ni el contenido recuperado, y en ninguna columna los
prompts, los cuerpos de los proveedores, los mensajes de error, las claves ni las
direcciones IP, y la pregunta nunca se imprime en la consola.

Con la migración `017`, cada pregunta guarda además `stage` (qué paso decidió),
`code_version` (despliegue), `corpus_version` (textos) y `retrieval`: por candidato,
la fuente, una huella del texto (nunca el texto), sus posiciones, el puntaje y si se
aprobó y citó. El workflow `chat-health.yml` revisa cada día las últimas 24 horas y
falla ante cualquier error o respuesta de saturación, 3 informes del navegador o más
de un 30 % de preguntas sin respuesta (con al menos 10 preguntas).

Con la migración `018`, `decision` guarda la decisión completa de cada pregunta: la
respuesta enviada (también desde caché, `internal_error` si falló), lo que dijo el
grader, el borrador o las partes escritas, y por cada frase del control sus citas, si
quedó y la regla que la descartó (`no_text`, `not_helpful`, `no_quote`, `wrong_owner`,
`figure`, `name`, `comparison`, `project`, `no_verdict`), además de los intentos de
reescritura y reordenamiento. Contiene textos: solo vive en la base, los visitantes no
pueden leerla, se borra a los 90 días con la pregunta y nunca va a Langfuse ni a la consola.

En [`supabase/queries/chat-health.sql`](supabase/queries/chat-health.sql) hay
consultas de solo lectura: intentos rechazados, proporción respondida por cada
paso, tasa de saturación, p50/p95 por fase, costo por día, fallas por tipo y
origen, preguntas sin respuesta y preguntas más repetidas. Ejecútelas en el
editor SQL de Supabase.

#### Exportación a Langfuse (opcional)

Para activarla, configure en **Edge Functions → Secrets** los tres valores:
`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` y `LANGFUSE_BASE_URL` (con
`https://`). Para apagarla, borre cualquiera de los tres y vuelva a desplegar
`chat`.

**Qué se envía:** una traza por cada fila de `chat_logs`, con los tiempos de
límite de solicitudes, caché, embedding, búsqueda y cada intento de modelo
(modelo, tokens, costo, proveedor, host, resultado y motivo), además del
resultado, el origen, el idioma y las cantidades de fragmentos y citas. Los
visitantes aparecen en el entorno `production` y la evaluación en `evaluation`.

**Qué no se envía nunca:** la pregunta, la respuesta, los prompts, el contenido
recuperado, el token de sesión, el hash del mensaje, las direcciones IP ni las
claves.

La exportación ocurre después de responder, con un límite de 3 segundos y sin
reintentos. Si falla, la consola muestra `[chat] langfuse export failed:` con el
estado HTTP, `timeout` o `network`; la respuesta y la fila no cambian.

**De una traza a su fila:** copie `diagnostic_id` de los metadatos de la traza
(es también el id de la traza, con guiones) y ejecute:

```sql
SELECT * FROM public.chat_logs WHERE diagnostic_id = 'PEGUE_AQUI_EL_ID';
```

Las trazas sin `diagnostic_id` (caché, sin evidencia, informes del widget y
fallas previas a la generación) no tienen un identificador común: búsquelas por
hora (`created_at`), `outcome` y `traffic`.

### 5. Ingesta y actualización del knowledge base

#### Requisitos previos

- Copie `.env.example` a `.env` en la raíz del proyecto con `SUPABASE_URL`,
  `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` y `OPENROUTER_API_KEY`.
- Cada carga está protegida: respalda la fuente en `evals/reports/backups/`, mide la
  búsqueda antes y después (medición paga) y, si se pierde un caso que se encontraba,
  restaura las filas anteriores y termina con código 1. `--no-eval` solo se admite
  para las cifras automáticas (`cronix-stats.json` y `profile-metrics.json`).
- `npm run ingest`, `npm run seed:availability`, `npm run seed:contact`,
  `npm run seed:chat`, `npm run seed:stories`, `npm run seed:criteria`, `npm run seed:profile` y `npm run dedupe` cargan `.env` automáticamente si
  existe. Las variables ya definidas en el entorno tienen prioridad (si falta el
  archivo, Deno emite un aviso y sigue usando el entorno, como en CI).
- `dedupe` solo requiere `SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY`.
- Aplique la migración `009` antes de ejecutar `seed:profile` y las migraciones
  `011` y `012` antes de re-ingestar `cronix-stats.json`.

#### 1. Qué archivo editar y qué comando correr según lo que cambie

Todos los scripts son **idempotentes por fuente** (reemplazan solo las filas de
esa fuente sin duplicar y sin afectar a las demás):

1. **Experiencia, proyectos, habilidades o educación (CV):**
   - Edite **ambos** archivos en la raíz para mantener paridad bilingüe:
     `LuisRomero_CV_ATS_EN.md` y `LuisRomero_CV_ATS_ES.md`.
   - Ejecute:
     ```bash
     npm run ingest
     ```
   - También re-ingesta `cronix-stats.json` y purga de `chat_cache` las
     respuestas que citaban esas tres fuentes.

2. **Resumen general del perfil (`profile-overview`):**
   - Edite `CONTENT` (`es` y `en`) en `scripts/seed-profile.ts`.
   - Ejecute:
     ```bash
     npm run seed:profile
     ```
   - Genera ambos embeddings antes de invocar la RPC transaccional
     `replace_profile_overview` (`009_replace_profile_overview.sql`). Si falla
     la generación o la escritura, conserva el par anterior. La RPC requiere
     `READ COMMITTED` (el aislamiento normal de la llamada del seed) para que un
     reemplazo vea el anterior después de esperar el bloqueo.

3. **Trabajo actual, ubicación o situación profesional
   (`profile-availability`):**
   - Edite `CONTENT` (`es` y `en`) en `scripts/seed-availability.ts`.
   - Ejecute:
     ```bash
     npm run seed:availability
     ```

4. **Redes sociales, correo o WhatsApp (`profile-contact`):**
   - Edite `CONTENT` (`es` y `en`) en `scripts/seed-contact.ts`.
   - Ejecute:
     ```bash
     npm run seed:contact
     ```

5. **Cómo funciona este chat (`profile-chat`):**
   - Edite `CONTENT` (`es` y `en`) en `scripts/seed-chat.ts` cuando cambie el
     pipeline: cada frase debe ser cierta en el código desplegado.
   - Despliegue `chat` primero y después ejecute:
     ```bash
     npm run seed:chat
     ```
   - Limpia de `chat_cache` las respuestas que citaban esta fuente.

6. **Criterios por tema (`profile-criteria`):**
   - Contiene lo que Luis haría y por qué (escalar, empezar de nuevo, priorizar,
     cuándo no usar IA, desacuerdos y confianza en un agente). Los textos los
     aprueba Luis antes de cargarlos.
   - Edite `CONTENT` en `scripts/seed-criteria.ts`: los dos idiomas (`es` y `en`)
     se editan juntos.
   - Ejecute:
     ```bash
     npm run seed:criteria
     ```
   - Limpia de `chat_cache` las respuestas que citaban esta fuente.

7. **Casos y decisiones (`profile-stories`):**
   - Contiene las historias detrás del trabajo (el problema más difícil,
     alternativas descartadas, un error, un incidente). Provienen de pull
     requests ya integrados y del código del proyecto que nombran.
   - Edite `CONTENT` en `scripts/seed-stories.ts`: los dos idiomas (`es` y `en`)
     se editan juntos.
   - Ejecute:
     ```bash
     npm run seed:stories
     ```
   - Limpia de `chat_cache` las respuestas que citaban esta fuente.

8. **Métricas de Cronix (`cronix-stats.json`):**
   - Se actualiza automáticamente cuando Cronix dispara el workflow
     `.github/workflows/update-cronix-stats.yml`.
   - Para actualizar solo Cronix manualmente desde local:
     ```bash
     npm run ingest -- --source=cronix-stats.json
     ```
   - Usa la RPC transaccional `replace_cronix_stats`
     (`011_replace_cronix_stats.sql` + `012_fence_cronix_cache_writes.sql`),
     rota el token `cronix_generation` e invalida selectivamente en `chat_cache`
     solo las entradas que citan `cronix-stats.json`.

#### 2. Cómo volver a insertar toda la información completa

Si actualizó todo su perfil y desea refrescar por completo el vector store en
producción, ejecute los siete comandos en orden:

```bash
npm run ingest
npm run seed:availability
npm run seed:contact
npm run seed:chat
npm run seed:stories
npm run seed:criteria
npm run seed:profile
```

No es necesario borrar `documents` manualmente ni ejecutar `npm run dedupe`
después: cada comando reemplaza limpiamente sus propias filas.

#### 3. Dos detalles para que los cambios se reflejen al instante

1. **Caché de respuestas (`chat_cache`, TTL de 7 días):**
   - `npm run ingest` y los comandos `seed:*` limpian de `chat_cache` las
     respuestas que citaban la fuente cargada y todos los fallback guardados,
     también después de restaurar.
   - Para vaciar la caché completa, ejecute en el SQL Editor de Supabase
     `DELETE FROM public.chat_cache;`.

2. **Alinear el resto del repositorio:**
   - Cuando cambien hechos clave (empresa actual, fecha de inicio, ciudad,
     LinkedIn, proyectos), actualice también los casos de _grounding_ en
     `supabase/functions/chat/e2e.test.ts` y los textos visibles en
     `index.html`, `spanish/index.html` y `assets/js/terminal.js`.

### 6. Actualizar el endpoint en los HTML

Si utiliza otro proyecto de Supabase, actualice la URL de
`window.__CHAT_ENDPOINT__` en `index.html` y `spanish/index.html`:

```html
<script>
window.__CHAT_ENDPOINT__ =
  "https://TU_PROJECT_REF.supabase.co/functions/v1/chat";
</script>
```

Ver [CHAT_AGENT_SETUP.md](./CHAT_AGENT_SETUP.md) para troubleshooting detallado.

---

## Tests

### Widget (Vitest + jsdom + fast-check)

```bash
npm test
```

Las pruebas cubren la interacción con el panel, la interfaz bilingüe, las
preguntas sugeridas, los reintentos, el manejo del HTTP 429 y las citas.

### Edge Function (Deno test)

```bash
npm run test:edge
```

Las pruebas cubren la validación de mensajes y tokens, el umbral de
recuperación, el prompt del sistema, la caché, el control de origen y la
generación con respaldo entre proveedores.

`supabase/functions/deno.json` acota el proyecto a Deno; sin él, Deno sube al
`package.json` raíz y falla al resolver `npm:@types/node`.

### SQL (pgTAP)

```bash
supabase start     # requiere Docker
npm run test:db
```

La suite cubre las cuatro tablas (`documents`, `chat_logs`, `chat_cache` y
`rate_limits`), las políticas RLS, `match_documents()`, `match_documents_hybrid()`,
los reemplazos transaccionales (`replace_profile_overview()` y
`replace_cronix_stats()`), el fencing de generación (`cronix_cache_freshness.test.sql`),
`check_rate_limit()` y `cleanup_expired_chat_state()`.

> Un `SELECT` bajo RLS deny-all **no lanza excepción**: devuelve cero filas. Los
> tests lo afirman así, contando filas en vez de esperar un error.

### Smoke y línea base locales

```bash
npm run test:smoke:local
```

Usa las dependencias ya presentes en la caché de Deno. No lee variables de
entorno ni archivos `.env`, y no permite conexiones de red. Ejecuta el handler
real de Chat con objetos `Request` y `Response` en el mismo proceso; Supabase y
el proveedor del modelo son simulados. El costo externo del proveedor es $0.

Comprueba la fuente de Cronix, el perfil en español e inglés, una pregunta
repetida y una abstención sin fuentes. Verifica el idioma del HTML y la
inclusión del script del widget en `/` y `/spanish/`; no ejecuta el widget en un
navegador. Un hit requiere telemetría `cache_hit` y ninguna llamada a
embeddings, recuperación ni modelo. Un miss se comprueba mediante las llamadas
simuladas esperadas, no por la duración de la respuesta.

La salida JSON informa estado de caché, respuesta y fuentes del smoke; además
registra p50 y p95 en milisegundos para 20 consultas seriales sin caché y 20
repeticiones equivalentes con caché caliente. El tiempo de cliente mide la
invocación y lectura de la respuesta en el mismo proceso; el tiempo de servidor
viene de la telemetría del handler. El proveedor y el modelo se identifican como
parte de la simulación. Estos tiempos no son comparables con producción ni
representan capacidad de carga.

Para generar una instantánea de prueba, ejecuta desde un checkout con commit y
sin cambios en archivos rastreados (ni en el índice ni en el directorio de
trabajo):

```bash
npm run --silent metrics:smoke:local
```

Requiere Git, Node.js 24, las dependencias de Node instaladas con `npm ci` y
las dependencias del smoke en la caché de Deno. Si el smoke local pasa, el
comando emite solo JSON por la salida estándar con
`portfolio.rag_smoke_cases_passed`, la revisión de Git y el SHA-256 del reporte.
`measuredAt` indica cuándo terminó el smoke y `publishedAt`, cuándo se armó
la instantánea; el comando no publica nada. El conteo corresponde solo al
entorno `local-offline`: no mide el comportamiento en producción. Si hay un
error, el comando termina con un código distinto de cero sin emitir JSON.

### Importación local de evidencia de CI de Cronix

```bash
npm run --silent metrics:cronix:ci -- <run-json> <job-json> <job-log>
```

Usa tres archivos locales obtenidos juntos de una fuente de confianza: las
respuestas REST de GitHub de `/repos/ROMEROLUIS15/cronix/actions/runs/{id}`,
`/repos/ROMEROLUIS15/cronix/actions/jobs/{id}` y
`/repos/ROMEROLUIS15/cronix/actions/jobs/{id}/logs` para la misma ejecución,
intento y job. El importador verifica la consistencia entre los archivos, pero
no puede certificar la autenticidad del log. No consulta GitHub ni publica
resultados. No incluyas los archivos de evidencia sin procesar en Git.

Si los archivos son válidos, emite solo una instantánea JSON de prueba con
`cronix.tests_passed`: el total del paso `Run Unit & Repository Tests (Vitest)`
de una ejecución exitosa de CI por un push a `main`. No incluye el total de
archivos, la suite de componentes ni la evaluación del agente. `measuredAt`
es la hora de finalización del paso; `publishedAt`, la de generación local.
Si la evidencia falta o no coincide, el comando termina con un código distinto
de cero y sin emitir JSON.

### Carga y recuperación locales

```bash
npm run test:load:local
```

Ejecuta 170 solicitudes medidas contra el handler real en memoria (escalones
`1 → 5 → 10` concurrentes para caché caliente, consultas nuevas y mezcla, ráfaga de
`20`, retorno a `1`, timeout inyectado con fallback a OpenRouter y denegación `429`).
Ver detalles del reporte y sus límites en
[RAG_LOAD_TESTING.md](./RAG_LOAD_TESTING.md).

### E2E (Deno test contra el proyecto desplegado)

```bash
npm run test:e2e
```

Exporte `SUPABASE_URL` para habilitar las consultas al agente desplegado.
`SUPABASE_SERVICE_ROLE_KEY` habilita la comprobación de `chat_logs` y
`GROQ_API_KEY` habilita los casos con el evaluador de Groq.

> **Por qué no basta con comprobar `HTTP 200`.** El pipeline falla abierto: si
> la `service_role` deja de ser válida, el rate limiting, la caché y el logging
> fallan en silencio y la función sigue respondiendo `200`. Ocurrió en
> producción y no se detectó. Por eso el E2E afirma que **aparece una fila nueva
> en `chat_logs`**, que la respuesta no viene vacía y que no contiene markdown.

### Evaluación repetida del agente desplegado

```bash
npm run eval:chat
```

Repite las preguntas de un reclutador, mide la tasa de aciertos y la latencia, y
la compara con una línea base. Las opciones y la lectura del reporte están en
[evals/README.md](./evals/README.md).

---

## GitHub Actions — Keep-alive de Supabase

`.github/workflows/supabase-keepalive.yml` corre a diario (06:17 UTC) y hace un
`SELECT id FROM documents LIMIT 1` vía PostgREST. Evita que el free tier pause
el proyecto por inactividad.

Requiere dos secrets de repositorio: `SUPABASE_URL` y `SUPABASE_ANON_KEY`. La
clave anon es pública por diseño —va en el navegador, protegida por RLS— pero se
mantiene fuera del YAML de todas formas.

Se puede lanzar a mano desde la pestaña Actions (`workflow_dispatch`).

---

## GitHub Actions — Sincronización de Cronix Stats

Cuando está habilitado el envío externo de eventos, un nuevo commit en el
repositorio de Cronix activa la actualización de `cronix-stats.json` mediante
`repository_dispatch`.

**Requisito previo:** aplicar las migraciones `011_replace_cronix_stats.sql` y
`012_fence_cronix_cache_writes.sql` en la base de datos de destino antes de
ejecutar la nueva ingesta o habilitar el envío externo. Aplicar las migraciones
no habilita el envío.

El workflow falla antes de actualizar `cronix-stats.json` si falta cualquiera de
los secretos `SUPABASE_URL`, `SUPABASE_ANON_KEY` o `SUPABASE_SERVICE_ROLE_KEY`.
La anotación de error no muestra sus valores.

La ingesta prepara todos los embeddings antes de reemplazar los documentos de
Cronix e invalidar solo las respuestas en caché que citan esa fuente, en una
sola transacción. Si falla la preparación o el reemplazo, la ingesta termina con
error y conserva los documentos y la caché anteriores. La transacción no incluye
la actualización previa del archivo en Git.

**Flujo:**

```
Cronix repo — envía las cifras que midió
       │  event_type: cronix-stats-update
       │  payload: { appointments_total, rls_policies, rls_tables, ... }
       ▼
  portafolio — workflow update-cronix-stats.yml (una ejecución a la vez)
       │
       ├─ Valida que estén configurados los secretos de Supabase
       ├─ Obtiene tests_total de la evidencia de CI de Cronix y actualiza profile-metrics.json
       ├─ Rebuild cronix-stats.json; un campo ausente o inválido conserva el valor guardado
       ├─ Agrega una entrada al changelog solo con un mensaje de commit real (máximo 9)
       ├─ git commit + push de ambos JSON [skip ci]
       ├─ Re-ingesta cronix-stats.json en pgvector, rota cronix_generation y limpia citas previas en chat_cache
       └─ Ingesta profile-metrics.json si se actualizó (requiere la migración 013)
```

`tests_total` no viaja en el payload. Si la evidencia de CI falla (por ejemplo,
logs vencidos), el workflow conserva `tests_total` y
`profile-metrics.json`, publica las demás cifras y termina en rojo para que se note. Usa el token temporal de la
ejecución (`github.token`), que solo recibe el paso de evidencia.

**Para configurar en el repo de Cronix** (ver guía completa en [CRONIX_SETUP.md](./CRONIX_SETUP.md)):

1. Crear secret `PORTFOLIO_PAT` con un fine-grained PAT limitado a `portafolio-luis-romero` con permiso **Contents → Read and Write**.
2. El workflow emisor de Cronix envía un payload como este (cifras de ejemplo):

```yaml
- name: Notify portfolio
  env:
    PORTFOLIO_PAT: ${{ secrets.PORTFOLIO_PAT }}
    COMMIT_MSG: ${{ github.event.head_commit.message }}
  run: |
    jq -n --arg msg "$COMMIT_MSG" '{
      event_type: "cronix-stats-update",
      client_payload: {
        appointments_total: 456,
        rls_policies: 55,
        rls_tables: 37,
        pgtap_asserts: 206,
        edge_functions: 12,
        last_commit_msg: $msg,
        commit_type: "feat",
        version: "1.0.0"
      }
    }' | curl -fsS -X POST \
      -H "Authorization: Bearer $PORTFOLIO_PAT" \
      -H "Accept: application/vnd.github+json" \
      https://api.github.com/repos/ROMEROLUIS15/portafolio-luis-romero/dispatches \
      --data @-
```

---

## Spec-Driven Development

Este proyecto sigue un proceso de spec-driven development. Los artefactos de
diseño están versionados en `.kiro/specs/portfolio-conversational-agent/`:

| Archivo           | Contenido                                                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requirements.md` | 8 requisitos funcionales con user stories y acceptance criteria formales                                                                                    |
| `design.md`       | Arquitectura completa, diagramas de flujo, modelos de datos, interfaces de componentes, 13 propiedades de corrección especificadas antes de escribir código |
| `tasks.md`        | Plan de implementación con dependency graph en waves, trazabilidad requisito → tarea → test                                                                 |

El proceso seguido:

```
requirements.md  →  design.md  →  tasks.md  →  implementación  →  tests
     (qué)           (cómo)       (plan)         (código)        (verificación)
```

---

## Variables de entorno

Consulte `.env.example` para los comandos npm y la guía de
[configuración del agente](CHAT_AGENT_SETUP.md#local-development) para servir
las funciones con `supabase/functions/chat/.env.local`.

| Variable                             | Servicio | Dónde obtenerla                                              |
| ------------------------------------ | -------- | ------------------------------------------------------------ |
| `SUPABASE_URL`                       | Supabase | Dashboard → Settings → API → Project URL                     |
| `SUPABASE_ANON_KEY`                  | Supabase | Dashboard → Settings → API → anon public                     |
| `SUPABASE_SERVICE_ROLE_KEY`          | Supabase | Dashboard → Settings → API → service_role                    |
| `GROQ_API_KEY`                       | Groq     | console.groq.com → API Keys                                  |
| `OPENROUTER_API_KEY` (opcional, de pago) | OpenRouter | openrouter.ai → Keys (defina un límite de gasto)         |
| `VOYAGE_API_KEY` (opcional, cuota gratuita) | Voyage AI | dashboard.voyageai.com → API Keys                     |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` (opcionales) | Langfuse | Configuración del proyecto → API Keys |
| `ALLOWED_ORIGINS`                    | CORS     | Tu dominio de Vercel, e.g. `https://tu-portfolio.vercel.app` |
| `SUPABASE_SESSION_DB_URL` (opcional) | Supabase | Dashboard → Connect → Session pooler                         |

Mantenga los archivos `.env` y `.env.local` fuera de Git.

---

## Contacto

**Luis Romero**\
AI Engineer & Backend Developer\
📧 lueduar15@gmail.com\
💼 [LinkedIn](https://www.linkedin.com/in/hernandezrs955)\
🐙 [GitHub](https://github.com/ROMEROLUIS15)\
💬 [WhatsApp](https://wa.me/584247092980)
