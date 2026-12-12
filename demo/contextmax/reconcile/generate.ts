// Writes the deterministic corpus, its manifest and the held-out answer key.
//
//   npm run contextmax:corpus
//
// The corpus is regenerated from scenario.ts, so it is reproducible: same
// facts in, same bytes out. The answer key is written OUTSIDE the corpus
// directory and is never part of what goes to the model.
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAnswerKey, renderDocuments } from './scenario.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CORPUS_DIR = path.join(here, 'corpus');
export const MANIFEST_PATH = path.join(here, 'corpus.manifest.json');
export const ANSWER_KEY_PATH = path.join(here, 'answer-key.json');

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface CorpusManifest {
  root: string;
  allowlist: string[];
  documents: { path: string; sha256: string; chars: number }[];
  totalChars: number;
  /** sha256 over "path\0sha256\n" lines, sorted by path. */
  digest: string;
}

export function manifestDigest(documents: { path: string; sha256: string }[]): string {
  const lines = [...documents].sort((a, b) => a.path.localeCompare(b.path)).map((doc) => `${doc.path}\0${doc.sha256}\n`);
  return sha256(lines.join(''));
}

async function main(): Promise<void> {
  const documents = renderDocuments();
  await rm(CORPUS_DIR, { recursive: true, force: true });
  await mkdir(CORPUS_DIR, { recursive: true });

  const entries: CorpusManifest['documents'] = [];
  for (const doc of documents) {
    const target = path.join(CORPUS_DIR, doc.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, doc.text, 'utf8');
    entries.push({ path: doc.path, sha256: sha256(doc.text), chars: doc.text.length });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const manifest: CorpusManifest = {
    root: 'corpus',
    allowlist: ['.md'],
    documents: entries,
    totalChars: entries.reduce((sum, doc) => sum + doc.chars, 0),
    digest: manifestDigest(entries),
  };
  await writeFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(ANSWER_KEY_PATH, `${JSON.stringify(computeAnswerKey(), null, 2)}\n`, 'utf8');

  console.log(`corpus: ${entries.length} documents, ${manifest.totalChars.toLocaleString('en-US')} chars (~${Math.ceil(manifest.totalChars / 4).toLocaleString('en-US')} tokens)`);
  console.log(`digest: sha256:${manifest.digest}`);
  console.log(`manifest: ${path.relative(here, MANIFEST_PATH)}`);
  console.log(`answer key (held out): ${path.relative(here, ANSWER_KEY_PATH)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
