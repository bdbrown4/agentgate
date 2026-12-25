import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const site = { name: 'Test', url: 'https://gateway.example' };
const auth = { keys: [{ key: 'test', name: 'member' }] };
const reply = { content: [{ type: 'text' as const, text: 'done' }] };
type Gateway = ReturnType<typeof createAgentGateway>;
function send(g: Gateway, id: string | number, cancel = false, stream = false) {
  return g.handle(new Request(site.url + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json',
      authorization: 'Bearer test' },
    body: JSON.stringify(cancel ? { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } } :
      { jsonrpc: '2.0', method: 'tools/call', id, params: { name: 'quote', ...(stream && { _meta: { progressToken: id } }) } }),
  }));
}
const tool = { name: 'quote', public: true, inputSchema: { type: 'object' as const }, handler: () => reply };

for (const phase of ['validate', 'before'] as const) {
  test('a plugin can retire a tool during ' + phase + ' without running the stale handler', async () => {
    let runs = 0;
    const retire = () => {
      g.registry.tools.unregister('quote');
      g.registry.tools.register(tool);
    };
    const g = createAgentGateway({
      site, auth,
      hooks: { beforeToolCall() { if (phase === 'before') retire(); } },
      mcp: { tools: [{ ...tool,
        inputSchema: { '~standard': { vendor: 'local', version: 1, async validate() {
          if (phase === 'validate') retire();
          return { value: {} };
        } } },
        handler() { runs++; return reply; },
      }] },
    });
    const result = await (await send(g, 1)).json();
    assert.equal(runs, 0);
    assert.deepEqual(result.error, { code: -32602, message: 'Unknown tool: quote' });
  });
}

test('validator exceptions preserve the request id and use an internal error on both transports', async () => {
  const g = createAgentGateway({ site, auth, validator() { throw Error('private diagnostic'); }, mcp: { tools: [tool] } });
  for (const stream of [false, true]) {
    const response = await send(g, 4, false, stream);
    assert.equal(response.status, 200);
    const data = (await response.text()).replace(/^event: message\ndata:\s*/, '');
    assert.deepEqual(JSON.parse(data), { jsonrpc: '2.0', id: 4, error: { code: -32603, message: 'Internal error' } });
  }
});

test('a deadline in an asynchronous before hook cannot start the tool later', async () => {
  const block = deferred();
  let effects = 0;
  const g = createAgentGateway({site, auth,
    hooks: { async beforeToolCall() { await block.promise; } },
    mcp: { tools: [{ ...tool, timeoutMs: 10, handler() { effects++; return reply; } }] },
  });
  const timer = setTimeout(() => block.resolve(), 1500);
  try {
    const body = await (await send(g, 1)).json();
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /timed out after 10ms/);
    block.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(effects, 0);
  } finally { clearTimeout(timer); block.resolve(); }
});

test('the numeric id 7 and the string id "7" have independent cancellation', async () => {
  const release = deferred();
  const started = [deferred(), deferred()];
  let calls = 0;
  const g = createAgentGateway({site, auth, mcp: { tools: [{
    ...tool, async handler() { started[calls++].resolve(); await release.promise; return reply; },
  }] }});
  const a = send(g, 7);
  await started[0].promise;
  const b = send(g, '7');
  await started[1].promise;
  assert.equal((await send(g, 7, true)).status, 202);
  release.resolve();
  assert.equal((await a).status, 202);
  assert.equal((await b).status, 200);
});

test('a cancelled validation cannot enter a handler or a hook', async () => {
  const release = deferred();
  const started = deferred();
  let effects = 0;
  const g = createAgentGateway({site, auth,
    hooks: { beforeToolCall() { effects++; } },
    mcp: { tools: [{ ...tool,
      inputSchema: { '~standard': { vendor: 'local', version: 1, async validate() {
        started.resolve();
        await release.promise;
        return { value: {} };
      } } },
      handler() { effects++; return reply; },
    }] },
  });
  const result = send(g, 1);
  await started.promise;
  assert.equal((await send(g, 1, true)).status, 202);
  release.resolve();
  assert.equal((await result).status, 202);
  assert.equal(effects, 0);
});
