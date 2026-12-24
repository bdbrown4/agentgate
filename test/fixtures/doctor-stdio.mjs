// A line-oriented MCP peer in a real child process. The private trace records
// every message, including unexpected calls, independently of Doctor's report.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, trace, ...args] = process.argv.slice(2);
const record = value => appendFileSync(trace, JSON.stringify(value) + '\n');
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\r\n');
const tool = name => ({
  name, description: 'private-stdio-description',
  inputSchema: { type: 'object', properties: { term: { type: 'string', description: 'private-stdio-field' } } },
  annotations: { readOnlyHint: true, destructiveHint: false },
});

record({ args, inherited: !!process.env.DOCTOR_PRIVATE, forwarded: process.env.DOCTOR_ALLOWED === 'private-stdio-allowed' });
process.stderr.write('private-stdio-stderr\n');
// Exercise the actual SDK transport in one case. Load it before reading stdin
// so the first request is still waiting when the SDK attaches its listener.
let sdk;
if (mode === 'sdk') {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = new McpServer({ name: 'independent', version: '1.0.0' });
  server.registerTool('find', { description: 'Search the catalog', annotations: { readOnlyHint: true } },
    () => { throw new Error('Unexpected business call'); });
  sdk = () => server.connect(new StdioServerTransport());
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => {
  record({ eof: true });
  if (mode === 'linger') {
    setInterval(() => {}, 1000);
    setTimeout(() => process.exit(0), 10_000);
  }
});
const metadata = {
  serverInfo: { name: 'fixture', version: '1.0.0' },
  capabilities: mode === 'resources' ? { resources: {} } : { tools: {} },
  instructions: 'private-stdio-instructions',
};
let firstPage;
input.on('line', line => {
  const message = JSON.parse(line);
  record(message);
  if (sdk) return;
  const { id, method, params } = message;
  if (method === 'server/discover') {
    if (mode === 'ignore') return;
    if (mode === 'server-request') return send({ id: 'refuse', method: 'roots/list' });
    if (mode === 'legacy-version' || mode === 'unsupported') {
      const supported = [mode === 'legacy-version' ? '2025-11-25' : '2099-01-01'];
      return send({ id, error: { code: -32022, message: 'Unsupported protocol', data: { supported } } });
    }
    if (mode === 'incomplete') {
      return send({ id, result: { ...metadata, supportedVersions: ['2026-07-28'], resultType: 'input_required' } });
    }
    if (mode === 'modern' || mode === 'cache') {
      // Split a multi-byte character inside a single line across writes.
      const result = { ...metadata, instructions: '🥖', supportedVersions: ['2026-07-28'],
        ttlMs: 0, cacheScope: 'public', resultType: 'complete' };
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
      const offset = bytes.indexOf('🥖') + 1;
      process.stdout.write(bytes.subarray(0, offset));
      return setTimeout(() => process.stdout.write(bytes.subarray(offset)), 10);
    }
    return send({ id, error: { code: -32601, message: 'Method not found' } });
  }
  if (method === 'initialize') {
    if (mode === 'hang') return;
    if (mode === 'garbled') return process.stdout.write('private-stdio-garbage\n');
    if (mode === 'long-line') return process.stdout.write(' '.repeat(1024 * 1024 + 1));
    if (mode === 'notifications') return process.stdout.write('{"jsonrpc":"2.0","method":"notifications/message"}\n'.repeat(2050));
    if (mode === 'encoding') {
      const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { ...metadata, protocolVersion: '2025-11-25' } }) + '\n');
      frame[frame.indexOf('private-stdio-instructions')] = 0xff;
      return process.stdout.write(frame);
    }
    if (mode === 'rpc-error') return send({ id, error: { code: -32603, message: 'private-stdio-error' } });
    if (mode === 'bad-id') return send({ id: 'wrong', result: {} });
    return send({ id, result: { ...metadata, protocolVersion: mode === 'version' ? '2099-12-31' : '2025-11-25' } });
  }
  if (method === 'tools/list') {
    if (mode === 'browser-hints') {
      const tools = Array.from({ length: 32 }, (_, index) => ({
        ...tool('browser_' + index), annotations: index < 7 ? { readOnlyHint: true } : undefined,
      }));
      return send({ id, result: { tools } });
    }
    if (mode === 'modern' || mode === 'cache') {
      return send({ id, result: { resultType: 'complete', tools: [tool('find')], ttlMs: mode === 'cache' ? -1 : 0, cacheScope: 'private' } });
    }
    if (mode === 'hang-list') return;
    if (mode === 'conversation' && !params?.cursor) {
      firstPage = id;
      send({ method: 'notifications/message', params: { level: 'info', data: 'private-stdio-log' } });
      send({ id: 'health', method: 'ping' });
      return;
    }
    if (mode === 'schema') return send({ id, result: { tools: [{ ...tool('find'), inputSchema: { type: 'array' } }] } });
    if (mode === 'repeat') return send({ id, result: { tools: [], nextCursor: 'private-stdio-cursor' } });
    if (mode === 'list') return send({ id, result: { tools: {} } });
    return send({ id, result: { tools: [tool(params?.cursor ? 'lookup' : 'find')] } });
  }
  if (id === 'health') {
    send({ id: 'refuse', method: 'roots/list' });
  } else if (id === 'refuse') {
    send({ id: firstPage, result: { tools: [tool('find')], nextCursor: 'private-stdio-cursor' } });
  }
});
if (sdk) await sdk();
