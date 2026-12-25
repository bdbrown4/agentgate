// Run the StateStore conformance kit against the stores an extension author
// is likely to swap in: the sample file store and the built-in in-memory one.
//
//   node --experimental-strip-types examples/extension/conformance/run.ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../../../sdks/typescript/src/state.ts';
import { createFileStore } from '../file-store.ts';
import { checkStore } from './state-store-conformance.ts';

const dir = mkdtempSync(join(tmpdir(), 'conformance-'));
const results = [
  await checkStore('memory', new MemoryStore()),
  await checkStore('file', createFileStore(join(dir, 'store.json')), { expiry: true }),
];

let failed = false;
for (const result of results) {
  console.log(`${result.failures.length ? 'FAIL' : 'ok  '} ${result.name}: ${result.passed} checks passed, ${result.failures.length} failed`);
  for (const failure of result.failures) console.log(`     ${failure}`);
  failed ||= result.failures.length > 0;
}
process.exitCode = failed ? 1 : 0;
