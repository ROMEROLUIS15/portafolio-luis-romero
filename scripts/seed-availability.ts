/**
 * Seed script — Luis Romero's professional situation
 * Inserts an explicit, authoritative statement (ES + EN) into the `documents`
 * vector store so the agent answers "where does he work?" / "is he available?"
 * from fact instead of inferring it from the CV chunks.
 *
 * States that Luis is available for work and open to projects and offers, that
 * he currently works at Complexity, and how to contact him.
 *
 * The city is stated here as well as in the CV, for the same reason the start
 * date is: the CV carries "Mérida, Venezuela" only in its header chunk, which
 * loses the top-6 to a dozen chunks that all score ~0.81 on a location question
 * — "¿dónde vives?" retrieved six chunks, none of them the header, and the
 * agent answered that it did not have the detail. This chunk does rank on every
 * phrasing of that question, so the fact is reachable from here.
 *
 * Idempotent: replaces the rows of this source, so it is safe to re-run and never
 * duplicates rows.
 *
 * Usage:
 *   npm run seed:availability
 *
 * Requires: what seed-source.ts requires.
 */

import { seedSource } from './seed-source.ts';

const SOURCE = 'profile-availability';

const CONTENT: Record<'es' | 'en', string> = {
  es:
    'Situación profesional de Luis Romero. Trabaja como Backend Developer en Complexity ' +
    '(Texas, Estados Unidos, remoto) desde julio de 2026, un equipo con el que está comprometido y donde disfruta lo que hace. ' +
    'Luis vive en Mérida, Venezuela, y trabaja de forma remota; su ubicación, ciudad y país son esos. ' +
    'Su terreno es el desarrollo backend y la integración de IA en producción. ' +
    'Luis está disponible para trabajar y abierto a nuevos proyectos y ofertas, además de su trabajo actual en Complexity; ' +
    'cualquier propuesta o consulta la conversa directamente con quien se la plantea. ' +
    'Si quieres escribirle, puedes hacerlo a lueduar15@gmail.com o por WhatsApp al +58 424 709 2980.',
  en:
    "Luis Romero's professional situation. He works as a Backend Developer at Complexity " +
    '(Texas, United States, remote) since July 2026, a team he is committed to and where he enjoys the work. ' +
    'Luis lives in Mérida, Venezuela, and works remotely; that is his location, his city and his country. ' +
    'His ground is backend development and shipping AI to production. ' +
    'Luis is available for work and open to new projects and offers, alongside his current job at Complexity; ' +
    'any proposal or enquiry is discussed directly with whoever raises it. ' +
    'To write to him: lueduar15@gmail.com or WhatsApp +58 424 709 2980.',
};

if (import.meta.main) {
  await seedSource(SOURCE, { es: [CONTENT.es], en: [CONTENT.en] });
}
