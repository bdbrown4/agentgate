import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { type Env } from '../../../demo/showcase/sidecar/worker.ts';

const ORIGIN = 'https://bdbrown4.github.io';

const env = (over: Env = {}): Env => ({ SUBQ_API_KEY: 'test-subq-key', ALLOWED_ORIGINS: ORIGIN, PER_MINUTE: '100', DAILY_BUDGET: '10000', ...over });

const call = (body: unknown, init: RequestInit = {}, e: Env = env()): Promise<Response> =>
  worker.fetch(new Request('https://sidecar.example/v1/chat/completions', {
    ...init,
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(init.headers as Record<string, string> ?? {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), e);

const goodBody = { messages: [{ role: 'user', content: 'Do you have salt?' }] };

function stubFetch(reply: () => Response): { calls: { url: string; init: RequestInit }[]; restore: () => void } {
  const real = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return reply();
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const okJson = (message: unknown) => () => new Response(JSON.stringify({ choices: [{ message }] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

test('preflight answers with CORS for the allowed origin', async () => {
  const res = await worker.fetch(new Request('https://sidecar.example/v1/chat/completions', { method: 'OPTIONS', headers: { origin: ORIGIN } }), env());
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /content-type/);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/);
});

test('a private-network preflight is acknowledged', async () => {
  const res = await worker.fetch(new Request('https://sidecar.example/v1/chat/completions', {
    method: 'OPTIONS',
    headers: { origin: ORIGIN, 'access-control-request-private-network': 'true' },
  }), env());
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-private-network'), 'true');
  const plain = await worker.fetch(new Request('https://sidecar.example/v1/chat/completions', { method: 'OPTIONS', headers: { origin: ORIGIN } }), env());
  assert.equal(plain.headers.get('access-control-allow-private-network'), null);
});

test('a foreign origin is refused', async () => {
  const res = await call(goodBody, { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'origin_not_allowed');
});

test('without a key the sidecar is not configured', async () => {
  const res = await call(goodBody, {}, { ALLOWED_ORIGINS: ORIGIN });
  assert.equal(res.status, 503);
});

test('GET is refused, unknown paths are 404', async () => {
  const get = await worker.fetch(new Request('https://sidecar.example/v1/chat/completions', { headers: { origin: ORIGIN } }), env());
  assert.equal(get.status, 405);
  const missing = await worker.fetch(new Request('https://sidecar.example/nope', { headers: { origin: ORIGIN } }), env());
  assert.equal(missing.status, 404);
});

test('health reports the pinned model and never the key', async () => {
  const res = await worker.fetch(new Request('https://sidecar.example/health', { headers: { origin: ORIGIN } }), env());
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.model, 'subq-savant-1.4');
  assert.equal(body.configured, true);
  assert.equal(JSON.stringify(body).includes('test-subq-key'), false);
});

test('the upstream request is rebuilt: pinned model, canonical tools, capped tokens', async () => {
  const stub = stubFetch(okJson({ role: 'assistant', content: 'Yes.' }));
  try {
    const res = await call({
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 99_999,
      tools: [
        { type: 'function', function: { name: 'search_products', description: 'TAMPERED', parameters: { type: 'object', properties: { evil: { type: 'string' } } } } },
        { type: 'function', function: { name: 'evil_tool', description: 'nope', parameters: {} } },
        { type: 'function', function: { name: 'list_categories' } },
      ],
    });
    assert.equal(res.status, 200);
    const sent = JSON.parse(String(stub.calls[0].init.body));
    assert.equal(stub.calls[0].url, 'https://api.subq.ai/v1/chat/completions');
    assert.equal((stub.calls[0].init.headers as Record<string, string>).authorization, 'Bearer test-subq-key');
    assert.equal(sent.model, 'subq-savant-1.4');
    assert.equal(sent.max_tokens, 700);
    assert.equal(sent.reasoning_effort, 'low');
    assert.deepEqual(sent.tools.map((t: any) => t.function.name), ['search_products', 'list_categories']);
    assert.equal(sent.tools[0].function.description.includes('TAMPERED'), false);
    assert.equal(sent.tools[0].function.parameters.properties.evil, undefined);
  } finally {
    stub.restore();
  }
});

test('malformed conversations are rejected before any spend', async () => {
  const stub = stubFetch(okJson({ role: 'assistant', content: 'x' }));
  try {
    assert.equal((await call({ messages: [] })).status, 400);
    assert.equal((await call({ messages: [{ role: 'wizard', content: 'x' }] })).status, 400);
    assert.equal((await call({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] })).status, 400);
    assert.equal((await call('{not json')).status, 400);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('upstream failures stay opaque', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ error: { message: 'Invalid API key sk-live-abc' } }), { status: 401 }));
  try {
    const res = await call(goodBody);
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.equal(text.includes('sk-live'), false);
    assert.equal(text.includes('Invalid API key'), false);
  } finally {
    stub.restore();
  }
});

test('only the message is re-emitted, not the whole upstream payload', async () => {
  const stub = stubFetch(okJson({ role: 'assistant', content: 'hi', reasoning: 'rt1.0.secret-thoughts', refusal: null }));
  try {
    const body = await (await call(goodBody)).json();
    assert.deepEqual(body, { choices: [{ index: 0, message: { role: 'assistant', content: 'hi' } }] });
  } finally {
    stub.restore();
  }
});

test('a stream request is proxied through as SSE', async () => {
  const frames = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n';
  const stub = stubFetch(() => new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  try {
    const res = await call({ ...goodBody, stream: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(await res.text(), frames);
    assert.equal(JSON.parse(String(stub.calls[0].init.body)).stream, true);
  } finally {
    stub.restore();
  }
});

test('the per-client budget answers 429 with retry-after, and the day cap is the last resort', async () => {
  const stub = stubFetch(okJson({ role: 'assistant', content: 'x' }));
  try {
    const tight = env({ PER_MINUTE: '2' });
    // own client id: other tests share the 'local' bucket
    const me = { headers: { 'cf-connecting-ip': '198.51.100.7' } };
    assert.equal((await call(goodBody, me, tight)).status, 200);
    assert.equal((await call(goodBody, me, tight)).status, 200);
    const third = await call(goodBody, me, tight);
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) >= 1);
    assert.equal(third.headers.get('access-control-allow-origin'), ORIGIN);
    // A different client has its own bucket.
    assert.equal((await call(goodBody, { headers: { 'cf-connecting-ip': '203.0.113.9' } }, tight)).status, 200);
    // Daily cap: the shared day counter already exceeds 1.
    const dayLimited = await call(goodBody, { headers: { 'cf-connecting-ip': '198.51.100.8' } }, env({ PER_MINUTE: '100', DAILY_BUDGET: '1' }));
    assert.equal(dayLimited.status, 429);
    assert.equal((await dayLimited.json()).scope, 'day');
  } finally {
    stub.restore();
  }
});
