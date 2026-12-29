# Evaluación del chat

Este comando pregunta varias veces cada caso al chat **desplegado**, califica las
respuestas y compara los aciertos con una línea base.

```bash
npm run eval:chat
```

Necesita `SUPABASE_URL` (exportada o en `.env`); no usa ninguna clave. Antes de la
primera corrida, despliegue `chat`: una versión sin el encabezado
`x-chat-cache: skip` responde desde la caché y la corrida no sirve.

Por defecto corre 9 preguntas de reclutador, 3 veces cada una, más una ráfaga de 9
simultáneas: 36 solicitudes en unos 4 a 5 minutos. Los casos están en
`supabase/functions/chat/eval-cases.ts`, compartidos con las pruebas E2E.

## Opciones

Se pasan después de `--`, por ejemplo
`npm run eval:chat -- --cases availability --repeats 10 --burst 0`.

| Opción | Efecto | Por defecto |
|---|---|---|
| `--cases <patrón>` | Casos cuyo nombre coincide (expresión regular) | los de reclutador |
| `--all` | Todos los casos | no |
| `--rephrased` | Las preguntas reformuladas en lugar de la lista normal | no |
| `--repeats <n>` | Repeticiones por caso (1 a 50) | 3 |
| `--burst <n>` | Preguntas simultáneas (0 a 9) | 9 |
| `--out <carpeta>` | Destino de los reportes | `evals/reports` |
| `--baseline <archivo>` | Línea base con la que se compara | `evals/baseline.json` |
| `--save-baseline` | Guarda esta corrida como línea base | no |
| `--allow-many` | Permite más de 60 solicitudes | no |
| `--pace-ms`, `--cooldown-ms` | Pausas; solo para probar contra un servidor local | 6500, 61000 |

El plan gratuito de Groq admite 100 solicitudes diarias por modelo y OpenRouter es
pago; por eso el comando informa la cantidad antes de empezar.

## Preguntas reformuladas

```bash
npm run eval:chat -- --rephrased --allow-many
```

Hace 20 preguntas de reclutador con 4 redacciones cada una (80 casos, en
`supabase/functions/chat/eval-rephrased.ts`): la redacción no debe cambiar la
respuesta. Con `--rephrased`, `--repeats` vale 1 y `--burst` 0 salvo que se indiquen,
y `--cases` filtra dentro de estos casos. Son más de 60 solicitudes, por eso pide
`--allow-many`; tarda unos 9 minutos al ritmo del límite de 10 por minuto.

Los patrones no ven un dato inventado con otras palabras: después de cambiar el
prompt o el contenido, lea las respuestas en el reporte (el JSON tiene todas; el
Markdown, solo las que no pasaron).

## Cómo leer el reporte

- **Passed:** aciertos sobre respuestas calificadas. Las ocupadas y las inválidas no cuentan.
- **Abstained:** respuestas sin fuentes; cuentan como fallo, salvo en los casos donde
  abstenerse es lo correcto (`mayAbstain`).
- **Busy:** el chat respondió que está ocupado.
- **Bad sources:** fuente equivocada o ausente.
- **Invalid:** no se pudo medir (límite por IP, sin respuesta u otro HTTP 4xx). Un HTTP 5xx es un fallo.
- **Consistency:** promedio de palabras compartidas entre repeticiones (0 a 1). Es informativo.
- **Burst:** se informa aparte y no entra en la comparación.

El reporte incluye una consulta con el token de la corrida: ejecútela en el editor
SQL de Supabase para ver proveedor, host y motivo de rechazo de cada intento.

## Comparación y código de salida

Se usa la prueba exacta de Fisher de una cola sobre los aciertos, por caso y en
conjunto, con `p <= 0,05`. Si hay diferencia pero no alcanza, el reporte dice
`not enough repeats to tell`. Con 3 repeticiones solo se detecta, por caso, pasar de
3/3 a 0/3. Como se prueban varios casos, una marca aislada puede ser azar:
confírmela con `--cases <nombre> --repeats 10`. Un caso cuya pregunta o criterio
cambió no se compara.

| Código | Significado |
|---|---|
| 0 | Sin regresiones |
| 1 | Algún caso, o el conjunto, empeoró más de lo esperable por azar |
| 2 | No se pudo medir: opciones inválidas, demasiadas solicitudes o un caso sin ninguna respuesta válida |

Sin línea base no hay comparación. Créela desde una corrida real con
`--save-baseline` (no se guarda si hubo mediciones inválidas) y versione ese archivo.
Los reportes contienen solo preguntas de prueba y respuestas públicas.

# Evaluación de la búsqueda

Mide solo la recuperación del RAG (búsqueda y reordenamiento): si trae lo que hace
falta para responder. Usa dos grupos de preguntas etiquetadas de
`evals/retrieval-cases.ts`, en español e inglés:

- 40 preguntas (20 temas) a las que alcanza con un fragmento (`CASES`).
- 24 preguntas (12 temas) que necesitan varios datos (`COMPLETE_CASES`).

```bash
npm run eval:retrieval
```

Toma la dirección y la clave pública de `index.html`. Para reordenar necesita
`OPENROUTER_API_KEY` (exportada o en `.env`); sin ella termina con código 2. **Cada
corrida es paga** (OpenRouter, unos 0,0002 USD por pregunta); el reporte informa el
costo total y la latencia p50/p95 del reordenamiento. No usa Groq y no cambia nada en
producción.

El chat prueba primero Voyage y luego OpenRouter. La evaluación usa solo OpenRouter:
el mismo modelo (`rerank-3`), sin el límite de 3 solicitudes por minuto de la cuota
gratuita de Voyage, que haría durar más de 20 minutos una corrida de 60 preguntas.

| Método | Qué ordena |
|---|---|
| `vector` | Todos los fragmentos elegibles por similitud semántica |
| `keywords` | Solo los que coinciden por palabras, según la búsqueda de texto de PostgreSQL |
| `hybrid` | La búsqueda híbrida, que combina ambos y devuelve 6 |
| `reranked` | Los 40 de la búsqueda híbrida reordenados; los primeros 6 son el orden de producción cuando hay reordenador |

- **hit@k:** porcentaje de preguntas con al menos un fragmento suficiente entre los primeros k (1, 3 y 6).
- **MRR@6:** promedio de `1 / posición` del primer fragmento suficiente; vale 0 si no está entre los 6.
- **complete@6:** porcentaje de preguntas con varios datos que tienen todos entre los primeros 6.
- **coverage@6:** promedio de la proporción de datos presentes entre los primeros 6.

El reporte (`evals/reports`, Markdown y JSON) incluye la posición por caso, lo que
devolvió la búsqueda híbrida cuando falló, los casos que acierta un método y no el
otro (híbrida contra vectorial) y los datos que faltan en cada pregunta con varios,
para `hybrid` y `reranked`. Con tan pocas preguntas las diferencias son
orientativas, no estadísticamente significativas.

Línea base del 2026-12-29 (142 fragmentos, 40 candidatos):

| Método | hit@1 | hit@3 | hit@6 | complete@6 | coverage@6 |
|---|---|---|---|---|---|
| `hybrid` | 55 % | 75 % | 90 % | 58,3 % | 71,5 % |
| `reranked` | 95 % | 100 % | 100 % | 91,7 % | 97,2 % |

No se compara con la del 2026-12-26 (70 fragmentos): sus etiquetas buscaban frases y no
reconocían el mismo dato escrito de otra forma.

Si el reordenador falla, el comando lo reintenta una vez; si vuelve a fallar, la
corrida no sirve (código 2). El orden híbrido nunca se informa como reordenado.

Las etiquetas se ajustan leyendo los fragmentos, nunca según los resultados. Si el
contenido cambia y una etiqueta deja de coincidir, el comando lo informa antes de medir.
Al agregar o reescribir un texto, sume su redacción a los casos cuyo dato declara, en los dos idiomas.

`npm run eval:retrieval -- --save-baseline` guarda la corrida en
`evals/retrieval-baseline.json`. Las siguientes listan los casos en que `reranked`
ganó o perdió un hit@6 o un complete@6 respecto de ella. Con una línea base anterior al
reordenamiento se compara su orden híbrido con el reordenado, sin complete@6.

| Código | Significado |
|---|---|
| 0 | Sin aciertos perdidos (o sin línea base) |
| 1 | `reranked` perdió al menos un hit@6 o un complete@6 de la línea base |
| 2 | No se pudo medir: falta la clave, una etiqueta sin fragmento, una solicitud o el reordenador fallaron, una línea base ilegible u otro error |

# Cargas protegidas

Toda carga de textos (`npm run ingest` y `seed:*`) ejecuta esta misma medición antes y
después. Si un caso que estaba entre los 6 primeros (o completo) se pierde, o la segunda
medición falla dos veces, restaura las filas anteriores. El respaldo queda en
`evals/reports/backups/` y la medición, con el resultado de cada pregunta, en la tabla
`corpus_versions`; una carga restaurada también deja su fila, con lo que se perdió.
Por eso cada carga es paga.

`npm run release:chat` compara la búsqueda con `evals/retrieval-baseline.json` antes de
desplegar y registra en `evals/releases.jsonl` cada intento de despliegue, fallido o no,
con las respuestas a sus preguntas de control.

La línea base de respuestas (`evals/baseline.json`) requiere una corrida paga para
renovarse; no se renovó con estos cambios.
