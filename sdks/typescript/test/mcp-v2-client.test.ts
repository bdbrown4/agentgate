import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { MemoryStore, nodeHandler, type OnEvent } from '../src/index.ts';
import { createAgentGateway } from '../src/gateway.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';

/**
 * F1: the MCP 2026-07-28 wire journey driven by the official v2 client
 * (@modelcontextprotocol/client), not by this repository's own test client.
 * The v2 SDK is a dev-only dependency; the package stays dependency-free.
 */

let runs = 0;
const chargeTool: McpTool = {
  name: 'charge_card',
  scopes: ['pay:write'],
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  requiresApproval: true,
  handler: (args: { amount: number }) => {
    runs += 1;
    return { content: [{ type: 'text', text: `charged ${args.amount}` }] };
  },
};
const echoTool: McpTool = {
  name: 'echo',
  public: true,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  handler: (args: { text?: string }) => ({ content: [{ type: 'text', text: String(args.text) }] }),
};

const makeGateway = (state?: MemoryStore, onEvent?: OnEvent) => {
  runs = 0;
  return createAgentGateway({
    state, onEvent,
    site: { name: 'MRTR Co', url: 'https://mrtr.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['pay:write'] }] },
    mcp: { tools: [chargeTool, echoTool], serverInfo: { name: 'agentgate', version: '2.0.0' } },
    approvals: { require: ['charge_card'], allowAnonymousDecisions: true },
  });
};

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const approvalIdIn = (message: string): string => {
  const match = /\/approvals\/([A-Za-z0-9_-]+)/.exec(message);
  assert.ok(match, `no approval link in elicitation: ${message}`);
  return match[1];
};

test('the official v2 client completes the 2026-07-28 wire journey', async () => {
  const gateway = makeGateway();
  const app = await serve(nodeHandler(gateway));
  const transport = new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
    requestInit: { headers: { authorization: 'Bearer ben-key' } },
  });
  const client = new Client(
    { name: 'independent-mcp-v2', version: '2.5.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  client.registerCapabilities({ elicitation: {} });
  const rounds: string[] = [];
  client.setRequestHandler('elicitation/create', async (request) => {
    const message = String((request.params as { message?: string })?.message ?? '');
    rounds.push(message);
    if (rounds.length === 1) {
      // Round 1: the user says "yes" in the client, but no human decision
      // exists in the approval store - the gateway must not execute.
      return { action: 'accept', content: { decision: 'approve' } };
    }
    // Round 2: the human actually decides on the approval page.
    const id = approvalIdIn(message);
    const decision = await gateway.handle(new Request(`https://mrtr.example/approvals/${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'decision=approve',
    }));
    assert.equal(decision.status, 200);
    return { action: 'accept', content: { decision: 'approve' } };
  });
  try {
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), 'modern');
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');

    const discover = await client.discover();
    assert.ok(discover.supportedVersions.includes('2026-07-28'));
    assert.ok(discover.supportedVersions.includes('2025-11-25'), 'legacy versions stay advertised');
    assert.equal(discover._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'agentgate');
    assert.equal(typeof discover.ttlMs, 'number');
    assert.equal(discover.cacheScope, 'public');

    const list = await client.listTools();
    assert.deepEqual(list.tools.map((t) => t.name).sort(), ['charge_card', 'echo']);

    const echo = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    assert.equal((echo.content as Array<{ text?: string }>)[0]?.text, 'hi');

    // MRTR approval: the client's "approve" alone does not run the tool; only
    // after the human decision lands in the approval store does the retry.
    const charged = await client.callTool({ name: 'charge_card', arguments: { amount: 7 } });
    assert.equal((charged.content as Array<{ text?: string }>)[0]?.text, 'charged 7');
    assert.equal(runs, 1);
    assert.equal(rounds.length, 2, 'one re-check round before the human decided');
  } finally {
    await client.close().catch(() => {});
    await app.close();
  }
});

for (const operation of ['set', 'take']) {
  for (const stream of [false, true]) {
    test(`MRTR ${operation} failure preserves the ${stream ? 'SSE' : 'JSON'} call and does not run the tool`, async () => {
      class Unavailable extends MemoryStore {
        override async set<T>(key: string, value: T, ttl?: number) {
          if (key.startsWith('mcp:mrtr:')) throw new Error('private store failure');
          await super.set(key, value, ttl);
        }
        override async take<T>(key: string) {
          if (key.startsWith('mcp:mrtr:')) throw new Error('private store failure');
          return super.take<T>(key);
        }
      }
      const outcomes: boolean[] = [];
      const gateway = makeGateway(new Unavailable(), event => {
        if (event.type === 'tool_call') outcomes.push(event.ok === true);
      });
      const response = await gateway.handle(new Request('https://mrtr.example/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: 'Bearer ben-key', 'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call', 'mcp-name': 'charge_card',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 155, method: 'tools/call',
          params: {
            name: 'charge_card', arguments: { amount: 5 },
            requestState: operation === 'take' ? 'previous-state' : undefined,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
              progressToken: stream ? 'test' : undefined,
            },
          },
        }),
      }));
      const text = await response.text();
      assert.equal(response.status, 200);
      assert.ok(response.headers.get('content-type')?.startsWith(stream ? 'text/event-stream' : 'application/json'));
      assert.doesNotMatch(text, /private store failure/);
      const reply = JSON.parse(stream ? text.split('data: ')[1] : text);
      assert.equal(reply.id, 155);
      assert.equal(reply.result.isError, true);
      assert.match(reply.result.content[0].text, /Approval service unavailable/);
      assert.deepEqual(outcomes, [false]);
      assert.equal(runs, 0);
    });
  }
}

test('MRTR requestState is single-use and bound to the exact call', async () => {
  const gateway = makeGateway();
  const app = await serve(nodeHandler(gateway));
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
  };
  const call = async (id: number, params: Record<string, unknown>) => {
    const res = await fetch(`${app.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: 'Bearer ben-key', 'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call', 'mcp-name': 'charge_card',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'charge_card', _meta: meta, ...params } }),
    });
    return (await res.json()) as any;
  };
  try {
    const first = await call(1, { arguments: { amount: 5 } });
    assert.equal(first.result.resultType, 'input_required');
    const state = first.result.requestState;
    assert.ok(state);

    // Same state, changed terms: rejected before any approval lookup.
    const changed = await call(2, { arguments: { amount: 6 }, requestState: state });
    assert.equal(changed.error.code, -32602);

    // Replaying the (now consumed) state is rejected.
    const replay = await call(3, { arguments: { amount: 5 }, requestState: state });
    assert.equal(replay.error.code, -32602);

    // A fresh call, then a decline from the client.
    const second = await call(4, { arguments: { amount: 5 } });
    const declined = await call(5, { arguments: { amount: 5 }, requestState: second.result.requestState, inputResponses: { approval: { action: 'decline' } } });
    assert.match(declined.result.content[0].text, /Approval declined/);
    assert.equal(runs, 0, 'no tool execution without a human approval');
  } finally {
    await app.close();
  }
});

test('a 2026-07-28 request must carry matching headers and _meta', async () => {
  const gateway = makeGateway();
  const app = await serve(nodeHandler(gateway));
  const post = (headers: Record<string, string>, body: unknown) =>
    fetch(`${app.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ben-key', ...headers },
      body: JSON.stringify(body),
    });
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const call = (id: number, headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
    post(headers, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' }, _meta: meta, ...extra } });
  try {
    const ok = await call(1, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'echo' });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.result.resultType, 'complete');

    const noMethod = await call(2, { 'mcp-protocol-version': '2026-07-28', 'mcp-name': 'echo' });
    assert.equal(noMethod.status, 400);
    assert.equal((await noMethod.json()).error.code, -32020);

    const wrongName = await call(3, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'other' });
    assert.equal(wrongName.status, 400);
    assert.equal((await wrongName.json()).error.code, -32020);

    // Caller-specific discovery must vary on the credential so a shared
    // cache cannot hand one principal's tool list to another.
    const listOk = await post({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }, {
      jsonrpc: '2.0', id: 41, method: 'tools/list', params: { _meta: meta },
    });
    assert.equal(listOk.status, 200);
    assert.equal(listOk.headers.get('vary'), 'authorization, x-api-key, Accept, Origin');
    assert.equal(listOk.headers.get('cache-control'), 'private, no-store');
    const listStream = await post({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list', accept: 'text/event-stream' }, {
      jsonrpc: '2.0', id: 41, method: 'tools/list', params: { _meta: meta },
    });
    assert.equal(listStream.headers.get('content-type'), 'text/event-stream');
    assert.equal(listStream.headers.get('vary'), listOk.headers.get('vary'));
    assert.equal(await listStream.text(), `event: message\ndata: ${await listOk.text()}\n\n`);
    const discoverOk = await post({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }, {
      jsonrpc: '2.0', id: 42, method: 'server/discover', params: { _meta: meta },
    });
    assert.equal(discoverOk.status, 200);
    assert.equal(discoverOk.headers.get('vary'), 'Accept, Origin', 'public discovery does not vary by credential');

    const missingMeta = await post({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    assert.equal(missingMeta.status, 400);
    assert.equal((await missingMeta.json()).error.code, -32602);

    const unsupported = await post({ 'mcp-protocol-version': '2027-01-01', 'mcp-method': 'tools/list' }, {
      jsonrpc: '2.0', id: 5, method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2027-01-01', 'io.modelcontextprotocol/clientCapabilities': {} } },
    });
    assert.equal(unsupported.status, 400);
    const unsupportedBody = await unsupported.json();
    assert.equal(unsupportedBody.error.code, -32022);
    assert.ok(unsupportedBody.error.data.supported.includes('2026-07-28'));

    // The same endpoint still serves the legacy initialize handshake.
    const legacy = await post({ 'mcp-protocol-version': '2025-06-18' }, {
      jsonrpc: '2.0', id: 6, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1.0.0' } },
    });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).result.protocolVersion, '2025-06-18');

    // And a modern request never needs a session.
    const noSession = await call(7, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'echo' });
    assert.equal(noSession.status, 200);
  } finally {
    await app.close();
  }
});
