import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCorpus } from '../../../demo/contextmax/corpus.ts';
import { createSavant } from '../../../demo/contextmax/savant.ts';
import { createContextmaxGateway } from '../../../demo/contextmax/gateway.ts';

async function makeCorpusDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'contextmax-'));
  await writeFile(path.join(dir, 'intro.md'), '# Intro\n\nThe gateway has three surfaces.\n');
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, 'src', 'auth.ts'), 'export const scopes = ["catalog:read"];\n');
  await writeFile(path.join(dir, 'src', 'notes.txt'), 'Rate limits are a fixed window.\n');
  await mkdir(path.join(dir, 'node_modules', 'junk'), { recursive: true });
  await writeFile(path.join(dir, 'node_modules', 'junk', 'index.js'), 'not part of the corpus\n');
  return dir;
}

test('loadCorpus reads every matching document, in order, with headers', async () => {
  const dir = await makeCorpusDir();
  const corpus = await loadCorpus([dir]);
  assert.deepEqual(corpus.documents.map((doc) => doc.path), ['intro.md', 'src/auth.ts', 'src/notes.txt']);
  assert.ok(corpus.text.includes('=== src/auth.ts ==='));
  assert.ok(corpus.text.includes('catalog:read'));
  assert.ok(!corpus.text.includes('not part of the corpus'));
  assert.equal(corpus.chars, corpus.documents.reduce((sum, doc) => sum + doc.chars, 0));
  assert.equal(corpus.approxTokens, Math.ceil(corpus.chars / 4));
});

test('loadCorpus honors the extension filter and the size cap', async () => {
  const dir = await makeCorpusDir();
  const onlyMd = await loadCorpus([{ path: dir, extensions: ['.md', '.txt'] }]);
  assert.deepEqual(onlyMd.documents.map((doc) => doc.path), ['intro.md', 'src/notes.txt']);

  const capped = await loadCorpus([dir], { maxChars: 10 });
  assert.equal(capped.documents.length, 1);
});

test('a single file works as a root', async () => {
  const dir = await makeCorpusDir();
  const corpus = await loadCorpus([path.join(dir, 'src', 'auth.ts')]);
  assert.equal(corpus.documents.length, 1);
  assert.equal(corpus.documents[0].path, 'auth.ts');
});

test('ask sends the WHOLE corpus in exactly one request', async () => {
  const dir = await makeCorpusDir();
  const corpus = await loadCorpus([dir]);
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({
      model: 'subq-savant-1.4',
      choices: [{ message: { content: 'The gateway has three surfaces (intro.md).' } }],
      usage: { prompt_tokens: 123, completion_tokens: 9, total_tokens: 132 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const savant = createSavant({ apiKey: 'test-key', baseUrl: 'https://api.example/v1' });
    const answer = await savant.ask({ corpus, question: 'How many surfaces does the gateway have?' });

    assert.equal(calls.length, 1, 'exactly one upstream request');
    assert.equal(calls[0].url, 'https://api.example/v1/chat/completions');
    const messages = calls[0].body.messages as { role: string; content: string }[];
    assert.equal(messages.length, 2);
    for (const doc of corpus.documents) {
      assert.ok(messages[0].content.includes(doc.text), `${doc.path} is fully in context`);
    }
    assert.equal(messages[1].content, 'How many surfaces does the gateway have?');
    assert.equal(answer.answer, 'The gateway has three surfaces (intro.md).');
    assert.equal(answer.usage.prompt_tokens, 123);
    assert.equal(answer.documents, corpus.documents.length);
  } finally {
    globalThis.fetch = original;
  }
});

test('ask refuses without a key and never leaks one on failure', async () => {
  const dir = await makeCorpusDir();
  const corpus = await loadCorpus([dir]);
  const keyless = createSavant({ apiKey: '' });
  await assert.rejects(() => keyless.ask({ corpus, question: 'hi' }), /SUBQ_API_KEY/);

  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('upstream said no', { status: 500 })) as typeof fetch;
  try {
    const savant = createSavant({ apiKey: 'super-secret-token' });
    await assert.rejects(
      () => savant.ask({ corpus, question: 'hi' }),
      (error: Error) => !error.message.includes('super-secret-token') && /500/.test(error.message),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('the MCP surface answers ask_corpus from the whole corpus', async () => {
  const dir = await makeCorpusDir();
  const corpus = await loadCorpus([dir]);
  const gateway = createContextmaxGateway({ corpus, savant: null });

  const call = (body: unknown) =>
    gateway.handle(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body),
    }));

  const list = await (await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), ['ask_corpus', 'corpus_stats']);

  const stats = await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'corpus_stats', arguments: {} } })).json();
  assert.equal(stats.result.structuredContent.documents, 3);

  // Without a model the tool reports the missing key instead of inventing an answer.
  const noModel = await (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ask_corpus', arguments: { question: 'what?' } } })).json();
  assert.equal(noModel.result.isError, true);
  assert.match(noModel.result.content[0].text, /SUBQ_API_KEY/);
});
