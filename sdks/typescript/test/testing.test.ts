import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ContractFailure, runReadOnlyContract, type ReadOnlyContract } from '../src/testing.ts';

function fixture(): ReadOnlyContract {
  return {
    tool:'quote_cart', input:{ items:[{ quantity:2 }] }, expected:{ total:2000 },
    observe: () => ({ inventory:2, holds:0 }),
    exchange: ({path, body}) => ({
      status:200,
      body:{ id:body.id, jsonrpc:'2.0', result:path === '/mcp'
        ? {content:[], structuredContent:{ total:2000 }}
        : {message:{messageId:'reply', role:'ROLE_AGENT', parts:[{data:{total:2000}}]}} },
    }),
    webMcp: () => ({data:{total:2000}}),
  };
}

test('copies each basket, the initial expectation and reused nested state by value', async () => {
  const spec = fixture();
  const state = { count:{holds:0} };
  const exchange = spec.exchange;
  spec.observe = () => state;
  spec.exchange = request => {
    if (request.path === '/mcp') (request.body.params as any).arguments.items[0].quantity++;
    return exchange(request);
  };
  let seen: unknown;
  spec.webMcp = (_, args) => {
    seen = args;
    state.count.holds++;
    throw Error('PRIVATE adapter message');
  };
  await assert.rejects(runReadOnlyContract(spec), (e: ContractFailure) =>
    e instanceof ContractFailure && e.message === 'Read-only contract failed: webmcp/state' && !e.cause);
  assert.deepEqual(seen, {items:[{quantity:2}]});
  assert.deepEqual(spec.input, seen);
  spec.exchange = request => {
    spec.expected.total = 123;
    return exchange(request);
  };
  spec.webMcp = () => ({data:{total:2000}});
  assert.deepEqual(await runReadOnlyContract(spec), ['mcp','webmcp','a2a']);
});

test('misconfigured checks cannot send any requests or skip the browser', async () => {
  let calls = 0;
  for (const invalid of [{ webMcp:undefined }, { project:42 }, { expected:{} }, { input:{ amount:NaN } },
    { input:{ invalid:new Date() } }, { expected:{ secret:undefined } }, { expected:{ n:2 ** 54 } }]) {
    const spec = { ...fixture(), ...invalid, exchange() { calls++; throw Error('secret'); } };
    await assert.rejects(runReadOnlyContract(spec as ReadOnlyContract), /setup\/setup/);
  }
  assert.equal(calls,0);
});

test('rejects a failed assertion, invalid data or an ambiguous browser outcome without logging secrets', async () => {
  const secret = 'private payload';
  await assert.rejects(runReadOnlyContract({ ...fixture(), project() { throw Error(secret); } }),
    {name:'ContractFailure', message:'Read-only contract failed: mcp/project'});
  for (const value of [{data:{total:2000},toolError:secret}, {data:[]}, {toolError:''}]) {
    await assert.rejects(runReadOnlyContract({ ...fixture(), webMcp: () => value as any }),
      {name:'ContractFailure', message:'Read-only contract failed: webmcp/response'});
  }
});
