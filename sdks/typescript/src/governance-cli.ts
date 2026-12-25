import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { compareGovernanceReports, summarizeGovernanceReport } from './governance.ts';

const usage = 'Usage: agentgate governance summary <report.json> [--json]\n' +
  '       agentgate governance diff <approved.json> <candidate.json> [--json]\n';
const limit = 4 * 1024 * 1024;

function localPath(path: string): boolean {
  return !!path && !path.startsWith('-') && !/^[\\/]{2}/.test(path) &&
    (!/^[a-z][a-z\d+.-]*:/i.test(path) || /^[a-z]:[\\/]/i.test(path));
}

// Never import configuration modules. Read at most one byte past the
// document limit, even when a file grows after the size check.
async function readDocument(path: string): Promise<unknown> {
  const file = await stat(path);
  if (!file.isFile() || file.size > limit) throw new RangeError();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { end: limit })) {
    size += chunk.length;
    if (size > limit) throw new RangeError();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

/** Offline, aggregate JSON only. Never print file names, parser errors or policy values. */
export async function runGovernance(args: string[]): Promise<number> {
  const [action, ...operands] = args;
  if (!operands.length && (action === '--help' || action === '-h')) {
    process.stdout.write(usage + 'Reads local UTF-8 JSON reports up to 4 MiB. Prints redacted JSON.\n' +
      'Exit 0 for clean, 1 for changes or inconsistent policy, 2 for invalid or incomparable evidence.\n');
    return 0;
  }
  if (operands.at(-1) === '--json') operands.pop();
  if (!((action === 'summary' && operands.length === 1) || (action === 'diff' && operands.length === 2)) ||
      !operands.every(localPath)) {
    process.stderr.write(usage);
    return 2;
  }
  try {
    const first = await readDocument(operands[0]);
    const result = action === 'summary' ? summarizeGovernanceReport(first)
      : compareGovernanceReports(first, await readDocument(operands[1]));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.ok ? 0 : 1;
  } catch {
    process.stderr.write('Invalid governance evidence. Check local UTF-8 JSON files (up to 4 MiB), schema and deployment labels.\n');
    return 2;
  }
}
