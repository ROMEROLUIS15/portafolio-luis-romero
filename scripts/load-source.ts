/**
 * The one way texts reach `documents`: embed everything, keep the current rows, measure retrieval,
 * replace, measure again, and put the old rows back when a case that was found is not. Every load
 * records a text version, and so does a restore, with what was lost. No side effects here: the dependencies are in load-runtime.ts.
 */

import { losses, type Report } from './eval-retrieval.ts';

export interface SourceRow {
  content:    string;
  metadata:   Record<string, unknown>;
  embedding?: number[];
}

export type StoredRow = Required<SourceRow>;

export interface SourceLoad {
  source: string;
  rows:   SourceRow[];
  /** For a source with its own transactional RPC; the restore always goes through `replace`. */
  write?: (rows: StoredRow[]) => Promise<void>;
}

export interface LoadDeps {
  embed:       (text: string) => Promise<number[]>;
  read:        (source: string) => Promise<StoredRow[]>;
  /** Whether no source has any text. */
  isEmpty:     () => Promise<boolean>;
  /** One transaction. No rows removes the source: it did not exist before. */
  replace:     (source: string, rows: StoredRow[]) => Promise<void>;
  writeBackup: (path: string, text: string) => Promise<void>;
  /** Throws when retrieval cannot be measured. */
  measure:     () => Promise<Report>;
  /** Returns the version of the texts now stored. */
  record:      (source: string, evaluation: Record<string, unknown> | null) => Promise<string>;
  /** Returns an error message, or null. */
  clearCache:  (source: string) => Promise<string | null>;
  now:         () => number;
  log:         (line: string) => void;
}

/** Figures the automation publishes: no label depends on their wording, and they load unattended. */
const UNMEASURED = new Set(['cronix-stats.json', 'profile-metrics.json']);
const EMBEDDING_DIMENSIONS = 384;
const BACKUPS = 'evals/reports/backups';

const message = (error: unknown) => (error as Error).message;

async function embedAll(loads: SourceLoad[], deps: LoadDeps): Promise<StoredRow[][]> {
  const all: StoredRow[][] = [];
  for (const { source, rows } of loads) {
    const ready: StoredRow[] = [];
    // One at a time: the embed function cannot take parallel requests.
    for (const [index, row] of rows.entries()) {
      const embedding = row.embedding ?? await deps.embed(row.content);
      if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS || !embedding.every(Number.isFinite)) {
        throw new Error(`Invalid embedding for "${source}" chunk ${index}`);
      }
      ready.push({ ...row, embedding });
    }
    if (!ready.length) throw new Error(`No rows to load for "${source}"`);
    all.push(ready);
  }
  return all;
}

async function clearCaches(sources: string[], deps: LoadDeps): Promise<boolean> {
  let cleared = true;
  for (const source of sources) {
    const failure = await deps.clearCache(source);
    if (failure) {
      deps.log(`[load] Clearing cached answers of "${source}" failed: ${failure}`);
      cleared = false;
    }
  }
  return cleared;
}

interface Backup {
  source: string;
  rows:   StoredRow[];
  path:   string;
}

/** Whether every source got its previous rows back. */
async function restore(backups: Backup[], deps: LoadDeps): Promise<boolean> {
  let restored = true;
  for (const { source, rows, path } of backups) {
    try {
      await deps.replace(source, rows);
      deps.log(`[load] Restored the previous ${rows.length} rows of "${source}".`);
    } catch (error) {
      deps.log(`[load] RESTORE FAILED for "${source}": ${message(error)}. The previous rows are in ${path}`);
      restored = false;
    }
  }
  await clearCaches(backups.map(({ source }) => source), deps);
  return restored;
}

/** Restores and leaves a row saying why. Failing to record it changes nothing else. */
async function rollBack(backups: Backup[], why: Record<string, unknown>, name: string, deps: LoadDeps): Promise<void> {
  // An automatic load keeps no copy, so there is nothing to put back.
  const restored = await restore(backups, deps) && backups.length > 0;
  try {
    await deps.record(name, { restored, ...why });
  } catch (error) {
    deps.log(`[load] Recording the restore failed: ${message(error)}`);
  }
}

export const summary = (report: Report) => ({
  date:      report.date,
  chunks:    report.chunks,
  hit1:      report.metrics.reranked.all.hit1,
  hit6:      report.metrics.reranked.all.hit6,
  complete6: report.complete.reranked.all.complete6,
});

/** The figures and the result of every question, so a stored row tells which one changed. */
const evaluation = (report: Report) => ({
  ...summary(report),
  cases:         report.cases.map(({ name, lang, ranks }) => ({ name, lang, rank: ranks.reranked })),
  completeCases: report.completeCases.map(({ name, lang, missing }) => ({ name, lang, missing: missing.reranked })),
});

/** The questions the search does not answer in full, one line each. */
export const incomplete = (report: Report): string[] => [
  ...report.cases.filter(({ ranks }) => ranks.reranked === null || ranks.reranked > 6)
    .map(({ name, lang }) => `Not among the first 6: ${name} (${lang})`),
  ...report.completeCases.filter(({ missing }) => missing.reranked.length)
    .map(({ name, lang, missing }) => `Missing facts: ${name} (${lang}) ${missing.reranked.join(' ')}`),
];

function table(before: Report, after: Report): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const [was, is] = [summary(before), summary(after)];
  return [
    '| Retrieval | before | after |',
    '|---|---|---|',
    `| chunks | ${was.chunks} | ${is.chunks} |`,
    ...([['hit@1', 'hit1'], ['hit@6', 'hit6'], ['complete@6', 'complete6']] as const)
      .map(([name, key]) => `| ${name} | ${pct(was[key])} | ${pct(is[key])} |`),
  ].join('\n');
}

/**
 * Loads the sources as one. Returns the exit code: 0 loaded, 1 not kept or not finished (the log
 * says which), 2 nothing was changed.
 */
export async function guardedLoad(
  loads: SourceLoad[], deps: LoadDeps, { noEval = false }: { noEval?: boolean } = {},
): Promise<number> {
  const sources = loads.map(({ source }) => source);
  const name = sources.join(', ');
  if (noEval && !sources.every((source) => UNMEASURED.has(source))) {
    deps.log(`[load] --no-eval is only for ${[...UNMEASURED].join(' and ')}, not for ${name}. Nothing was loaded.`);
    return 2;
  }

  let rows: StoredRow[][];
  const backups: Backup[] = [];
  let before: Report | undefined;
  try {
    rows = await embedAll(loads, deps);
    if (!noEval) {
      const time = new Date(deps.now()).toISOString().slice(0, 19).replaceAll(':', '-');
      for (const source of sources) {
        const backup = { source, rows: await deps.read(source), path: `${BACKUPS}/${source}-${time}.json` };
        await deps.writeBackup(backup.path, JSON.stringify(backup.rows) + '\n');
        backups.push(backup);
      }
      // The first load of a project: there is nothing to lose, and an empty search cannot be measured.
      if (await deps.isEmpty()) deps.log('[load] The store has no texts yet: nothing to compare with.');
      else before = await deps.measure();
    }
  } catch (error) {
    deps.log(`[load] ${message(error)}\n[load] Nothing was loaded.`);
    return 2;
  }

  for (const [i, { source, write }] of loads.entries()) {
    try {
      await (write ? write(rows[i]) : deps.replace(source, rows[i]));
    } catch (error) {
      deps.log(`[load] Writing "${source}" failed: ${message(error)}`);
      // Including this one: a lost response does not tell whether it was written.
      await rollBack(backups.slice(0, i + 1), { failed: message(error) }, name, deps);
      return 1;
    }
  }

  let after: Report | undefined;
  if (before) {
    try {
      after = await deps.measure().catch(() => deps.measure());
    } catch (error) {
      deps.log(`[load] Retrieval could not be measured after the load: ${message(error)}`);
      await rollBack(backups, { failed: message(error) }, name, deps);
      return 1;
    }
    deps.log(table(before, after));
    for (const line of incomplete(after)) deps.log(`[load] ${line}`);
    const lost = losses(before, after);
    if (lost.length) {
      for (const { metric, name: found } of lost) deps.log(`[load] lost ${metric}: ${found}`);
      await rollBack(backups, { ...evaluation(after), lost: lost.map(({ metric, name }) => ({ metric, name })) },
        name, deps);
      deps.log('[load] The load was not kept.');
      return 1;
    }
  }

  let failed = false;
  try {
    const version = await deps.record(name, after ? evaluation(after) : null);
    deps.log(`[load] Loaded ${rows.flat().length} rows of ${name}. Text version ${version}.`);
  } catch (error) {
    deps.log(`[load] The rows are loaded, but recording the text version failed: ${message(error)}`);
    failed = true;
  }
  return await clearCaches(sources, deps) && !failed ? 0 : 1;
}
