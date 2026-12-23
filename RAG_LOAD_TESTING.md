# Carga y recuperación local del chat RAG

Desde la raíz del repositorio, con las dependencias de Deno ya presentes en su caché:

```bash
npm run test:smoke:local
npm run test:load:local
```

La prueba usa el handler real de Chat con `Request` y `Response` dentro del mismo proceso. No inicia un servidor HTTP. Supabase, los proveedores de modelos y el limitador son simulados. Deno bloquea la red y el acceso a las variables de entorno, no se lee ningún archivo `.env` y los proveedores externos tienen un costo de $0. Si falta una dependencia en caché, el comando falla sin descargarla.

## Escenarios

| Escenario | Solicitudes |
| --- | --- |
| Caché caliente, consultas nuevas y tráfico mixto | Tres tandas de 1, 5 y 10 solicitudes concurrentes por escenario, con 144 solicitudes en total. |
| Ráfaga y vuelta a la línea base | Una tanda mixta de 20 solicitudes y tres solicitudes mixtas de a una. |
| Timeout y recuperación | Un error de timeout inyectado en el Groq simulado activa el fallback a OpenRouter simulado; la siguiente consulta nueva vuelve a Groq simulado. No se espera un timeout real. |
| Denegación del limitador | Una respuesta 429 con `retry_after` sintético y sin llamadas a caché, embeddings, recuperación ni modelos. |

Son 170 solicitudes reportadas, además de una de calentamiento. En las respuestas exitosas, la prueba verifica el texto, la fuente y el estado de caché mediante la telemetría, el registro de auditoría y el recuento de llamadas a dependencias. Un hit no llama a embeddings, recuperación ni modelos.

## Lectura del reporte

La salida JSON incluye solicitudes y concurrencia por fase, p50/p95 del cliente y del handler, solicitudes por segundo, hits/misses, 429, 5xx y timeouts inyectados por separado. La tasa de fase abarca la ejecución de las solicitudes y la finalización de la auditoría y la caché simuladas. La latencia cliente mide invocación y lectura de respuesta sin transporte; la del handler viene de su auditoría. El 429 probado no tiene esa medición del handler, por lo que aparece como `null`. No se impone un umbral de latencia en esta prueba.

Los tiempos, la tasa y la recuperación son locales: no miden capacidad de producción, calidad del modelo remoto ni comportamiento del limitador alojado. La reingesta concurrente con respuestas en vuelo y la comprobación posterior al commit quedan pendientes de una prueba integral con base de datos aislada.
