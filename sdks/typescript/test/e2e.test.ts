import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { nodeHandler } from '../src/index.ts';
import { gateway } from '../../../demo/config.ts';

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const rpc = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  return res.json();
};

test('an agent can discover and use the whole demo surface', async () => {
  const app = await serve(nodeHandler(gateway));
  try {
    // 1. Discovery
    const llms = await fetch(`${app.url}/llms.txt`);
    assert.equal(llms.status, 200);
    const llmsText = await llms.text();
    assert.match(llmsText, /# Mentor Kitchen Supply/);
    assert.match(llmsText, /Commercial kitchen supplies/);

    const catalog = await (await fetch(`${app.url}/.well-known/ai-catalog.json`)).json();
    assert.equal(catalog.host.displayName, 'Mentor Kitchen Supply');
    const types = catalog.entries.map((e: any) => e.type);
    assert.ok(types.includes('application/mcp-server-card+json'));
    assert.ok(types.includes('application/a2a-agent-card+json'));

    const agentCard = await (await fetch(`${app.url}/.well-known/agent-card.json`)).json();
    assert.ok(agentCard.skills.length >= 2);
    assert.equal(agentCard.url, 'http://localhost:8787/a2a');

    const serverCard = await (await fetch(`${app.url}/.well-known/mcp-server-card.json`)).json();
    const toolNames = serverCard.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('search_products'));
    // public discovery never publishes private tool details
    assert.ok(!toolNames.includes('create_quote'));

    // 2. MCP: initialize, list, call
    const init = await rpc(`${app.url}/mcp`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } });
    assert.equal(init.result.serverInfo.name, 'mentor-kitchen');

    const list = await rpc(`${app.url}/mcp`, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(list.result.tools.length, 3); // anonymous: only unscoped tools
    assert.ok(!list.result.tools.some((t: any) => t.name === 'create_quote'));
    const listAuthed = await rpc(`${app.url}/mcp`, { jsonrpc: '2.0', id: 21, method: 'tools/list' }, { 'x-api-key': 'demo-key' });
    assert.equal(listAuthed.result.tools.length, 4);

    const search = await rpc(`${app.url}/mcp`, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'salt' } } });
    assert.match(search.result.content[0].text, /Kosher Salt/);

    // scoped tools require a key even when auth is optional
    const quote = await rpc(`${app.url}/mcp`, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_quote', arguments: { items: [{ id: 'salt', qty: 2 }] } } }, { 'x-api-key': 'demo-key' });
    assert.match(quote.result.content[0].text, /Quote Q-/);

    // 3. A2A: delegate a question
    const a2a = await rpc(`${app.url}/a2a`, { jsonrpc: '2.0', id: 5, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'Do you have kosher salt?' }] } } });
    assert.match(a2a.result.parts[0].text, /Kosher Salt/);

    // 4. WebMCP: the browser script registers every tool
    const script = await (await fetch(`${app.url}/webmcp.js`)).text();
    assert.match(script, /search_products/);
    // the public script only registers what an anonymous browser could call
    assert.doesNotMatch(script, /create_quote/);

    // 5. Every response advertises the catalog
    const health = await fetch(`${app.url}/health`);
    assert.match(health.headers.get('link') ?? '', /rel="ai-catalog"/);

    // 6. Unknown routes stay a clean 404
    assert.equal((await fetch(`${app.url}/nope`)).status, 404);
  } finally {
    await app.close();
  }
});
