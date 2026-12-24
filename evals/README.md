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
| `--repeats <n>` | Repeticiones por caso (1 a 50) | 3 |
| `--burst <n>` | Preguntas simultáneas (0 a 9) | 9 |
| `--out <carpeta>` | Destino de los reportes | `evals/reports` |
| `--baseline <archivo>` | Línea base con la que se compara | `evals/baseline.json` |
| `--save-baseline` | Guarda esta corrida como línea base | no |
| `--allow-many` | Permite más de 60 solicitudes | no |
| `--pace-ms`, `--cooldown-ms` | Pausas; solo para probar contra un servidor local | 6500, 61000 |

El plan gratuito de Groq admite 100 solicitudes diarias por modelo y OpenRouter es
pago; por eso el comando informa la cantidad antes de empezar.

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

Mide solo el primer paso del RAG: si la búsqueda trae un fragmento que alcance para
responder. Usa 40 preguntas etiquetadas (20 temas en español e inglés) de
`evals/retrieval-cases.ts`.

```bash
npm run eval:retrieval
```

No necesita `.env`: toma la dirección y la clave pública de `index.html`. No usa Groq
ni OpenRouter y no cambia nada en producción; solo lee los fragmentos, calcula
embeddings y ejecuta búsquedas.

| Método | Qué ordena |
|---|---|
| `vector` | Todos los fragmentos elegibles por similitud semántica |
| `keywords` | Solo los que coinciden por palabras, según la búsqueda de texto de PostgreSQL |
| `hybrid` | La búsqueda de producción, que combina ambos y devuelve 6 |

- **hit@k:** porcentaje de preguntas con al menos un fragmento suficiente entre los primeros k (1, 3 y 6).
- **MRR@6:** promedio de `1 / posición` del primer fragmento suficiente; vale 0 si no está entre los 6.

El reporte (`evals/reports`, Markdown y JSON) incluye la posición por caso, lo que
devolvió la búsqueda híbrida cuando falló y los casos que acierta un método y no el
otro. Con 40 preguntas las diferencias son orientativas, no estadísticamente
significativas.

Las etiquetas se ajustan leyendo los fragmentos, nunca según los resultados. Si el
contenido cambia y una etiqueta deja de coincidir, el comando lo informa antes de medir.

`npm run eval:retrieval -- --save-baseline` guarda la corrida en
`evals/retrieval-baseline.json`. Las siguientes listan los casos que la búsqueda
híbrida ganó o perdió respecto de ella.

| Código | Significado |
|---|---|
| 0 | Sin aciertos perdidos (o sin línea base) |
| 1 | La búsqueda híbrida perdió al menos un acierto de la línea base |
| 2 | No se pudo medir: una etiqueta sin fragmento, una solicitud fallida, una línea base ilegible u otro error |
