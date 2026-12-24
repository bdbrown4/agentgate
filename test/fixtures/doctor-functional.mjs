// A disposable peer records startup and every actual request separately from
// Doctor's counters. No tool performs any real work.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, trace] = process.argv.slice(2);
const record = event => appendFileSync(trace, JSON.stringify(event) + '\n');
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const capabilities = mode === 'no-tools' ? {} : { tools: {} };
const cache = { resultType: 'complete', cacheScope: 'private', ttlMs: 0 };
const tool = name => ({
  name, description: 'private-case-description',
  inputSchema: {
    type: 'object', required: ['term'], additionalProperties: false,
    properties: { term: { type: 'string', minLength: 2 } },
  },
});
record({ started: true });
process.stderr.write('private-case-stderr\n');
let calls = 0;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line);
  record(request);
  const { id, method, params } = request;
  const reply = result => send({ id, result });
  const error = code => send({ id, error: { code, message: 'private-case-rpc-error' } });
  if (method === 'server/discover') {
    if (mode === 'legacy') error(-32601);
    else reply({ ...cache, capabilities, supportedVersions: ['2026-07-28'] });
  } else if (method === 'initialize') {
    reply({ protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'fixture', version: '1' } });
  } else if (method === 'tools/list') {
    if (!params.cursor) reply({ ...cache, tools: [tool('find')], nextCursor: 'private-case-cursor' });
    else {
      const tools = [tool('lookup')];
      if (mode === 'bad-list') tools.push({ ...tool('other'), inputSchema: { type: 'array' } });
      reply({ ...cache, tools });
    }
  } else if (method === 'tools/call') {
    calls++;
    if (calls === 2 && mode === 'timeout') continue;
    if (calls === 2 && mode === 'rpc-error') { error(-32603); continue; }
    const result = {
      content: [{ type: 'text', text: 'private-case-output private-case-match' }],
      structuredContent: { found: true },
    };
    if (calls === 2 && mode === 'tool-error') result.isError = true;
    if (calls === 2 && mode === 'partial') result.resultType = 'input_required';
    if (mode === 'modern' && params.name === 'find') result.structuredContent = [1, 2];
    reply(result);
  }
}
