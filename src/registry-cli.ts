import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { buildRegistryManifest, validateRegistryManifest } from './registry-manifest.ts';

const usage = 'agentgate registry export <card.json>\n' +
  '       agentgate registry validate <server.json>';
const limit = 1024 * 1024;

// Treat the file as data, never a config module. Bound the stream even if
// the file changes while it is being read.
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

/** Offline helpers only. The operator reviews and publishes the result separately. */
export async function runRegistry(args: string[]): Promise<number> {
  const [action, path] = args;
  if (args.length === 1 && (action === '--help' || action === '-h')) {
    process.stdout.write('Usage: ' + usage + '\n' +
      'Use a local UTF-8 JSON file up to 1 MiB. Export prints server.json to stdout.\n' +
      'Checks the fixed public HTTPS profile offline. Review the output before publishing.\n');
    return 0;
  }
  if (args.length !== 2 || (action !== 'export' && action !== 'validate') ||
      !path || path.startsWith('-') || /^[\\/]{2}/.test(path) ||
      (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path))) {
    process.stderr.write('Usage: ' + usage + '\n');
    return 2;
  }
  let document: unknown;
  try {
    document = await readDocument(path);
  } catch {
    process.stderr.write('agentgate registry: expected a readable local UTF-8 JSON file up to 1 MiB.\n');
    return 2;
  }
  if (action === 'validate') {
    const reason = validateRegistryManifest(document);
    if (reason) {
      process.stderr.write('agentgate registry: ' + reason + '\n');
      return 1;
    }
    process.stdout.write('server.json passed local validation for the remote-only profile.\n');
    return 0;
  }
  try {
    const manifest = buildRegistryManifest(document);
    process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
    return 0;
  } catch (error) {
    process.stderr.write('agentgate registry: ' + (error instanceof TypeError ? error.message : 'invalid card') + '\n');
    return 1;
  }
}
