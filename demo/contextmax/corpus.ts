// Loads a whole corpus - every document of a site, a repo or a set of
// folders - into one text block that goes to the model in a single request.
//
// There is deliberately no chunking, no embedding and no retrieval here:
// the point of the demo is that a long-context model can hold all of it at
// once and answer questions that span documents.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export interface CorpusRoot {
  /** Folder or file to include. */
  path: string;
  /** Extensions to keep for this root. Defaults to DEFAULT_EXTENSIONS. */
  extensions?: string[];
}

export interface CorpusDocument {
  /** Path relative to the corpus root, used as the document title. */
  path: string;
  chars: number;
  text: string;
}

export interface Corpus {
  roots: string[];
  documents: CorpusDocument[];
  /** Every document concatenated, with a header per file. */
  text: string;
  chars: number;
  /** Rough token estimate (4 chars per token) - the API reports the real count. */
  approxTokens: number;
}

export interface LoadCorpusOptions {
  extensions?: string[];
  /** Hard cap on the concatenated corpus. Default 8 MB of text. */
  maxChars?: number;
}

export const DEFAULT_EXTENSIONS = ['.md', '.mdx', '.ts', '.tsx', '.js', '.mjs', '.json', '.txt', '.astro', '.css', '.html'];

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '.astro', 'out', 'coverage', '.cache', '.vercel', 'pages']);

async function walk(target: string, extensions: string[], found: string[]): Promise<void> {
  const info = await stat(target).catch(() => null);
  if (!info) return;
  if (info.isFile()) {
    if (extensions.includes(path.extname(target).toLowerCase())) found.push(target);
    return;
  }
  if (!info.isDirectory()) return;
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await walk(path.join(target, entry.name), extensions, found);
    } else if (entry.isFile()) {
      await walk(path.join(target, entry.name), extensions, found);
    }
  }
}

/** Read every matching file under the roots into one corpus. */
export async function loadCorpus(roots: (CorpusRoot | string)[], options: LoadCorpusOptions = {}): Promise<Corpus> {
  const maxChars = options.maxChars ?? 8_000_000;
  const normalized = roots.map((root) => (typeof root === 'string' ? { path: root, extensions: options.extensions } : root));
  const files: { root: string; file: string; rootIsFile: boolean }[] = [];
  for (const root of normalized) {
    const resolved = path.resolve(root.path);
    const info = await stat(resolved).catch(() => null);
    const found: string[] = [];
    await walk(resolved, root.extensions ?? options.extensions ?? DEFAULT_EXTENSIONS, found);
    for (const file of found) files.push({ root: resolved, file, rootIsFile: info?.isFile() ?? false });
  }
  files.sort((a, b) => a.file.localeCompare(b.file));

  const documents: CorpusDocument[] = [];
  let chars = 0;
  for (const { root, file, rootIsFile } of files) {
    if (chars >= maxChars) break;
    const text = await readFile(file, 'utf8').catch(() => '');
    if (!text) continue;
    const title = rootIsFile ? path.basename(file) : path.relative(root, file).split(path.sep).join('/');
    documents.push({ path: title, chars: text.length, text });
    chars += text.length;
  }

  const text = documents.map((doc) => `=== ${doc.path} ===\n${doc.text}`).join('\n\n');
  return {
    roots: normalized.map((root) => path.resolve(root.path)),
    documents,
    text,
    chars,
    approxTokens: Math.ceil(chars / 4),
  };
}

/** A short human summary of a loaded corpus. */
export function corpusSummary(corpus: Corpus): string {
  return `${corpus.documents.length} documents, ${corpus.chars.toLocaleString('en-US')} chars (~${corpus.approxTokens.toLocaleString('en-US')} tokens)`;
}
