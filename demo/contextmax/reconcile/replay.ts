// Offline replay of a recorded reconciliation run.
//
//   npm run contextmax:replay            # newest run
//   npm run contextmax:replay -- <file>   # one run file
//
// Re-parses and re-verifies the recorded answers with the current code, so a
// recorded result can be rechecked without an API key or a network call.
// This is a REPLAY of a recorded answer - it is clearly not a live run.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProposal } from './proposal.ts';
import { verifyProposal } from './verify.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const runsDir = path.join(here, 'runs');

const requested = process.argv[2];
let file = requested;
if (!file) {
  const entries = (await readdir(runsDir)).filter((name) => name.endsWith('.json') && name !== 'state.json' && name !== 'state-declined.json').sort();
  const newest = entries[entries.length - 1];
  if (!newest) throw new Error('no recorded runs - run npm run contextmax:reconcile first');
  file = path.join(runsDir, newest);
}

const record = JSON.parse(await readFile(file, 'utf8'));
const docPaths = new Set<string>(record.corpus.paths ?? []);

// The recorded run stores the corpus digest, not the document list; rebuild
// the path set from the corpus on disk so citations are checked for real.
const manifest = JSON.parse(await readFile(path.join(here, 'corpus.manifest.json'), 'utf8'));
for (const doc of manifest.documents as { path: string }[]) docPaths.add(doc.path);

console.log(`REPLAY (recorded answer, not a live run): ${path.basename(file)}`);
console.log(`  run ${record.run_id} at ${record.at}, model ${record.model}`);
console.log(`  corpus sha256:${record.corpus.digest.replace(/^sha256:/, '').slice(0, 16)}..., ${record.corpus.document_count} documents`);

for (const label of ['savant', 'baseline'] as const) {
  const entry = record[label];
  const parsed = parseProposal(entry.answer);
  if (!parsed.ok) {
    console.log(`  ${label}: recorded answer does not parse - ${parsed.error}`);
    continue;
  }
  const verification = verifyProposal(parsed.proposal, docPaths);
  console.log(`  ${label}: ${verification.factsPassed}/${verification.factsTotal} fact checks, citation accuracy ${verification.citationAccuracy}, citation recall ${verification.citationRecall}`);
  for (const check of verification.checks) console.log(`    ${check.pass ? 'PASS' : 'FAIL'} ${check.id} - ${check.detail}`);
}
