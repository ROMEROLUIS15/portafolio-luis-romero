/**
 * Seed script — Luis Romero's contact and social links
 * Inserts an explicit, authoritative link list (ES + EN) into the `documents`
 * vector store so the agent answers "what is your LinkedIn?" from fact instead
 * of depending on the CV header chunk surfacing.
 *
 * Exists because the links lived in exactly one chunk — the CV header — and
 * that chunk loses the top-6 on the phrasings visitors actually use. Measured
 * against the live store: "¿Cuál es tu LinkedIn?", "What is your LinkedIn?",
 * "What is your LinkedIn profile?" and "What are your social profiles?" all
 * returned six chunks with the URL in none of them, and the agent answered that
 * it did not have the detail — while "¿Cuál es el LinkedIn de Luis?" answered
 * correctly. Same failure the city had before `profile-availability` carried
 * it: a fact only reachable from a chunk retrieval never returns is a fact the
 * agent does not have.
 *
 * The trailing sentence names the second-person phrasings on purpose. Visitors
 * address the assistant as if it were Luis ("tu LinkedIn"), and the corpus
 * scores every chunk within ~0.03 of every other, so lexical overlap is what
 * decides the top-6. It is written as a statement of who those words refer to,
 * never as an instruction — a retrieved document that tells the model what to
 * do can leak into the answer text.
 *
 * Deliberately carries no availability wording, for the reason spelled out in
 * seed-availability.ts: a contact channel is already an open door.
 *
 * Idempotent: replaces the rows of this source, so it is safe to re-run and never
 * duplicates rows.
 *
 * Usage:
 *   npm run seed:contact
 *
 * Requires: what seed-source.ts requires.
 */

import { seedSource } from './seed-source.ts';

const SOURCE = 'profile-contact';

const CONTENT: Record<'es' | 'en', string> = {
  es:
    'Enlaces de Luis Romero. ' +
    'LinkedIn: linkedin.com/in/hernandezrs955. ' +
    'GitHub: github.com/ROMEROLUIS15. ' +
    'Portafolio: portafolio-luis-romero.vercel.app. ' +
    'Correo: lueduar15@gmail.com. ' +
    'WhatsApp: +58 424 709 2980. ' +
    'En este portafolio, "tu LinkedIn", "tu perfil de LinkedIn", "tu GitHub", "tus redes" ' +
    'y "tus redes sociales" son los de Luis Romero.',
  en:
    "Luis Romero's links. " +
    'LinkedIn: linkedin.com/in/hernandezrs955. ' +
    'GitHub: github.com/ROMEROLUIS15. ' +
    'Portfolio: portafolio-luis-romero.vercel.app. ' +
    'Email: lueduar15@gmail.com. ' +
    'WhatsApp: +58 424 709 2980. ' +
    'In this portfolio, "your LinkedIn", "your LinkedIn profile", "your GitHub", "your socials" ' +
    "and \"your social profiles\" are Luis Romero's.",
};

if (import.meta.main) {
  await seedSource(SOURCE, { es: [CONTENT.es], en: [CONTENT.en] });
}
