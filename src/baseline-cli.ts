import { open, writeFile } from 'node:fs/promises';
import { BaselineError, captureBaseline, compareBaseline, type BaselineOptions } from './baseline.ts';

const usage = [
  'agentgate baseline capture <url> --profile NAME --out FILE [--endpoint URL]',
  'agentgate baseline compare <url> --profile NAME --against FILE',
  'Both accept --timeout MS, --json and --header-env NAME.',
  'Use one Authorization or X-API-Key header in the environment variable.',
  'Authenticated capture requires --endpoint. Comparison uses the approved endpoint.',
  'Keep files private. Capture never replaces a file or approves the result.',
].join('\n');

function parse(args: string[]) {
  const [mode, site, ...rest] = args;
  if ((mode !== 'capture' && mode !== 'compare') || !site || site.startsWith('-')) {
    throw new BaselineError('expected baseline capture or compare and a site URL');
  }
  const capture = mode === 'capture';
  const allowed = new Set(['--profile', '--timeout', '--header-env', '--json', ...(capture ? ['--out', '--endpoint'] : ['--against'])]);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    const value = name === '--json' ? 'yes' : rest[++i];
    if (!allowed.has(name) || flags.has(name) || !value || value.startsWith('-')) {
      throw new BaselineError('unexpected, repeated or incomplete option');
    }
    flags.set(name, value);
  }
  const profile = flags.get('--profile');
  const file = flags.get(capture ? '--out' : '--against');
  if (!profile || !file || /^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(file) || /[\x00-\x1f]/.test(file)) {
    throw new BaselineError('provide --profile and a local file path');
  }
  const options: BaselineOptions = { profile, endpoint: flags.get('--endpoint') };
  const timeout = flags.get('--timeout');
  if (timeout !== undefined) {
    if (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2_147_483_647) throw new BaselineError('expected a positive integer timeout');
    options.timeoutMs = Number(timeout);
  }
  const env = flags.get('--header-env');
  if (env !== undefined) {
    const header = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(env) ? process.env[env] : undefined;
    const match = header && /^(authorization|x-api-key): *([\x20-\x7e]+)$/i.exec(header);
    if (!match) throw new BaselineError('expected one credential header in the named environment variable');
    options.headers = { [match[1]]: match[2] };
  }
  return { mode, site, options, file };
}

// The maximum accepted listing fits in 4 MiB including JSON indentation.
const maxBytes = 4 * 1024 * 1024;

async function readApproved(path: string): Promise<unknown> {
  try {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw new Error();
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size !== stat.size) throw new Error();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
    } finally {
      await file.close();
    }
  } catch {
    throw new BaselineError('expected a readable, bounded UTF-8 baseline JSON file');
  }
}

export async function runBaseline(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(usage + '\n');
    return 0;
  }
  const json = args.includes('--json');
  const output = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  try {
    const { mode, site, options, file } = parse(args);
    if (mode === 'capture') {
      const contract = await captureBaseline(site, options);
      const text = JSON.stringify(contract, null, 2) + '\n';
      if (Buffer.byteLength(text) > maxBytes) throw new BaselineError('candidate exceeds the baseline file limit');
      try {
        await writeFile(file, text, { mode: 0o600, flag: 'wx' });
      } catch {
        throw new BaselineError('cannot create candidate. Use a new file in a private directory.');
      }
      if (json) output({ kind: 'agentgate-baseline-capture', schemaVersion: 1, status: 'captured', toolCount: contract.tools.length, toolCalls: 0 });
      else process.stdout.write('Captured ' + contract.tools.length + ' tools. Review the private candidate before approval. No tools called.\n');
      return 0;
    }
    const comparison = await compareBaseline(site, await readApproved(file), options);
    if (json) output(comparison);
    else {
      process.stdout.write(comparison.status + ' - ' + comparison.reason + '\n');
      for (const entry of comparison.changes) {
        const name = entry.tool ? entry.tool + ' ' : '';
        const hint = entry.before === undefined ? '' : ' (' + (entry.before ?? 'absent') + ' -> ' + (entry.after ?? 'absent') + ')';
        process.stdout.write('  ' + name + entry.field + hint + '\n');
      }
    }
    return comparison.status === 'pass' ? 0 : comparison.status === 'inconclusive' ? 2 : 1;
  } catch (error) {
    const status = error instanceof BaselineError ? error.status : 'inconclusive';
    const reason = error instanceof BaselineError ? error.message : 'could not complete baseline operation';
    if (json && (args[0] === 'compare' || args[0] === 'capture')) {
      const kind = args[0] === 'compare' ? 'agentgate-baseline-comparison' : 'agentgate-baseline-capture';
      output({ kind, schemaVersion: 1, status, reason, ...(args[0] === 'compare' && { changes: [] }), toolCalls: 0 });
    } else process.stderr.write(status + ' - ' + reason + '\n' + usage + '\n');
    return status === 'blocked' ? 1 : 2;
  }
}
