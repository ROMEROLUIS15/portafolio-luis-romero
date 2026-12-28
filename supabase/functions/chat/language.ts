/**
 * The language a message is written in, so the answer matches the visitor and
 * not the page. No side effects.
 *
 * Two steps, because each fails where the other is strong:
 *   1. Grammar words. They settle whole questions, even full of English
 *      technical terms ("que stack usas"), which mislead a statistical detector.
 *   2. ELD, a character n-gram detector, for phrases without grammar words
 *      ("crear cuenta gratis").
 * When neither is sure ("Python", half and half), the page language stays.
 */

import { eld } from 'npm:eld@2.0.1/small';
import { type Lang, normalizeLang } from './lib.ts';

const wordSet = (words: string) => new Set(words.trim().split(/\s+/));

// Closed classes only (articles, pronouns, prepositions, conjunctions, auxiliaries), without accents. Never add topic
// words to fix one question. Words of both languages ("a", "he", "me", "no", "son", "has") are left out.
const SPANISH_GRAMMAR = wordSet(`
  que cual cuales quien quienes como cuando cuanto cuanta cuantos cuantas donde porque
  el la los las un una unos unas lo le les del al de en con por para sin sobre desde hasta entre y o pero si
  mi tu su sus tus nos se te esta este estos esto esa ese eso
  es eres soy fue ser hay ya muy mas tambien
`);
const ENGLISH_GRAMMAR = wordSet(`
  what which when where who whose how why
  the an of to in on at for from with without about into and or but if
  i you your his her she they their we our my it its this that these those there
  is are was were be been am do does did have had can could would should will
`);

/** Fewer words are usually names or technologies, and the detector guesses on them. */
const MIN_DETECTOR_WORDS = 3;

export function resolveMessageLang(message: string, pageLang: unknown): Lang {
  const page = normalizeLang(pageLang);
  const words = message.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/\p{L}+/gu) ?? [];
  const distinct = [...new Set(words)];
  const spanish = distinct.filter((word) => SPANISH_GRAMMAR.has(word)).length + (/[¿¡]/u.test(message) ? 1 : 0);
  const english = distinct.filter((word) => ENGLISH_GRAMMAR.has(word)).length;

  if (spanish && english && Math.abs(spanish - english) < 2) return page;
  if (spanish !== english) return spanish > english ? 'es' : 'en';
  if (words.length < MIN_DETECTOR_WORDS) return page;

  const detected = eld.detect(message);
  const { es = 0, en = 0 } = detected.getScores();
  if (es === en || !detected.isReliable()) return page;
  return es > en ? 'es' : 'en';
}
