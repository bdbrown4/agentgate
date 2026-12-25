/**
 * An independent MCP client: it is given ONLY a site's homepage URL and must
 * discover everything else from what the site publishes.
 *
 * It never imports @bdbrown4/agentgate and never hard-codes an endpoint path.
 * Usage: node --experimental-strip-types test/fixtures/url-only-client.ts <homepage-url>
 */
const homepage = process.argv[2];
if (!homepage) {
  console.error('usage: url-only-client.ts <homepage-url>');
  process.exit(2);
}

function fail(message: string): never {
  console.error(`url-only client: ${message}`);
  process.exit(1);
}

function parseRpc(text: string): any {
  if (text.startsWith('event:') || text.startsWith('data:') || text.includes('\ndata:')) {
    const line = text.split('\n').find((candidate) => candidate.startsWith('data:'));
    return JSON.parse(line?.slice(5).trim() ?? '{}');
  }
  return JSON.parse(text);
}

// 1. Start from the homepage and follow the published MCP link - nothing else.
const home = await fetch(homepage);
if (!home.ok) fail(`homepage answered ${home.status}`);
const html = await home.text();
const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
const mcpHref = hrefs.find((href) => new URL(href, homepage).pathname.replace(/\/+$/, '').endsWith('/mcp'));
if (!mcpHref) fail('the homepage publishes no MCP endpoint link');
const mcpUrl = new URL(mcpHref, homepage).toString();
console.log(`discovered MCP endpoint: ${mcpUrl}`);

const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rpc = async (body: unknown, extra: Record<string, string> = {}) => {
  const res = await fetch(mcpUrl, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, session: res.headers.get('mcp-session-id') ?? undefined, data: parseRpc(text) };
};

// 2. Handshake.
const init = await rpc({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'url-only-client', version: '1.0.0' } },
});
if (init.status !== 200 || init.data.error) fail(`initialize failed: ${init.status} ${JSON.stringify(init.data.error ?? {})}`);
const session: Record<string, string> = init.session ? { 'mcp-session-id': init.session } : {};

// 3. List: the anonymous view only.
const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, session);
if (list.data.error) fail(`tools/list failed: ${list.data.error.message}`);
const names: string[] = (list.data.result?.tools ?? []).map((tool: any) => tool.name);
console.log(`anonymous tools: ${names.join(', ')}`);
if (!names.includes('list_orders')) fail('list_orders is not listed');
if (names.includes('admin_orders')) fail('admin_orders (scoped) must not be listed anonymously');

// 4. Invoke one deterministic, read-only tool.
const call = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_orders', arguments: {} } }, session);
if (call.data.error) fail(`tools/call failed: ${call.data.error.message}`);
const text: string = call.data.result?.content?.[0]?.text ?? '';
if (!call.data.result?.isError && text !== 'order-1: kettle; order-2: pan') fail(`unexpected result: ${JSON.stringify(text)}`);
console.log(`list_orders result: ${text}`);
console.log('url-only client: OK');
