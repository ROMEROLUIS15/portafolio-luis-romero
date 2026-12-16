export type Lang = 'en' | 'es';

export const CHUNK_MAX_TOKENS  = 350;  // Word-fallback token target. Chat caps chunks at 2100 chars.
export const CHUNK_OVERLAP     = 40;
export const SECTION_MAX_CHARS = 1200; // Keeps each section chunk well within gte-small's 512-token window
export const SKILLS_MAX_CHARS  = 1050; // Keeps grouped skills blocks complete and untruncated

// Synthetic lead-in prepended to each skills chunk so embeddings match generic
// "what technologies / languages / stack does he know?" queries.
const SKILLS_LEAD: Record<Lang, string> = {
  es: 'Tecnologías, lenguajes de programación, frameworks, stack técnico y herramientas que domina Luis Romero:',
  en: 'Technologies, programming languages, frameworks, technical stack and tools Luis Romero knows:',
};

/**
 * Naive token estimator: ~4 chars per token (GPT-style approximation).
 * Sufficient for chunking without importing a full tokenizer in Deno.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Splits plain text into overlapping chunks of ~maxTokens tokens using word
 * boundaries. Used for unstructured text and oversized single paragraphs.
 */
export function chunkText(
  text:      string,
  maxTokens: number = CHUNK_MAX_TOKENS,
  overlap:   number = CHUNK_OVERLAP
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const maxWords     = Math.max(1, Math.floor(maxTokens * 0.75));
  const overlapWords = Math.max(0, Math.floor(overlap   * 0.75));

  const chunks: string[] = [];
  let start = 0;

  while (start < words.length) {
    const end   = Math.min(start + maxWords, words.length);
    const chunk = words.slice(start, end).join(' ').trim();

    if (chunk.length > 0) chunks.push(chunk);
    if (end >= words.length) break;

    start = end - overlapWords;
    if (start <= 0) start = end; // guard against infinite loop
  }

  return chunks;
}

function stripTrailingDividers(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && /^[-*_]{3,}$/.test(out[out.length - 1].trim())) {
    out.pop();
  }
  while (out.length > 0 && out[out.length - 1].trim() === '') {
    out.pop();
  }
  return out;
}

/**
 * Groups `**Category:** ...` skills lines into thematic chunks up to
 * SKILLS_MAX_CHARS, prepending the skills lead-in to each chunk so no single
 * skills chunk approaches the embedding model's 512-token truncation boundary.
 */
function chunkSkills(categoryLines: string[], lead: string): string[] {
  const cleaned = categoryLines.map((l) => l.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current: string[] = [];

  const flush = () => {
    if (current.length === 0) return;
    chunks.push(`${lead}\n${current.join('\n')}`);
    current = [];
  };

  for (const line of cleaned) {
    const candidate = `${lead}\n${[...current, line].join('\n')}`;
    if (current.length > 0 && candidate.length > SKILLS_MAX_CHARS) {
      flush();
    }
    current.push(line);
  }
  flush();

  return chunks;
}

/**
 * Packs complete bullet/paragraph lines together with their section header
 * (and optional metadata subtitle, such as company dates/links) so split
 * sections never break mid-sentence or lose context.
 */
function chunkSectionItems(prefixLines: string[], bodyLines: string[]): string[] {
  const prefix = prefixLines.join('\n').trim();
  const items  = bodyLines.map((l) => l.trim()).filter(Boolean);
  if (items.length === 0) return prefix ? [prefix] : [];

  const chunks: string[] = [];
  let current: string[] = [];

  const formatChunk = (lines: string[]): string =>
    prefix ? `${prefix}\n${lines.join('\n')}` : lines.join('\n');

  const flush = () => {
    if (current.length === 0) return;
    chunks.push(formatChunk(current));
    current = [];
  };

  for (const item of items) {
    // A single item longer than SECTION_MAX_CHARS falls back to word chunking.
    if (formatChunk([item]).length > SECTION_MAX_CHARS) {
      flush();
      const maxFallbackTokens = Math.max(80, Math.floor((SECTION_MAX_CHARS - prefix.length - 1) / 4));
      for (const piece of chunkText(item, maxFallbackTokens, CHUNK_OVERLAP)) {
        chunks.push(prefix ? `${prefix}\n${piece}` : piece);
      }
      continue;
    }

    if (current.length > 0 && formatChunk([...current, item]).length > SECTION_MAX_CHARS) {
      flush();
    }
    current.push(item);
  }
  flush();

  return chunks;
}

/**
 * Section- and bullet-aware chunker for the curated CV markdown. Splits on
 * `#`/`##`/`###` headers, removes standalone horizontal dividers, divides
 * technical skills into bounded thematic chunks, and splits long experience
 * sections on complete bullet boundaries while repeating the section header
 * and metadata line on every piece.
 */
export function chunkMarkdown(text: string, lang: Lang, skillsLead = SKILLS_LEAD[lang]): string[] {
  const blocks = text
    .split(/\n(?=#{1,3} )/)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const rawBlock of blocks) {
    const lines = stripTrailingDividers(rawBlock.split('\n'));
    if (lines.length === 0) continue;

    const headerLine = /^#{1,3} /.test(lines[0]) ? lines[0].trim() : '';
    const afterHeader = headerLine ? lines.slice(1) : lines;
    const bodyText = afterHeader.join('\n').trim();

    // Drop standalone section headers with no content of their own (e.g. "## EXPERIENCIA").
    if (headerLine && bodyText.length < 20) continue;

    const categoryLines = lines.filter((l) => /^\*\*[^*]+:\*\*/.test(l.trim()));
    if (categoryLines.length >= 2) {
      chunks.push(...chunkSkills(categoryLines, skillsLead));
      continue;
    }

    const cleanBlock = lines.join('\n').trim();
    if (cleanBlock.length <= SECTION_MAX_CHARS) {
      chunks.push(cleanBlock);
      continue;
    }

    // Preserve the section header and any non-bullet metadata line (dates/location/URL)
    // as the shared prefix across all chunks of this section.
    const prefixLines: string[] = headerLine ? [headerLine] : [];
    let bodyStart = 0;
    while (bodyStart < afterHeader.length && afterHeader[bodyStart].trim() === '') {
      bodyStart++;
    }
    if (
      bodyStart < afterHeader.length &&
      headerLine &&
      !/^[-*]\s/.test(afterHeader[bodyStart].trim()) &&
      afterHeader[bodyStart].trim().length <= 250
    ) {
      prefixLines.push(afterHeader[bodyStart].trim());
      bodyStart++;
    }

    chunks.push(...chunkSectionItems(prefixLines, afterHeader.slice(bodyStart)));
  }

  return chunks;
}

export function chunkCronixStats(stats: Record<string, unknown>): string[] {
  const lines: string[] = [];

  for (const [key, value] of Object.entries(stats)) {
    if (key === 'changelog' && Array.isArray(value)) {
      for (const entry of value) {
        if (entry !== null && typeof entry === 'object') {
          const line = Object.entries(entry as Record<string, unknown>)
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ');
          lines.push(`Cronix changelog entry — ${line}`);
        }
      }
    } else {
      const serialized = typeof value === 'object' ? JSON.stringify(value) : String(value);
      lines.push(`Cronix ${key}: ${serialized}`);
    }
  }

  return chunkText(lines.join('\n'));
}

/**
 * Extracts an optional `--source=<name>` or `--source <name>` CLI filter so
 * automation can re-ingest a single source (such as `cronix-stats.json`).
 */
export function parseIngestSourceFilter(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--source=')) {
      const value = arg.slice('--source='.length).trim();
      return value || null;
    }
    if (arg === '--source' && i + 1 < args.length) {
      const value = args[i + 1].trim();
      return value || null;
    }
  }
  return null;
}
