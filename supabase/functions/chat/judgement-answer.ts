// Questions about what Luis thinks or would do.
// The answer is written as typed parts that cite their sources, so each one can be checked alone.

import {
  callLlmWithFallback,
  cleanAnswerText,
  factSections,
  FALLBACK,
  InvalidLlmResponseError,
  largeModelProviders,
  parseJsonObject,
  withContact,
  type ChatAnswer,
  type ChunkResult,
  type Lang,
  type LlmAttempt,
  type LlmClock,
  type LlmProvider,
} from './lib.ts';
import { checkStatements, type Kept, uncheckedAnswer } from './claim-check.ts';
import type { Evidence } from './decision.ts';

const PROMPT = `You are the assistant on the portfolio of Luis Romero, an AI and backend engineer. Visitors, often recruiters or technical leads, speak to you as if you were him: "you" and "your" mean Luis. You speak about him in the third person, like someone who knows his work well.

FACTS below is all you know. Three principles rule every answer:
1. Say what FACTS states, at the size FACTS states it. One case is one case, not a habit; a plan is not a result; a test with simulated data is not production; "helped to" is not "caused"; a level or a description is given as written, without concluding what it would allow him to do. Never add a date, figure, technology, reason or opinion.
2. Keep every fact with its owner. Name the project or company of each fact. FACTS comes in sections: what is said of one project, or of this chat, never describes another.
3. Whatever the question takes for granted and FACTS does not state is not true: neither confirm it nor deny it. Do not say that something never happened because FACTS does not mention it. Do not compare Luis with other people.

Build the answer from an opening and the parts that follow it, each of one or two sentences:
- "position": what Luis thinks, would do or how he decides, only when FACTS states it as his criterion. Apply it to the visitor's situation without adding techniques, tools or reasons.
- "fact": something FACTS states about Luis, his work or this chat.
- "gap": the detail the visitor asked for and FACTS does not say. One short sentence saying that you do not have that detail, only if it matters to the question.
Positions and facts cite in sourceIds the exact chunks that state them. No part repeats another.

First decide kind:
- "judgement": asks what he would do, decide, choose, change or expect. If FACTS states his criterion on that topic, open with that position as a direct answer, then the real case behind it: what he did or what happened, in which project. When FACTS holds no such case, the position stands alone; stating the criterion again is not a case. If it does not, open with a real case only if it helps the visitor who asked this, told as a case, and leave his view as the gap. When it asks why him or what he would bring, his strongest concrete results in FACTS are the answer.
- "fact": asks what he did, knows, has or is, or how this chat works. Open with the fact that answers it, and give the details that matter to the question. When it asks for several things (techniques, tools, projects, results), cover all that FACTS states on that subject, each with what it does and its project, one part each.

The opening is always a position or a fact, never what is missing. Choose its sourceIds first: the chunks that bear on the question. Then write what those chunks state, named as what it is. A related real fact is welcome only if it really helps the visitor who asked this. Only when no fact, however it is worded, answers the question or a real part of it, or really helps with it, leave the opening text empty and add no parts: the visitor is then told that the detail is not available. Different wording is never a reason to leave it empty. What is missing goes after the opening, as the gap.

Set needsContact to true when the visitor asks whether Luis is available, is looking for work or can be hired, or how to contact him. To the first three the answer is yes: Luis is available for work and open to new projects and offers. Do not mention his current job there unless they ask where he works, and add no schedule, contract type or salary.

Answer in {{LANGUAGE}}, in plain text without markdown, warm and professional. Use 25 to 110 words, and up to 220 when the question asks for several things. The parts are shown joined as one text, so they must read as a single answer. The visitor cannot see FACTS: never mention it, nor facts, chunks, information provided, a context or being a model.

FACTS
`;

const PART_TYPES = ['position', 'fact', 'gap'] as const;
const KINDS = ['judgement', 'fact'] as const;

/** A judgement answer as written. */
export interface Draft {
  kind: (typeof KINDS)[number];
  needsContact: boolean;
  parts: Array<{ type: (typeof PART_TYPES)[number]; text: string; sourceIds: unknown[] }>;
}

function parseDraft(raw: string): Draft {
  const { opening, ...reply } = parseJsonObject(raw);
  const parts = Array.isArray(reply.parts) ? [{ ...opening as object, type: 'fact' }, ...reply.parts] : reply.parts;
  const value = { ...reply, parts } as unknown as Draft;
  if (!KINDS.includes(value.kind) || !Array.isArray(value.parts)
    || !value.parts.every(part => PART_TYPES.includes(part?.type) && typeof part.text === 'string'
      && Array.isArray(part.sourceIds))) {
    throw new InvalidLlmResponseError('invalid_output', 'wrong_shape');
  }
  return value;
}

/** A single round over the sources the grader approved. */
export async function generateJudgementAnswer(
  message: string,
  chunks: ChunkResult[],
  lang: Lang,
  opts: {
    providers: LlmProvider[];
    fetchImpl?: typeof fetch;
    clock?: LlmClock;
    observeAttempt?: (event: LlmAttempt) => void;
    remaining: () => number;
    /** Every chunk the grader read. */
    graded: ChunkResult[];
    observe?: (found: Evidence) => void;
  },
): Promise<ChatAnswer & { verified: boolean }> {
  const { remaining, observe, graded, ...calls } = opts;

  async function write() {
    const byId = new Map(chunks.map((chunk, i) => [`chunk-${i + 1}`, chunk]));
    const facts = factSections(
      [...byId].map(([id, chunk]) => ({ ...chunk, source: `${id} | ${chunk.source}` })), lang, message);
    const text = { type: 'string' };
    const flag = { type: 'boolean' };
    const sourceIds = { type: 'array', items: { type: 'string', enum: [...byId.keys()] } };
    const object = (properties: Record<string, unknown>) =>
      ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
    const properties = {
      needsContact: flag,
      kind: { type: 'string', enum: KINDS },
      // Its source is chosen before its text: asked for the text first, the model wrote what is missing.
      opening: object({ sourceIds, text }),
      parts: { type: 'array', items: object({ type: { type: 'string', enum: PART_TYPES }, text, sourceIds }) },
    };
    const prompt = PROMPT.replace('{{LANGUAGE}}', lang === 'es' ? 'neutral Spanish' : 'English')
      + facts;
    const { draft } = await callLlmWithFallback(prompt, message, {
      ...calls,
      providers: largeModelProviders(opts.providers),
      chainMs: remaining(),
      protocol: {
        responseFormat: { type: 'json_schema', json_schema: { name: 'answer_parts', strict: true, schema: {
          type: 'object', additionalProperties: false, required: Object.keys(properties), properties } } },
        observeAttempt: attempt => opts.observeAttempt?.({ ...attempt, step: 'judgement' }),
        decode: raw => {
          const draft = parseDraft(raw);
          const answered = draft.parts.some(part => part.type !== 'gap' && part.text.trim());
          return { outcome: answered ? 'answered' as const : 'abstained' as const, draft };
        },
      },
    });
    return { draft, byId };
  }

  /** Null when no position or fact survives: a gap alone is never an answer. */
  async function verify({ draft, byId }: Awaited<ReturnType<typeof write>>) {
    observe?.({ judgement: draft });
    const parts = draft.parts.map(part => ({
      type: part.type,
      text: cleanAnswerText(part.text),
      ids: part.type === 'gap' ? [] : [...new Set(part.sourceIds.filter((id): id is string => byId.has(id as string)))],
    }));
    const claims = parts.filter(part => part.text && part.ids.length)
      .map(part => ({ ...part, chunks: part.ids.map(id => byId.get(id)!) }));
    // Every cited chunk once: a part may turn out to be stated by the source of another.
    const checked = claims.length
      ? await checkStatements(message, claims.map(claim => claim.text),
        [...new Set(claims.flatMap(claim => claim.chunks))], [...byId.values()],
        { ...calls, chainMs: remaining(), graded, observe })
      : [];
    observe?.({ stage: claims.length ? 'check' : 'writer' });
    if (!checked) return uncheckedAnswer(lang);

    const kept: Kept[] = [];
    let claim = 0;
    for (const part of parts) {
      if (part.type === 'gap') {
        if (part.text) kept.push({ kind: 'missing', text: part.text, quoted: [] });
        continue;
      }
      if (!part.text || !part.ids.length) continue;
      const result = checked[claim++];
      if (result) kept.push(result);
    }

    // What only says that a detail is missing cites nothing and never stands alone.
    if (!kept.some(({ kind }) => kind !== 'missing')) return null;
    const cited = new Set(kept.flatMap(({ kind, quoted }) => kind === 'missing' ? [] : quoted));
    observe?.({ cited: [...cited] });
    const answer = kept.map(({ text }) => /[.!?…]$/.test(text) ? text : `${text}.`).join(' ');
    return {
      outcome: 'answered' as const,
      answer: draft.needsContact === true ? withContact(answer, lang) : answer,
      sources: [...new Set([...cited].map(chunk => chunk.source))],
      citedCount: cited.size,
      verified: true,
    };
  }

  return await verify(await write())
    ?? { outcome: 'abstained', answer: FALLBACK[lang], sources: [], citedCount: 0, verified: true };
}
