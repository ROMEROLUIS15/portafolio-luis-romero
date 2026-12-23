# Evaluación del chat

Este comando pregunta varias veces cada caso al chat **desplegado**, califica las
respuestas y compara los aciertos con una línea base.

```bash
npm run eval:chat
```

Necesita `SUPABASE_URL` (exportada o en `.env`); no usa ninguna clave. Antes de la
primera corrida, despliegue `chat`: una versión sin el encabezado
`x-chat-cache: skip` responde desde la caché y la corrida no sirve.

Por defecto corre 7 preguntas de reclutador, 3 veces cada una, más una ráfaga de 9
simultáneas: 30 solicitudes en unos 3 a 4 minutos. Los casos están en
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
- **Abstained:** respuestas sin fuentes; cuentan como fallo.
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
