import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { analyzeToolResult, type EfficiencyReport } from './efficiency.ts';

const usage = 'agentgate efficiency <fixture.json|-> [--json] [--max-bytes N]';
const limit = 4 * 1024 * 1024;

// A fixture is data. Never import a gateway config, fetch a URL or print
// parser diagnostics containing a portion of a shopper's response.
async function fixture(path: string): Promise<unknown> {
  if (path !== '-') {
    const file = await stat(path);
    if (!file.isFile() || file.size > limit) throw new RangeError();
  }
  const source = path === '-' ? process.stdin : createReadStream(path);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > limit) throw new RangeError();
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return JSON.parse(text);
}

function format(report: EfficiencyReport): string {
  const lines = [
    'AgentGate efficiency report',
    '  JSON bytes            ' + report.bytes,
    '  Estimated tokens      ~' + report.estimatedTokens,
    '  Repeated objects      ' + report.repeatedObjects,
    '  Repeated image URLs   ' + report.repeatedImageUrls,
    '  JSON text mirror      ' + (report.textMirror ? 'yes' : 'no'),
  ];
  if (report.maxBytes !== undefined) {
    lines.push('  Byte budget           ' + report.maxBytes + (report.overBudget ? ' (exceeded)' : ' (within budget)'));
  }
  if (report.recommendations.length) {
    lines.push('', 'Suggestions', ...report.recommendations.map(text => '  - ' + text));
  }
  return lines.join('\n');
}

export async function runEfficiency(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(usage + '\nRead one UTF-8 JSON fixture up to 4 MiB. Use - for stdin.\n');
    return 0;
  }
  const invalid = () => {
    process.stderr.write('Usage: ' + usage + '\n');
    return 2;
  };
  let path: string | undefined;
  let maxBytes: number | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json' && !json) {
      json = true;
    } else if (arg === '--max-bytes' && maxBytes === undefined) {
      const value = args[++i] ?? '';
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return invalid();
      maxBytes = Number(value);
    } else {
      if (!arg || path !== undefined || (arg !== '-' && arg.startsWith('-'))) return invalid();
      if (/^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(arg)) return invalid();
      path = arg;
    }
  }
  if (!path) return invalid();
  let report: EfficiencyReport;
  try {
    report = analyzeToolResult(await fixture(path), { maxBytes });
  } catch {
    process.stderr.write('agentgate efficiency: expected a readable local UTF-8 JSON fixture within the analysis limits (4 MiB, 100,000 values, depth 64).\n');
    return 2;
  }
  process.stdout.write((json ? JSON.stringify(report, null, 2) : format(report)) + '\n');
  return report.overBudget ? 1 : 0;
}
