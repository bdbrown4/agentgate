// The clients are dev dependencies. Each gateway runs in a separate process.
import assert from 'node:assert/strict';
import { Client as Legacy } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyHTTP } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

let data = '';
for await (const chunk of process.stdin) data += chunk;
const { port, key } = JSON.parse(data);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const base = 'http://127.0.0.1:' + port;
const entry = new URL(base + '/mcp');
const names = list => list.map(t => t.name).sort();

async function mcp(modern, staff) {
  const Transport = modern ? StreamableHTTPClientTransport : LegacyHTTP;
  const headers = staff ? { 'x-api-key': key } : {};
  const transport = new Transport(entry, { requestInit: { headers } });
  const app = { name: 'agentgate-connect-review', version: '1.0.0' };
  const client = modern ? new Client(app, { versionNegotiation: { mode: 'auto' } }) : new Legacy(app);
  try {
    await client.connect(transport);
    if (modern) {
      assert.equal(client.getProtocolEra(), 'modern');
      assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
      const discovery = await client.discover();
      assert.ok(discovery.supportedVersions.includes('2025-11-25'));
      assert.equal(discovery._meta['io.modelcontextprotocol/serverInfo'].name, 'bakery');
    } else {
      assert.equal(client.getServerVersion().name, 'bakery');
      assert.ok(transport.sessionId);
    }
    const { tools } = await client.listTools();
    assert.deepEqual(names(tools), staff ? ['quote_cart', 'stock'] : ['quote_cart']);
    const quote = tools.find(t => t.name === 'quote_cart');
    assert.equal(quote.annotations.readOnlyHint, true);
    assert.ok(quote.inputSchema.properties.responseMode.enum.includes('compact'));
    for (const responseMode of ['full', 'compact']) {
      const result = await client.callTool({
        name: 'quote_cart', arguments: { quantity: 2, sliced: true, responseMode }
      });
      assert.ok(!result.isError);
      assert.deepEqual(result.structuredContent, { totalCents: 2000, currency: 'USD', sliced: true,
        ...(responseMode === 'full' ? { detail: 'Pickup only.' } : {}) });
    }
    const { resources } = await client.listResources();
    assert.deepEqual(names(resources), staff ? ['Order instructions', 'Pickup policy'] : ['Pickup policy']);
    const policy = await client.readResource({ uri: 'bakery://policy' });
    assert.equal(policy.contents[0].text, 'Pickup only.');
    const { prompts } = await client.listPrompts();
    assert.deepEqual(names(prompts), staff ? ['plan', 'staff'] : ['plan']);
    const plan = await client.getPrompt({name: staff ? 'staff' : 'plan', arguments: {day:'Friday'}});
    assert.equal(plan.messages[0].content.text, 'Pickup on Friday');
    if (staff) {
      const result = await client.callTool({name:'stock', arguments:{}});
      assert.equal(result.structuredContent.remaining, 8);
      const orders = await client.readResource({uri:'bakery://orders'});
      assert.equal(orders.contents[0].text, 'Staff only.');
    } else {
      await assert.rejects(client.callTool({name:'stock', arguments:{}}), /Unknown tool/);
      await assert.rejects(client.readResource({uri:'bakery://orders'}), /Unknown resource/);
      await assert.rejects(client.getPrompt({name:'staff', arguments:{day:'Friday'}}), /Unknown prompt/);
    }
    if (!modern) await transport.terminateSession();
  } finally {
    await client.close();
  }
}

async function a2a(modern) {
  const opts = modern ? {} : {legacyCompat:{enabled:true}};
  const resolver = new DefaultAgentCardResolver(opts);
  const factory = new ClientFactory({transports:[new JsonRpcTransportFactory(opts)], cardResolver:resolver});
  const client = modern ? await factory.createFromUrl(base)
    : await factory.createFromAgentCard(await resolver.resolve(base,'/.well-known/agent.json'));
  assert.equal(client.protocolVersion, modern ? '1.0' : '0.3');
  const request = messageId => ({
    tenant: '', message: {messageId, role:modern ? 1 : 'user', parts:[{content:{$case:'text',value:'pickup'}}]}
  });
  const check = message => {
    assert.ok(message.messageId);
    assert.equal(message.role, 2);
    assert.deepEqual(message.parts.map(p=>p.content), [
      {$case:'text', value:'Pickup only.'}, {$case:'data', value:{pickup:true}}
    ]);
  };
  check(await client.sendMessage(request('inquiry')));
  const events = [];
  for await (const event of client.sendMessageStream(request('stream'))) events.push(event);
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.$case, 'message');
  check(events[0].payload.value);
  console.log('PASS A2A', client.protocolVersion, 'message and stream');
}
for (const modern of [false,true]) {
  for (const staff of [false,true]) await mcp(modern, staff);
  console.log('PASS MCP',modern ? '2.x' : '1.x');
}
for (const modern of [false,true]) await a2a(modern);
