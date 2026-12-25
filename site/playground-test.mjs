import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as sdk from '../sdks/typescript/src/index.ts';
import { buildGateway, compare, defaults, execute, presets, settings } from './assets/playground.js';

test('the MCP presets call the SDK and preserve compatibility copies', async () => {
  const { gateway } = buildGateway(sdk);
  const replies = [];
  for (const [, body] of presets().mcp) {
    const { response, json } = await execute(gateway, 'mcp', body);
    assert.equal(response.status, 200);
    assert.equal(json.id, body.id);
    replies.push(json);
  }
  const [compact, full, list, modern, legacy, invalid] = replies;
  for (const { result } of [compact, full]) {
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.equal(result.structuredContent.products[0].name, 'Enamel mug');
  }
  assert.equal(compact.result.structuredContent.products[0].image, undefined);
  assert.ok(full.result.structuredContent.products[0].image);
  assert.equal(list.result.tools[0].name, defaults.tool);
  assert.ok(modern.result.supportedVersions.includes('2026-07-28'));
  assert.equal(legacy.result.protocolVersion, '2025-11-25');
  assert.equal(invalid.error.code, -32602);
});

test('A2A uses the requested revision and reply modes', async () => {
  const { gateway } = buildGateway(sdk);
  const samples = presets().a2a;
  for (const [i, kinds] of [['data'], ['text'], ['text', 'data']].entries()) {
    const { json } = await execute(gateway, 'a2a', samples[i][1]);
    assert.deepEqual(json.result.parts.map(p => p.kind), kinds);
  }
  const { json } = await execute(gateway, 'a2a', samples[3][1]);
  assert.equal(json.result.message.parts[0].data.products[0].id, 'mug');
});

test('each comparison runs two tool calls and measures the MCP result in UTF-8', async () => {
  const { gateway } = buildGateway(sdk);
  for (const [, query] of presets().compare) {
    const [full, short] = await compare(sdk, gateway, defaults.tool, query);
    assert.ok(full.bytes > short.bytes);
    assert.deepEqual(full.result.structuredContent.products.map(({ image, description, ...row }) => row),
      short.result.structuredContent.products);
    for (const row of [full, short]) {
      assert.equal(row.bytes, Buffer.byteLength(JSON.stringify(row.result)));
      assert.equal(row.textMirror, true);
    }
  }
});

const custom = { ...defaults, name: 'Custom "Supply"', url: 'https://shop.example/', tool: 'find', guides: false, structured: false };
test('the configuration controls the served guides, cards, endpoint URLs and tool names', async () => {
  for (const options of [defaults, custom]) {
    const { gateway } = buildGateway(sdk, options);
    const documents = new Map();
    for (const [, route] of presets(options).discovery) {
      const { response, raw, json } = await execute(gateway, 'discovery', route);
      assert.equal(response.status, 200);
      assert.ok(raw.length);
      documents.set(route, json ?? raw);
    }
    assert.equal(documents.get('/.well-known/ai-catalog.json').host.displayName, options.name);
    assert.equal(documents.get('/mcp/server-card').remotes[0].url, new URL('/mcp', options.url).href);
    assert.equal(documents.get('/.well-known/mcp-server-card.json').tools[0].name, options.tool);
    assert.equal(documents.has('/agents.md'), options.guides);
    assert.ok(documents.get('/webmcp.js').includes(options.tool));
  }
});

test('requests stay inside the supported local routes', async () => {
  for (const url of ['https://user@shop.example', 'https://shop.example/a', 'https://shop.example?q=a', 'file:///tmp']) {
    assert.throws(() => settings({ ...defaults, url }), /HTTPS/);
  }
  assert.throws(() => settings({ ...defaults, tool: 'two words' }), /tool name/);
  const { gateway } = buildGateway(sdk);
  await assert.rejects(execute(gateway, 'discovery', defaults.url), /discovery/);
  await assert.rejects(execute(gateway, 'mcp', { method:'message/send' }), /example/);
});

test('generated starter files typecheck against this checkout without evaluating the preview', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const options = {
    module:ts.ModuleKind.NodeNext, target:ts.ScriptTarget.ES2022, strict:true, skipLibCheck:true,
    noEmit:true, allowImportingTsExtensions:true, types:['node'],
  };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  const files = new Map([defaults, custom].map((config,i) => {
    const file = resolve(root, 'site', `gateway-${i}.mts`);
    const { source } = buildGateway(sdk, config);
    return [file, ts.createSourceFile(file, source.replace("from '@bdbrown4/agentgate'", "from '../sdks/typescript/src/index.ts'"), options.target, true)];
  }));
  host.getSourceFile = (file, ...args) => files.get(resolve(file)) ?? original(file, ...args);
  const program = ts.createProgram([...files.keys()], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host));
});
