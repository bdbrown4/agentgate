import test from 'node:test';
import assert from 'node:assert/strict';
import { ShopBrain, subqInfer, type ChatMessage, type ToolSpec } from '../../../demo/showcase/brain.ts';

// A scripted stand-in for the model: each entry is one round-trip.
const scripted = (replies: ChatMessage[], seen: { messages: ChatMessage[]; tools: ToolSpec[] }[] = []) => ({
  infer: async (messages: ChatMessage[], tools: ToolSpec[]) => {
    seen.push({ messages: [...messages], tools });
    const next = replies.shift();
    if (!next) throw new Error('script exhausted');
    return next;
  },
  seen,
});

const toolCall = (id: string, name: string, args: unknown): ChatMessage => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

const answer = (text: string): ChatMessage => ({ role: 'assistant', content: text });

const echoTool: ToolSpec = {
  name: 'lookup',
  description: 'Look something up.',
  parameters: { type: 'object', properties: { q: { type: 'string' } } },
  run: async (args) => `result for ${String(args.q)}`,
};

test('answers directly when the model does not call tools', async () => {
  const { infer } = scripted([answer('We carry olive oil.')]);
  const brain = new ShopBrain({ infer, system: 'shop' });
  const reply = await brain.reply('c1', 'Do you have olive oil?');
  assert.equal(reply.text, 'We carry olive oil.');
  assert.deepEqual(reply.toolCalls, []);
});

test('runs the tool the model asks for and feeds the result back', async () => {
  const { infer, seen } = scripted([toolCall('t1', 'lookup', { q: 'salt' }), answer('Kosher salt is $4.99.')]);
  const brain = new ShopBrain({ infer, system: 'shop', tools: [echoTool] });
  const reply = await brain.reply('c1', 'salt?');
  assert.equal(reply.text, 'Kosher salt is $4.99.');
  assert.deepEqual(reply.toolCalls, ['lookup']);
  // The second round-trip saw the tool result with the matching call id.
  const toolMessage = seen[1].messages.find((m) => m.role === 'tool');
  assert.equal(toolMessage?.content, 'result for salt');
  assert.equal(toolMessage?.tool_call_id, 't1');
});

test('a failing tool reports its error instead of crashing the chat', async () => {
  const broken: ToolSpec = { ...echoTool, run: async () => { throw new Error('boom'); } };
  const { infer } = scripted([toolCall('t1', 'lookup', {}), answer('That failed, sorry.')]);
  const brain = new ShopBrain({ infer, system: 'shop', tools: [broken] });
  const reply = await brain.reply('c1', 'x');
  assert.equal(reply.text, 'That failed, sorry.');
});

test('the inference budget counts every model round-trip and then refuses', async () => {
  const { infer } = scripted([
    toolCall('t1', 'lookup', { q: 'a' }), answer('one'),
    answer('two'),
  ]);
  const brain = new ShopBrain({ infer, system: 'shop', tools: [echoTool], rateLimit: { windowMs: 60_000, max: 3 } });
  assert.equal((await brain.reply('c1', 'first')).text, 'one'); // 2 round-trips
  assert.equal((await brain.reply('c1', 'second')).text, 'two'); // 1 round-trip
  const limited = await brain.reply('c1', 'third');
  assert.equal(limited.limited, true);
  assert.match(limited.text, /rate limited/i);
  assert.ok((limited.retryAfterMs ?? 0) > 0);
  assert.equal(brain.limit().remaining, 0);
});

test('history is per conversation and capped', async () => {
  const { infer, seen } = scripted([answer('a1'), answer('a2'), answer('b1'), answer('a3')]);
  const brain = new ShopBrain({ infer, system: 'shop', maxHistory: 2 });
  await brain.reply('c1', 'q1');
  await brain.reply('c1', 'q2');
  await brain.reply('c2', 'other');
  await brain.reply('c1', 'q3');
  // c1 kept the last exchange only (maxHistory 2 = one pair).
  const c1Last = seen[3].messages.filter((m) => m.role !== 'system');
  assert.deepEqual(c1Last.map((m) => m.content), ['q2', 'a2', 'q3']);
  // c2 never saw c1's turns.
  const c2 = seen[2].messages.filter((m) => m.role !== 'system');
  assert.deepEqual(c2.map((m) => m.content), ['other']);
});

test('subqInfer posts an OpenAI-compatible request and parses the reply', async () => {
  const realFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: String(url), init: init ?? {} };
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const infer = subqInfer({ apiKey: 'test-key' });
    const message = await infer([{ role: 'user', content: 'hello' }], [echoTool]);
    assert.equal(message.content, 'hi');
    const body = JSON.parse(String(captured?.init.body));
    assert.equal(captured?.url, 'https://api.subq.ai/v1/chat/completions');
    assert.equal((captured?.init.headers as Record<string, string>).authorization, 'Bearer test-key');
    assert.equal(body.model, 'subq-savant-1.4');
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.tools[0].function.name, 'lookup');
    assert.equal(body.messages[0].content, 'hello');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('subqInfer surfaces API errors, and the brain turns 401 into a readable reply', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch;
  try {
    const brain = new ShopBrain({ infer: subqInfer({ apiKey: 'bad' }), system: 'shop' });
    const reply = await brain.reply('c1', 'hello');
    assert.match(reply.text, /401/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('subqInfer streams tokens through the callback and reassembles the message', async () => {
  const realFetch = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  const frames = [
    'data: {"choices":[{"delta":{"content":"Kosher "}}]}',
    'data: {"choices":[{"delta":{"content":"Salt is $4.99."}}]}',
    'data: [DONE]',
    '',
  ].join('\n\n');
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const tokens: string[] = [];
    const infer = subqInfer({ apiKey: 'k' });
    const message = await infer([{ role: 'user', content: 'salt?' }], [], (t) => tokens.push(t));
    assert.equal(sent.stream, true);
    assert.deepEqual(tokens, ['Kosher ', 'Salt is $4.99.']);
    assert.equal(message.role, 'assistant');
    assert.equal(message.content, 'Kosher Salt is $4.99.');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('history is bounded by characters, not just message count', async () => {
  const script = scripted([answer('b'.repeat(30)), answer('c'.repeat(30)), answer('d'.repeat(30))]);
  const brain = new ShopBrain({ infer: script.infer, system: 'sys', maxHistoryChars: 40 });
  await brain.reply('c1', 'a'.repeat(30));
  await brain.reply('c1', 'e'.repeat(30));
  await brain.reply('c1', 'f'.repeat(5));
  // The oldest long pair was dropped; only the most recent pair survives the cap.
  const last = script.seen[2].messages;
  assert.equal(last.some((m) => m.content?.startsWith('aaaa') || m.content?.startsWith('bbbb')), false);
  assert.equal(last.some((m) => m.content?.startsWith('eeee')), true);
});
