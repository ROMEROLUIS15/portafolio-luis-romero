# Luis Romero — AI Engineer & Backend Developer

Portfolio personal de [Luis Romero](https://www.linkedin.com/in/hernandezrs955), AI Engineer y Backend Developer con base en Mérida, Venezuela. Construido con HTML/CSS/JS vanilla — sin frameworks. Incluye un **agente conversacional RAG** embebido en producción, un terminal interactivo CLI, y estadísticas en vivo de [Cronix](https://cronix-app.vercel.app) sincronizadas automáticamente desde su repositorio via GitHub Actions.

---

## Tabla de contenidos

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

🌐 EN: [portafolio-luis-romero.vercel.app](https://portafolio-luis-romero.vercel.app)  
🌐 ES: `/spanish/index.html`

---

## Características

### Portafolio

- **Bilingüe** — versión completa en inglés (`/`) y español (`/spanish`)
- **Dark / Light mode** con persistencia en `localStorage`
- **Secciones**: Hero, About, Experience (timeline), Projects, Cronix Live Stats, Terminal CLI, Contact
- **CV descargable** en PDF, EN y ES, via modal
- **Responsive** — mobile-first, breakpoints en 600 / 768 / 900 / 1024 / 1280px
- **Scroll reveal** con `IntersectionObserver` — sin librerías externas
- **Formulario de contacto** via [FormSubmit](https://formsubmit.co) — sin backend propio

### Agente conversacional RAG

- **Burbuja flotante** en esquina inferior derecha, presente en ambas versiones del portafolio
- **Pipeline RAG completo**: query → embedding → búsqueda vectorial → LLM → respuesta con fuentes
- **Bilingüe**: detecta `document.documentElement.lang` en el momento exacto del envío
- **Anti-hallucination**: el LLM solo responde usando los chunks recuperados del vector store
- **Rate limiting**: 10 req/min por IP con ventana deslizante
- **Retry exponencial**: 2 reintentos (1s, 2s) ante errores 5xx o timeout
- **Privacy-first**: solo se almacena el hash SHA-256 del mensaje, nunca el texto plano
- **Fallback graceful**: mensaje de contacto directo si el agente no está disponible

### Cronix Live Stats

- Métricas reales de Cronix cargadas desde `cronix-stats.json`
- Changelog de los últimos 9 commits del proyecto
- Diagrama interactivo de la arquitectura anti-alucinación de 6 capas
- Actualización automática via GitHub Actions webhook desde el repo de Cronix

### Terminal CLI interactivo

Comandos disponibles: `help`, `about`, `skills`, `projects`, `experience`, `contact`, `clear`, `exit`

---

## Arquitectura del agente conversacional

El agente es un sistema RAG (Retrieval-Augmented Generation) con dos capas:

```
Visitor
  │
  ▼
chat-widget.js          ← Vanilla JS IIFE, burbuja flotante, i18n EN/ES
  │  POST /functions/v1/chat
  │  Headers: X-Session-Token (UUID v4)
  │  Body: { message, lang }
  ▼
Edge Function (Deno)    ← Supabase, serverless, runs on Deno
  │
  ├─ CORS validation    ← Origen permitido en ALLOWED_ORIGINS
  ├─ Session token      ← UUID v4 RFC 4122
  ├─ Message validation ← 1–1000 caracteres
  ├─ Rate limiting      ← 10 req/min/IP vía RPC atómica check_rate_limit()
  ├─ Embedding          ← Supabase gte-small en proceso (con fallback HTTP a embed)
  ├─ Hybrid search      ← match_documents_hybrid() RPC (pgvector + FTS + RRF, top 6 con el mejor candidato vectorial)
  │   └─ Threshold 0.75 ← Si max(similarity) < 0.75 → fallback sin LLM
  ├─ System prompt      ← Instrucciones anti-alucinación + chunks contexto
  ├─ LLM                ← Groq, con Cerebras como respaldo opcional (limpieza de fences JSON y falsas abstenciones)
  ├─ Cache (async)      ← Solo respuestas contestadas con fuentes (nunca abstenciones)
  ├─ Log (async)        ← SHA-256 + outcome/provider/model/cited_count, sin PII
  └─ Response           ← { answer: string, sources: string[] }
```

### Base de conocimiento

El almacén vectorial contiene estas fuentes:

| Fuente | Idioma | Descripción |
|--------|--------|-------------|
| `LuisRomero_CV_ATS_EN.md` | EN | CV en inglés |
| `LuisRomero_CV_ATS_ES.md` | ES | CV en español |
| `cronix-stats.json` | EN y ES | Estadísticas compartidas de Cronix |

La ingesta usa una ventana de 350 tokens estimados con solapamiento de 40.

### Propiedades de corrección verificadas

El diseño del agente define 13 propiedades formales de corrección. Las críticas, verificadas con property-based testing (fast-check):

| # | Propiedad | Verifica |
|---|-----------|---------|
| 1 | Mensajes fuera de rango (vacío o >1000 caracteres) → HTTP 422, sin llamar al LLM | Req 4.4 |
| 3 | Session token inválido → HTTP 400 en todo caso | Req 4.3 |
| 4 | Si max(similarity) < 0.75 → fallback sin invocar LLM | Req 3.2, 3.3 |
| 5 | System prompt refleja el idioma de la petición | Req 6.1, 6.2 |
| 6 | System prompt siempre contiene instrucciones de restricción sobre Luis Romero | Req 3.4 |
| 7 | Solo hash SHA-256 almacenado, nunca texto plano | Req 8.2 |
| 10 | Sugerencias ocultas tras primer intercambio | Req 7.5 |
| 11 | Exactamente 3 intentos antes de mostrar fallback definitivo | Req 5.1, 5.4 |
| 13 | `lang` transmitido refleja `document.documentElement.lang` en el momento exacto del envío | Req 6.3 |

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
│   └── images/
│       ├── profile-without-bg.png
│       ├── cronix.jpeg
│       ├── cmms hidrobombas merida.jpeg
│       ├── ibime-connet.jpeg
│       ├── x clone-reto tecnico.jpeg
│       ├── logo rl.jpeg
│       ├── LuisRomero_AIEngineer-Backend_2026_EN.pdf   # CV descargable
│       └── LuisRomero_AIEngineer-Backend_2026_ES.pdf   # CV descargable
│
├── supabase/
│   ├── functions/
│   │   └── chat/
│   │       ├── index.ts                # Edge Function — wiring: env, clientes, orquestación
│   │       ├── lib.ts                  # Lógica pura, sin efectos de módulo — lo que se testea
│   │       ├── chat.test.ts            # Pruebas unitarias y de propiedades en Deno
│   │       ├── e2e.test.ts             # Pruebas E2E contra el proyecto desplegado
│   │       └── .env.example            # Variables de entorno para desarrollo local
│   ├── migrations/
│   │   ├── 001_create_documents.sql    # Tabla vector store + HNSW index + RLS
│   │   ├── 002_create_rate_limits_and_logs.sql  # Rate limiting + observabilidad
│   │   ├── 003_match_documents_fn.sql  # RPC match_documents con prioridad por idioma
│   │   ├── 004_create_chat_cache.sql
│   │   ├── 005_enable_rls_rate_limits.sql
│   │   ├── 006_prioritize_cronix_stats.sql  # Estadísticas compartidas entre idiomas
│   │   ├── 007_hybrid_search.sql       # Columna fts GIN + RPC match_documents_hybrid (RRF)
│   │   ├── 008_preserve_hybrid_vector_candidate.sql  # Conserva el mejor candidato vectorial
│   │   ├── 009_replace_profile_overview.sql  # Reemplazo atómico de profile-overview
│   │   └── 010_hardening_and_observability.sql  # Rate limit atómico, limpieza y telemetría chat_logs
│   └── tests/
│       ├── hardening_and_observability.test.sql  # pgTAP — rate limit atómico, limpieza y chat_logs
│       ├── match_documents.test.sql    # pgTAP — prioridad por idioma y cronix-stats
│       ├── match_documents_hybrid.test.sql  # pgTAP — búsqueda híbrida y RRF
│       ├── replace_profile_overview.test.sql  # pgTAP — permisos y reversión del seed
│       └── rls.test.sql                # pgTAP — políticas RLS
│
├── scripts/
│   └── ingest.ts                       # Deno — ingesta CV Markdown + cronix-stats → pgvector
│
├── .kiro/
│   └── specs/
│       └── portfolio-conversational-agent/
│           ├── requirements.md         # Requisitos funcionales con acceptance criteria
│           ├── design.md               # Arquitectura, modelos, propiedades de corrección
│           └── tasks.md                # Plan de implementación — 13 tareas, completadas
│
├── .github/
│   └── workflows/
│       ├── update-cronix-stats.yml     # Webhook desde repo Cronix → actualiza stats
│       └── supabase-keepalive.yml      # Ping diario — evita que el free tier se pause
│
├── cronix-stats.json                   # Métricas en vivo de Cronix
├── .env.example                        # Plantilla de variables de entorno
├── .gitignore
├── package.json                        # Scripts de test + dev dependencies
├── vitest.config.js                    # Config Vitest + jsdom
├── CHAT_AGENT_SETUP.md                 # Guía detallada de setup del agente
└── PENDIENTE_SETUP.md                  # Checklist de pasos de infraestructura
```

---

## Stack tecnológico

### Portafolio

| Capa | Tecnología |
|------|-----------|
| Frontend | HTML5, CSS3, JavaScript ES2022 vanilla |
| Fuentes | Inter + Space Grotesk (Google Fonts) |
| Iconos | Unicons, Font Awesome 6 |
| Animaciones | CSS custom + IntersectionObserver API |
| Formulario | FormSubmit (sin backend) |
| Typed effect | Typed.js 2.0 |
| Deploy | Vercel |

### Agente conversacional

> **Sin frameworks de orquestación de IA.** El pipeline RAG completo está implementado desde cero: sin LangChain, sin LangGraph, sin LlamaIndex. Solo SDKs oficiales y `fetch` nativo de Deno llamando directamente a las APIs. Mismo patrón que Cronix.

| Capa | Tecnología |
|------|-----------|
| Widget frontend | Vanilla JS IIFE — zero dependencies |
| Edge Function | Deno / TypeScript (Supabase) — pipeline RAG custom |
| Embeddings | Supabase `gte-small` — 384 dims (**gratis**) via `fetch` |
| Vector DB | PostgreSQL + pgvector, índice HNSW |
| LLM | Groq `openai/gpt-oss-120b` y `openai/gpt-oss-20b`, con Cerebras como respaldo opcional |
| Rate limiting | PostgreSQL `rate_limits` — ventana deslizante 60s |
| Logging | PostgreSQL `chat_logs` — SHA-256, RLS |
| Ingesta | Script Deno — CV en Markdown y estadísticas en JSON, con `@supabase/supabase-js` |

### Automatización

| Herramienta | Uso |
|-------------|-----|
| GitHub Actions | Webhook desde Cronix → actualiza `cronix-stats.json` |
| GitHub Actions | Keep-alive diario contra Supabase (`supabase-keepalive.yml`) |

El free tier de Supabase pausa un proyecto tras ~7 días sin actividad. Un proyecto
pausado pierde su registro DNS y el widget falla con *"the agent is currently
unavailable"* hasta restaurarlo a mano. El workflow ejecuta un `SELECT` trivial
sobre `documents` cada día: la consulta tiene que llegar a Postgres para contar
como actividad — la raíz de la API REST devuelve 401 y no sirve.

Corre a diario, no semanalmente: GitHub retrasa los cron bajo carga y un intervalo
de 7 días no deja margen para una ejecución perdida. Falla en rojo ante cualquier
respuesta que no sea 200, para que un proyecto pausado se note.

> GitHub desactiva los workflows programados en repos sin actividad durante 60
> días. Si ocurre, se reactiva desde la pestaña Actions.

### Testing

| Herramienta | Alcance |
|-------------|---------|
| Vitest + jsdom | Chat Widget |
| Deno test | Lógica de la Edge Function y E2E contra el proyecto desplegado |
| pgTAP | Políticas RLS, recuperación vectorial e híbrida, y reemplazo de `profile-overview` |
| fast-check | Pruebas de propiedades del widget y la Edge Function |

```bash
npm test          # widget
npm run test:edge # edge function (unitarios)
npm run test:db   # pgTAP — requiere `supabase start` (Docker)
npm run test:smoke:local # smoke y línea base locales con dependencias simuladas
npm run test:e2e  # e2e — usa SUPABASE_URL del entorno
npm run test:all  # los tres primeros
```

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

Abre `index.html` directamente en el navegador, o usa Live Server en VS Code.

Para correr los tests del widget:

```bash
npm install
npm test
```

---

## Agente conversacional — Setup de infraestructura

> **Costo total: $0** — Supabase free tier + Groq free tier.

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

Para el proyecto de este repositorio, `npm run db:migrate -- --dry-run --skip-vault`
permite revisar las migraciones pendientes mediante su referencia fija.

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
Las migraciones de `001` a `010` crean el almacén vectorial `documents` (con columna generada `fts` indexada en GIN),
las tablas `rate_limits`, `chat_logs` (incluyendo `outcome`, `provider`, `model` y `cited_count`) y `chat_cache`, las reglas de RLS y las
funciones `match_documents()`, `match_documents_hybrid()`, `replace_profile_overview()`, `check_rate_limit()` y `cleanup_expired_chat_state()`.

La migración `008` conserva el mejor fragmento vectorial entre los seis resultados del chat si RRF lo deja fuera.
El umbral sigue siendo `0.75`. El chat usa `match_documents` solo si la RPC híbrida no está disponible;
los errores durante la ejecución de la RPC no activan ese respaldo.

### 3. Secrets de la Edge Function

En el dashboard, en **Edge Functions → Secrets**, configure `GROQ_API_KEY` y
`ALLOWED_ORIGINS`. Agregue `CEREBRAS_API_KEY` para habilitar el proveedor de
respaldo. Si se omite, el agente solo usa Groq.

Supabase inyecta `SUPABASE_URL`, `SUPABASE_ANON_KEY` y
`SUPABASE_SERVICE_ROLE_KEY` en las funciones alojadas. Reserve el archivo `.env`
de la raíz para las herramientas locales y configure en el dashboard solo los
secrets de la función.

### 4. Deploy de la Edge Function

Aplique la migración `008` antes de desplegar `chat`. El nuevo despliegue usa el espacio de caché
`chat-answer-v6` para no reutilizar respuestas calculadas con el comportamiento anterior.

```bash
supabase functions deploy embed --remote=TU_PROJECT_REF
supabase functions deploy chat --remote=TU_PROJECT_REF --no-verify-jwt
```

### 5. Ingesta del knowledge base

`npm run ingest`, `npm run seed:availability`, `npm run seed:contact`, `npm run seed:profile` y `npm run dedupe`
cargan `.env` si está disponible. Las variables ya definidas en el entorno tienen
prioridad. Si falta el archivo, Deno emite un aviso y los comandos siguen usando
las variables del entorno, como en CI.

Copie `.env.example` a `.env` si necesita un archivo local. La ingesta y los tres
scripts de seed requieren `SUPABASE_URL`, `SUPABASE_ANON_KEY` y
`SUPABASE_SERVICE_ROLE_KEY`. `dedupe` solo requiere la URL y la clave
`service_role`.

```bash
npm run ingest
npm run seed:availability
npm run seed:contact
npm run seed:profile
```

Aplique la migración `009` antes de ejecutar `seed:profile`. El comando genera ambos embeddings
antes de enviar un único reemplazo transaccional con `service_role`. Si la generación o la escritura
falla, se conserva el par anterior de `profile-overview`. La RPC requiere `READ COMMITTED`, el
aislamiento normal de la llamada del seed, para que un reemplazo vea el anterior después de esperar el bloqueo.

### 6. Actualizar el endpoint en los HTML

Si utiliza otro proyecto de Supabase, actualice la URL de `window.__CHAT_ENDPOINT__` en `index.html` y `spanish/index.html`:

```html
<script>
  window.__CHAT_ENDPOINT__ = 'https://TU_PROJECT_REF.supabase.co/functions/v1/chat';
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

Las pruebas cubren la validación de mensajes y tokens, el umbral de recuperación,
el prompt del sistema, la caché, el control de origen y la generación con
respaldo entre proveedores.

`supabase/functions/deno.json` acota el proyecto a Deno; sin él, Deno sube al
`package.json` raíz y falla al resolver `npm:@types/node`.

### SQL (pgTAP)

```bash
supabase start     # requiere Docker
npm run test:db
```

La suite cubre las cuatro tablas (`documents`, `chat_logs`, `chat_cache` y
`rate_limits`) y el comportamiento de `match_documents`.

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
repetida y una abstención sin fuentes. Verifica el idioma del HTML y la inclusión
del script del widget en `/` y `/spanish/`; no ejecuta el widget en un navegador.
Un hit requiere telemetría `cache_hit` y ninguna llamada a embeddings,
recuperación ni modelo. Un miss se comprueba mediante las llamadas simuladas
esperadas, no por la duración de la respuesta.

La salida JSON informa estado de caché, respuesta y fuentes del smoke; además
registra p50 y p95 en milisegundos para 20 consultas seriales sin caché y 20
repeticiones equivalentes con caché caliente. El tiempo de cliente mide la
invocación y lectura de la respuesta en el mismo proceso; el tiempo de servidor
viene de la telemetría del handler. El proveedor y el modelo se identifican como
parte de la simulación. Estos tiempos no son comparables con producción ni
representan capacidad de carga.

### E2E (Deno test contra el proyecto desplegado)

```bash
npm run test:e2e
```

Exporte `SUPABASE_URL` para habilitar las consultas al agente desplegado.
`SUPABASE_SERVICE_ROLE_KEY` habilita la comprobación de `chat_logs` y
`GROQ_API_KEY` habilita los casos con el evaluador de Groq.

> **Por qué no basta con comprobar `HTTP 200`.** El pipeline falla abierto: si la
> `service_role` deja de ser válida, el rate limiting, la caché y el logging fallan
> en silencio y la función sigue respondiendo `200`. Ocurrió en producción y no se
> detectó. Por eso el E2E afirma que **aparece una fila nueva en `chat_logs`**, que
> la respuesta no viene vacía y que no contiene markdown.

---

## GitHub Actions — Keep-alive de Supabase

`.github/workflows/supabase-keepalive.yml` corre a diario (06:17 UTC) y hace un
`SELECT id FROM documents LIMIT 1` vía PostgREST. Evita que el free tier pause el
proyecto por inactividad.

Requiere dos secrets de repositorio: `SUPABASE_URL` y `SUPABASE_ANON_KEY`. La clave
anon es pública por diseño —va en el navegador, protegida por RLS— pero se mantiene
fuera del YAML de todas formas.

Se puede lanzar a mano desde la pestaña Actions (`workflow_dispatch`).

---

## GitHub Actions — Sincronización de Cronix Stats

Cuando está habilitado el envío externo de eventos, un nuevo commit en el repositorio de Cronix activa la actualización de `cronix-stats.json` mediante `repository_dispatch`.

**Requisito previo:** aplicar la migración `011_replace_cronix_stats.sql` en la base de datos de destino antes de ejecutar la nueva ingesta o habilitar el envío externo. Aplicar la migración no habilita el envío.

El workflow falla antes de actualizar `cronix-stats.json` si falta cualquiera de los secretos `SUPABASE_URL`, `SUPABASE_ANON_KEY` o `SUPABASE_SERVICE_ROLE_KEY`. La anotación de error no muestra sus valores.

La ingesta prepara todos los embeddings antes de reemplazar los documentos de Cronix e invalidar solo las respuestas en caché que citan esa fuente, en una sola transacción. Si falla la preparación o el reemplazo, la ingesta termina con error y conserva los documentos y la caché anteriores. La transacción no incluye la actualización previa del archivo en Git.

**Flujo:**

```
Cronix repo — nuevo commit
  │
  └─ Workflow en Cronix: curl POST a GitHub API
       │  event_type: cronix-stats-update
       │  payload: { appointments_total, active_tenants, last_commit_msg, ... }
       ▼
  portafolio — workflow update-cronix-stats.yml
       │
       ├─ Valida que estén configurados los secretos de Supabase
       ├─ Rebuild cronix-stats.json con nuevas métricas
       ├─ Mantiene últimas 9 entradas del changelog
       ├─ git commit + push [skip ci]
       └─ Re-ingesta cronix-stats.json en pgvector y limpia citas previas en chat_cache
```

**Para configurar en el repo de Cronix:**

1. Crear secret `PORTFOLIO_PAT` con un Personal Access Token con permiso `repo`
2. Agregar al workflow de Cronix:

```yaml
- name: Notify portfolio
  run: |
    curl -X POST \
      -H "Authorization: token ${{ secrets.PORTFOLIO_PAT }}" \
      -H "Accept: application/vnd.github.v3+json" \
      https://api.github.com/repos/ROMEROLUIS15/portafolio-luis-romero/dispatches \
      -d '{
        "event_type": "cronix-stats-update",
        "client_payload": {
          "appointments_total": 251,
          "appointments_this_month": 38,
          "active_tenants": 4,
          "tests_total": 1600,
          "last_commit_msg": "${{ github.event.head_commit.message }}",
          "commit_type": "feat",
          "version": "1.0.0"
        }
      }'
```

---

## Spec-Driven Development

Este proyecto sigue un proceso de spec-driven development. Los artefactos de diseño están versionados en `.kiro/specs/portfolio-conversational-agent/`:

| Archivo | Contenido |
|---------|-----------|
| `requirements.md` | 8 requisitos funcionales con user stories y acceptance criteria formales |
| `design.md` | Arquitectura completa, diagramas de flujo, modelos de datos, interfaces de componentes, 13 propiedades de corrección especificadas antes de escribir código |
| `tasks.md` | Plan de implementación con dependency graph en waves, trazabilidad requisito → tarea → test |

El proceso seguido:

```
requirements.md  →  design.md  →  tasks.md  →  implementación  →  tests
     (qué)           (cómo)       (plan)         (código)        (verificación)
```

---

## Variables de entorno

Consulte `.env.example` para los comandos npm y la guía de [configuración del agente](CHAT_AGENT_SETUP.md#local-development)
para servir las funciones con `supabase/functions/chat/.env.local`.

| Variable | Servicio | Dónde obtenerla |
|----------|----------|-----------------|
| `SUPABASE_URL` | Supabase | Dashboard → Settings → API → Project URL |
| `SUPABASE_ANON_KEY` | Supabase | Dashboard → Settings → API → anon public |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase | Dashboard → Settings → API → service_role |
| `GROQ_API_KEY` | Groq | console.groq.com → API Keys |
| `CEREBRAS_API_KEY` (opcional) | Cerebras | cloud.cerebras.ai → API Keys |
| `ALLOWED_ORIGINS` | CORS | Tu dominio de Vercel, e.g. `https://tu-portfolio.vercel.app` |
| `SUPABASE_SESSION_DB_URL` (opcional) | Supabase | Dashboard → Connect → Session pooler |

Mantenga los archivos `.env` y `.env.local` fuera de Git.

---

## Contacto

**Luis Romero**  
AI Engineer & Backend Developer  
📧 lueduar15@gmail.com  
💼 [LinkedIn](https://www.linkedin.com/in/hernandezrs955)  
🐙 [GitHub](https://github.com/ROMEROLUIS15)  
💬 [WhatsApp](https://wa.me/584247092980)
