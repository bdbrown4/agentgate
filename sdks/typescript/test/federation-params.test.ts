import assert from 'node:assert/strict';
import test from 'node:test';
import { compileParamHeaders, fieldValue } from '../src/federation/params.ts';
import { attachControls } from '../src/federation/controls.ts';
import { closeSession } from '../src/federation/http.ts';

const region = { type: 'string', 'x-mcp-header': 'Region' };
const count = { type: 'integer', 'x-mcp-header': 'Count' };

test('MCP headers use named properties only, including false and zero', () => {
  const bind = compileParamHeaders({ properties: { region, delivery: { properties: {
    count, confirmed: { type: 'boolean', 'x-mcp-header': 'Confirmed' },
  } } } });
  assert.deepEqual(bind({ delivery: { count: 0, confirmed: false } }),
    { 'mcp-param-count': '0', 'mcp-param-confirmed': 'false' });
  assert.deepEqual(bind(Object.create({ region: 'inherited' })), {});
  assert.deepEqual(bind({ region: 'West' }), { 'mcp-param-region': 'West' });
  for (const value of [false, null, 1.1, 2 ** 53, '1']) assert.throws(() => bind({ delivery: { count: value } }));
  for (const value of ['Zürich', ' east', 'west ', '=?base64?dg==?=', 'one\r\ntwo']) {
    assert.equal(fieldValue(value), '=?base64?' + Buffer.from(value).toString('base64') + '?=');
  }
  assert.throws(() => fieldValue('\ud800'));
});

test('ambiguous MCP header annotations fail during import', () => {
  for (const schema of [
    region, { items: region }, { anyOf: [{ properties: { region } }] }, { $defs: { region } },
    { properties: { region, x: { ...count, 'x-mcp-header': 'REGION' } } },
    { properties: { x: { ...region, type: 'array' } } },
    ...['', 'a b', 'x\n', 'x:', true].map(name => ({ properties: { x: { ...region, 'x-mcp-header': name } } })),
  ]) assert.throws(() => compileParamHeaders(schema));
});

test('legacy session cleanup treats missing or unsupported DELETE as benign and removes service-supplied MCP fields', async () => {
  for (const status of [204, 404, 405, 500]) {
    const seen: string[] = [];
    const events: string[] = [];
    await closeSession(attachControls({
      namespace: 'test', url: 'https://upstream.example/mcp',
      headers: () => ({ 'Mcp-param-X': 'a', 'Mcp-Param-Y': 'b', 'x-service': 'valid' }),
      fetch: async (_, init) => {
        seen.push(...new Headers(init?.headers).keys());
        return new Response(null, { status });
      },
    }, 'mcp', { onEvent: event => { events.push(event.outcome); } }), { 'mcp-session-id': 'abc' });
    assert.deepEqual(seen.sort(), ['mcp-session-id', 'x-service']);
    assert.deepEqual(events, [status === 500 ? 'failed' : 'ok']);
  }
});
