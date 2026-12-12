// Strict corpus loading for the reconciliation workflow.
//
// The generic demo loader (../corpus.ts) is forgiving on purpose: it skips
// unreadable files and stops at a character cap. This loader is the opposite,
// because a reconciliation that silently drops a document can produce a
// confidently wrong answer:
//
//   - every declared document must exist, unchanged (sha256 against the
//     manifest) - a missing or edited document is an error, not a warning
//   - nothing outside the allowlist is read, and anything excluded is listed
//   - the whole corpus must fit the size limit - it never truncates
//   - duplicate document ids are ambiguous and rejected
//   - after assembly, the first, middle and last documents are checked to be
//     present in the final text, so "loaded" means "actually in the request"
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CorpusManifest } from './generate.ts';
import { manifestDigest, sha256 } from './generate.ts';

export interface LoadedDocument {
  path: string;
  chars: number;
  sha256: string;
  text: string;
}

export interface LoadedCorpus {
  documents: LoadedDocument[];
  /** Exactly what goes to the model: every document with a header. */
  text: string;
  chars: number;
  approxTokens: number;
  digest: string;
  /** Files present but not read, with the reason. */
  excluded: { path: string; reason: string }[];
}

export interface LoadOptions {
  corpusDir: string;
  manifest: CorpusManifest;
  /** Hard limit on the assembled corpus. Default 400_000 chars. */
  maxChars?: number;
}

async function walk(dir: string, base: string, found: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, found);
    else if (entry.isFile()) found.push(path.relative(base, full).split(path.sep).join('/'));
  }
}

export async function loadCorpusStrict({ corpusDir, manifest, maxChars = 400_000 }: LoadOptions): Promise<LoadedCorpus> {
  const info = await stat(corpusDir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`corpus directory is missing: ${corpusDir}`);

  const present: string[] = [];
  await walk(corpusDir, corpusDir, present);

  const allowlist = new Set(manifest.allowlist);
  const excluded: LoadedCorpus['excluded'] = [];
  const candidates: string[] = [];
  for (const rel of present) {
    if (allowlist.has(path.extname(rel).toLowerCase())) candidates.push(rel);
    else excluded.push({ path: rel, reason: `not in the allowlist (${manifest.allowlist.join(', ')})` });
  }

  const declared = new Map(manifest.documents.map((doc) => [doc.path, doc]));
  const seen = new Set<string>();
  for (const rel of candidates) {
    if (seen.has(rel)) throw new Error(`ambiguous document id: ${rel} appears twice`);
    seen.add(rel);
    if (!declared.has(rel)) throw new Error(`unexpected document: ${rel} is not in the manifest (regenerate or remove it)`);
  }
  const missing = manifest.documents.filter((doc) => !seen.has(doc.path)).map((doc) => doc.path);
  if (missing.length) throw new Error(`missing documents: ${missing.join(', ')}`);

  const documents: LoadedDocument[] = [];
  let chars = 0;
  for (const rel of candidates) {
    const text = await readFile(path.join(corpusDir, rel), 'utf8');
    const digest = sha256(text);
    const want = declared.get(rel);
    if (want && want.sha256 !== digest) {
      throw new Error(`document changed since the manifest was generated: ${rel} (expected ${want.sha256.slice(0, 12)}, got ${digest.slice(0, 12)})`);
    }
    chars += text.length;
    if (chars > maxChars) {
      throw new Error(`corpus is larger than the ${maxChars.toLocaleString('en-US')} char limit at ${rel} - refusing to truncate silently`);
    }
    documents.push({ path: rel, chars: text.length, sha256: digest, text });
  }
  documents.sort((a, b) => a.path.localeCompare(b.path));

  const text = documents.map((doc) => `=== ${doc.path} ===\n${doc.text}`).join('\n\n');

  // Coverage: the first, middle and last documents must be in the final text.
  const probes = [documents[0], documents[Math.floor(documents.length / 2)], documents[documents.length - 1]];
  for (const probe of probes) {
    if (!probe) continue;
    const marker = `=== ${probe.path} ===`;
    const count = text.split(marker).length - 1;
    if (count !== 1) throw new Error(`coverage check failed: ${probe.path} appears ${count} times in the assembled corpus`);
  }

  const digest = manifestDigest(documents);
  if (digest !== manifest.digest) throw new Error(`corpus digest does not match the manifest (${digest.slice(0, 12)} != ${manifest.digest.slice(0, 12)})`);

  return { documents, text, chars, approxTokens: Math.ceil(chars / 4), digest, excluded };
}
