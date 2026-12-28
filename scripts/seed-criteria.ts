/**
 * Seed script: Luis's judgement, by topic
 * Inserts what he would do and why (ES + EN) into the `documents` vector store: scaling,
 * starting again, priorities, when not to use AI, disagreements and trusting an agent. A
 * question whose re-ranked winner is one of these texts gets the judgement answer.
 *
 * Approved by Luis. Change a word only with his approval.
 *
 * Idempotent, like the other seeds.
 *
 * Usage:
 *   npm run seed:criteria
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
 */

import { CRITERIA_SOURCE } from '../supabase/functions/chat/lib.ts';
import { seedSource } from './seed-source.ts';

export const CONTENT: Record<'es' | 'en', string[]> = {
  es: [
    'Criterio de Luis para escalar un sistema: qué se rompería primero si creciera mucho y cómo se enteraría antes que los clientes. En Cronix, lo primero que se rompería es la base de datos, por su límite de lectura y escritura. Ya le pasó: en octubre de 2026 dejó de responder, y 1,17 millones de consultas internas del panel ayudaron a agotarla. Las reemplazó por avisos directos que no pasan por la base. Para enterarse a tiempo vigilaría el consumo de la base y no solo los errores. Antes de ampliar la capacidad haría una prueba de carga para encontrar el nuevo límite.',
    'Qué haría distinto Luis si empezara de nuevo y qué aprendió. Haría cambios más chicos desde el primer día: en Cronix integró pull requests de más de 38.000 líneas, muy difíciles de revisar, y hoy divide el trabajo en entregas pequeñas, cada una con sus pruebas. Tampoco conectaría el panel de Cronix a la base de datos en tiempo real sin medir antes cuánto consume: esas suscripciones ayudaron a agotarla en octubre de 2026.',
    'Criterio de Luis para priorizar con poco tiempo, poco presupuesto o una fecha límite encima. Recorta el alcance, no las pruebas ni la seguridad. Primero hace lo que resuelve el problema principal del cliente y deja por escrito lo que se posterga. En Motosmax Cordialidad entregó por fases y llevó el agente a WhatsApp, donde ya estaban los clientes del taller.',
    'Criterio de Luis sobre cuándo no usar IA o un modelo de lenguaje. Si el código puede responder con certeza, no usa un modelo. En IBIME Connect, si el dato está en la base, responde el código. En Voice Call Agent, el código calcula la fecha de la cita en lugar del modelo. Tampoco usaría un modelo cuando un error es caro y nadie puede revisarlo antes.',
    'Criterio de Luis ante un desacuerdo con un cliente, un jefe o un colega. No discute opiniones: muestra evidencia y alternativas. En Complexity auditó el backend al llegar, presentó los hallazgos y le aprobaron el plan de remediación, que dirigió sin frenar el roadmap. Si después de ver la evidencia deciden otra cosa, respeta la decisión y deja el riesgo por escrito. No cede cuando quedarían datos personales expuestos.',
    'Criterio de Luis para confiar en un agente de IA que escribe en datos reales. La confianza no se le da al modelo: se construye en el código. En Voice Call Agent, el agente que agenda citas en Cronix, el código comprueba si el cliente escuchó completa la lectura de la reserva; si no, la repite y no agenda nada. En Complexity, los perfiles de empresa y los borradores de producto que arma un agente no se publican sin aprobación humana. Empezaría dando al agente solo permiso de lectura y le daría permiso de escritura cuando las pruebas lo respalden.',
  ],
  en: [
    'Luis\'s criterion for scaling a system: what would break first if it grew a lot and how he would find out before the customers. In Cronix, the first thing to break would be the database, because of its read and write limit. It already happened: in October 2026 it stopped responding, and 1.17 million internal queries from the dashboard helped exhaust it. He replaced them with direct messages that do not go through the database. To find out in time he would watch the database\'s consumption and not only the errors. Before adding capacity he would run a load test to find the new limit.',
    'What Luis would do differently if he started again and what he learned. He would make smaller changes from day one: in Cronix he merged pull requests of more than 38,000 lines, very hard to review, and today he splits the work into small deliveries, each with its tests. He would also not connect the Cronix dashboard to the database in real time without first measuring how much it consumes: those subscriptions helped exhaust it in October 2026.',
    'Luis\'s criterion for prioritizing with little time, a small budget or a deadline close. He cuts scope, not tests or security. He first does what solves the customer\'s main problem and writes down what is postponed. In Motosmax Cordialidad he delivered in phases and took the agent to WhatsApp, where the workshop\'s customers already were.',
    'Luis\'s criterion on when not to use AI or a language model. If code can answer with certainty, he does not use a model. In IBIME Connect, if the data is in the database, code answers. In Voice Call Agent, code works out the appointment date instead of the model. He would also not use a model when a mistake is expensive and nobody can review it first.',
    'Luis\'s criterion when he disagrees with a client, a boss or a colleague. He does not argue opinions: he shows evidence and alternatives. At Complexity he audited the backend on arrival, presented the findings and got the remediation plan approved, which he led without stopping the roadmap. If they decide otherwise after seeing the evidence, he respects the decision and leaves the risk in writing. He does not give in when personal data would be exposed.',
    'Luis\'s criterion for trusting an AI agent that writes to real data. Trust is not given to the model: it is built in the code. In Voice Call Agent, the agent that books appointments in Cronix, code checks whether the customer heard the whole read-back of the booking; if not, it repeats it and books nothing. At Complexity, the company profiles and product drafts an agent prepares are not published without human approval. He would start by giving the agent read-only permission and would grant write permission once the tests back it.',
  ],
};

if (import.meta.main) await seedSource(CRITERIA_SOURCE, CONTENT);
