// The limited-context retrieval baseline for the comparison.
//
// Defined BEFORE measuring, so the comparison cannot be tuned after the
// fact:
//   - documents are split into paragraph chunks of at most 400 tokens
//     (1,600 chars, 4 chars per token)
//   - the query is the task question
//   - chunks are ranked with BM25 (k1=1.2, b=0.75) and taken best-first
//     until the 6,000-token budget is full
//   - a chunk is never split: if it does not fit, it is skipped
//   - the baseline sees ONLY the selected chunks, with the same task and
//     output contract as the long-context run
import type { LoadedDocument } from './loader.ts';

export interface Chunk {
  source: string;
  index: number;
  text: string;
  chars: number;
}

export const CHUNK_CHARS = 1600;
export const RETRIEVAL_BUDGET_TOKENS = 6000;
export const RETRIEVAL_BUDGET_CHARS = RETRIEVAL_BUDGET_TOKENS * 4;

/** Split documents into paragraph chunks of at most CHUNK_CHARS. */
export function chunkDocuments(documents: { path: string; text: string }[], chunkChars = CHUNK_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  for (const doc of documents) {
    const paragraphs = doc.text.split(/\n\n+/);
    let current = '';
    const flush = () => {
      if (!current.trim()) return;
      chunks.push({ source: doc.path, index: chunks.length, text: current, chars: current.length });
      current = '';
    };
    for (const paragraph of paragraphs) {
      if (paragraph.length > chunkChars) {
        flush();
        for (let offset = 0; offset < paragraph.length; offset += chunkChars) {
          current = paragraph.slice(offset, offset + chunkChars);
          flush();
        }
        continue;
      }
      if (current.length + paragraph.length + 2 > chunkChars) flush();
      current = current ? `${current}\n\n${paragraph}` : paragraph;
    }
    flush();
  }
  return chunks;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** BM25 scores for every chunk against the query. */
export function bm25Scores(chunks: Chunk[], query: string, k1 = 1.2, b = 0.75): number[] {
  const queryTerms = [...new Set(tokenize(query))];
  const docTokens = chunks.map((chunk) => tokenize(chunk.text));
  const docLengths = docTokens.map((tokens) => tokens.length);
  const avgLength = docLengths.reduce((sum, length) => sum + length, 0) / Math.max(1, docLengths.length);

  const df = new Map<string, number>();
  for (const tokens of docTokens) {
    const seen = new Set(tokens);
    for (const term of queryTerms) if (seen.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const idf = (term: string) => {
    const n = df.get(term) ?? 0;
    return Math.log(1 + (chunks.length - n + 0.5) / (n + 0.5));
  };

  return docTokens.map((tokens, index) => {
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const freq = tf.get(term) ?? 0;
      if (!freq) continue;
      const denom = freq + k1 * (1 - b + (b * docLengths[index]) / Math.max(1, avgLength));
      score += idf(term) * ((freq * (k1 + 1)) / denom);
    }
    return score;
  });
}

export interface Retrieval {
  chunks: Chunk[];
  chars: number;
  approxTokens: number;
  text: string;
  /** Chunks that were ranked but did not fit the budget. */
  skipped: number;
}

/** Rank chunks and take them best-first until the budget is full. */
export function selectForRetrieval(chunks: Chunk[], query: string, budgetChars = RETRIEVAL_BUDGET_CHARS): Retrieval {
  const scores = bm25Scores(chunks, query);
  const ranked = chunks
    .map((chunk, index) => ({ chunk, score: scores[index] }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.chunk.source.localeCompare(b.chunk.source) || a.chunk.index - b.chunk.index);

  const selected: Chunk[] = [];
  let chars = 0;
  let skipped = 0;
  for (const { chunk } of ranked) {
    if (chars + chunk.chars > budgetChars) {
      skipped += 1;
      continue;
    }
    selected.push(chunk);
    chars += chunk.chars;
  }
  selected.sort((a, b) => a.source.localeCompare(b.source) || a.index - b.index);
  const text = selected.map((chunk) => `=== ${chunk.source} (chunk ${chunk.index}) ===\n${chunk.text}`).join('\n\n');
  return { chunks: selected, chars, approxTokens: Math.ceil(chars / 4), text, skipped };
}

export function documentsForBaseline(documents: LoadedDocument[]): { path: string; text: string }[] {
  return documents.map((doc) => ({ path: doc.path, text: doc.text }));
}
