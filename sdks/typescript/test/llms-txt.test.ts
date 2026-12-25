import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

test('GET /llms.txt returns a markdown map of the site', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example', description: 'Commercial kitchen supplies.' },
  });
  const res = await gateway.handle(new Request('http://localhost/llms.txt'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
  const body = await res.text();
  assert.match(body, /^# Mentor Kitchen Supply$/m);
  assert.match(body, /^> Commercial kitchen supplies\.$/m);
  assert.match(body, /\[MCP server\]\(https:\/\/kitchen\.example\/mcp\)/);
  assert.match(body, /\[A2A agent\]\(https:\/\/kitchen\.example\/a2a\)/);
  assert.match(body, /\[AI Catalog\]\(https:\/\/kitchen\.example\/\.well-known\/ai-catalog\.json\)/);
});
