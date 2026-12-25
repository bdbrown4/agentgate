import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSite } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const tool = {
  name: 'list_orders',
  inputSchema: { type: 'object', properties: { id: { type: 'string' }, count: { type: 'integer' } }, required: ['id', 'count'] },
  outputSchema: { type: 'object', properties: { state: { enum: ['open', 'paid'] } } },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const other = { name: 'list_customers', inputSchema: { type: 'object' } };
const listed = (tools: unknown) => ({ jsonrpc: '2.0', id: 3, result: { tools, cacheScope: 'private', ttlMs: 30 } });

// Intercept only the two documents under comparison. The rest of discovery
// runs over HTTP against a real SDK endpoint, including the handshake.
async function parity(card: unknown, list: unknown, status = 200, badHandshake = false) {
  const cursors: unknown[] = [];
  let page = 0;
  const site = await startDoctorSite({
    onRequest(req, res) {
      const json = (body: unknown) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      };
      if (req.url === '/.well-known/mcp-server-card.json') json(card);
      if (req.method !== 'POST' || req.url !== '/mcp') return;
      if (req.headers['mcp-method'] === 'tools/list') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => { cursors.push(JSON.parse(body).params.cursor); });
        res.statusCode = status;
        json(Array.isArray(list) ? list[page++] : list);
      } else if (badHandshake) json({});
    },
  });
  try {
    const report = await probeSite(site.url);
    assert.equal(site.toolCalls, 0);
    assert.equal(report.toolCalls, 0);
    assert.equal(report.incomplete, false, JSON.stringify(report.checks.filter((c) => c.status === 'fail')));
    return {
      report, cursors,
      handshake: report.checks.find((c) => c.id === 'mcp.handshake'),
      list: report.checks.find((c) => c.id === 'mcp.tools-list'),
      match: report.checks.find((c) => c.id === 'mcp.tool-card-matches'),
    };
  } finally {
    await site.close();
  }
}

test('Doctor compares distinct names, even for equal-length lists with duplicates', async () => {
  const duplicate = await parity({ tools: [tool, tool] }, listed([tool, other]));
  assert.equal(duplicate.match?.status, 'fail');
  assert.match(duplicate.match?.observed ?? '', /duplicate.*list_orders/i);
  assert.match(duplicate.match?.observed ?? '', /missing.*list_customers/i);
  const renamed = await parity({ tools: [other] }, listed([tool]));
  assert.match(renamed.match?.observed ?? '', /missing.*list_orders/i);
  assert.match(renamed.match?.observed ?? '', /extra.*list_customers/i);
  const both = await parity({ tools: [tool, tool] }, listed([tool, tool]));
  assert.equal(both.list?.status, 'fail');
  assert.match(both.list?.observed ?? '', /duplicate.*list_orders/i);
  assert.notEqual(both.match?.status, 'pass');
});

test('Doctor rejects missing tools arrays and malformed names on either side', async () => {
  for (const tools of [undefined, {}, null, [null], [{}], [{ name: 5 }], [{ name: ' ' }], [{ name: ' list_orders' }]]) {
    const invalidCard = await parity({ tools }, listed([]));
    assert.equal(invalidCard.match?.status, 'fail');
    assert.match(invalidCard.match?.observed ?? '', /tools|name/i);
    const invalidList = await parity({ tools: [] }, listed(tools));
    assert.equal(invalidList.list?.status, 'fail');
    assert.match(invalidList.list?.observed ?? '', /tools|name/i);
    assert.notEqual(invalidList.match?.status, 'pass');
  }
  const empty = await parity({ tools: [] }, listed([]));
  assert.equal(empty.list?.status, 'pass');
  assert.equal(empty.match?.status, 'pass');
});

test('Doctor never matches an empty card to a failed handshake or tools/list response', async () => {
  const bad = await parity({ tools: [] }, listed([]), 200, true);
  assert.equal(bad.handshake?.status, 'fail');
  assert.equal(bad.list, undefined);
  assert.notEqual(bad.match?.status, 'pass');
  for (const [body, status] of [
    [{}, 200],
    [{ ...listed([]), id: 4 }, 200],
    [{ jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'private details' } }, 200],
    [listed([]), 503],
  ] as const) {
    const failed = await parity({ tools: [] }, body, status);
    assert.equal(failed.list?.status, 'fail');
    assert.notEqual(failed.match?.status, 'pass');
    assert.doesNotMatch(JSON.stringify(failed.report), /private details/);
  }
});

test('Doctor compares the entire paginated list and detects duplicate names and repeated cursors across pages', async () => {
  const first = { jsonrpc: '2.0', id: 3, result: { ...listed([tool]).result, nextCursor: 'next page' } };
  const final = { ...listed([other]), id: 4 };
  const all = await parity({ tools: [other, tool] }, [first, final]);
  assert.equal(all.match?.status, 'pass');
  assert.deepEqual(all.cursors, [undefined, 'next page']);
  const duplicate = await parity({ tools: [tool] }, [first, { ...listed([tool]), id: 4 }]);
  assert.equal(duplicate.list?.status, 'fail');
  assert.match(duplicate.list?.observed ?? '', /duplicate.*list_orders/);
  const loop = await parity({ tools: [tool] }, [first, { ...first, id: 4 }]);
  assert.equal(loop.list?.status, 'fail');
  assert.match(loop.list?.observed ?? '', /repeated.*nextCursor/);
  assert.equal(loop.cursors.length, 2);
  assert.notEqual(loop.match?.status, 'pass');
});

test('Doctor rejects malformed contracts even when both snapshots contain the same mistake', async () => {
  for (const change of [
    { inputSchema: undefined }, { outputSchema: [] }, { annotations: null }, { annotations: { readOnlyHint: 'false' } },
    { inputSchema: { type: 'object', properties: { bad: { type: 'nonsense' } } } },
    { inputSchema: { type: 'array' } },
  ]) {
    const tools = [{ ...tool, ...change }];
    const { list, match } = await parity({ tools }, listed(tools));
    assert.equal(list?.status, 'fail');
    assert.notEqual(match?.status, 'pass');
  }
});

test('modern HTTP listings require valid cache metadata, complete results and a nonempty continuation', async () => {
  for (const change of [{ ttlMs: 1.5 }, { ttlMs: -1 }, { ttlMs: undefined }, { cacheScope: 'other' },
    { resultType: 'input_required' }, { nextCursor: '' }]) {
    const message = listed([tool]);
    const { list, match } = await parity({ tools: [tool] }, { ...message, result: { ...message.result, ...change } });
    assert.equal(list?.status, 'fail');
    assert.equal(match, undefined);
  }
});

test('Doctor ignores tool and schema key order, required and enum order, and non-contract fields', async () => {
  const changed = {
    ...tool, description: 'Additional documentation',
    inputSchema: { required: ['count', 'id'], properties: { count: { type: 'integer' }, id: { type: 'string' } }, type: 'object' },
    outputSchema: { type: 'object', properties: { state: { enum: ['paid', 'open'] } } },
    annotations: { openWorldHint: false, idempotentHint: true, destructiveHint: false, readOnlyHint: true },
  };
  const { report, match } = await parity({ tools: [changed, other] }, listed([other, tool]));
  assert.equal(match?.status, 'pass');
  assert.equal(report.ok, true);
  assert.deepEqual(report.tools, { listed: ['list_customers', 'list_orders'], count: 2 });
});

test('Doctor names schema and annotation mismatches without including their values', async () => {
  for (const [field, change] of [
    ['inputSchema', { inputSchema: { ...tool.inputSchema, required: ['id'] } }],
    ['outputSchema', { outputSchema: { ...tool.outputSchema, const: 'private details' } }],
    ['outputSchema', { outputSchema: undefined }],
    ['annotations', { annotations: undefined }],
    ...Object.entries(tool.annotations).flatMap(([hint, value]) => [!value, undefined].map((next) =>
      ['annotations.' + hint, { annotations: { ...tool.annotations, [hint]: next } }] as const)),
  ] as const) {
    const { match, report } = await parity({ tools: [{ ...tool, ...change }] }, listed([tool]));
    assert.equal(match?.status, 'fail', field);
    assert.ok(match?.observed?.includes('list_orders') && match.observed.includes(field), match?.observed);
    assert.doesNotMatch(JSON.stringify(report), /private details/);
  }
});

test('Doctor preserves order in literal data and positional schemas', async () => {
  const literal = (values: string[]) => ({ ...tool, inputSchema: { type: 'object', const: { required: values } } });
  const tuple = (values: string[]) => ({ ...tool, inputSchema: { type: 'object', properties: {
    pair: { type: 'array', prefixItems: values.map((type) => ({ type })) },
  } } });
  for (const make of [literal, tuple]) {
    const { match } = await parity({ tools: [make(['string', 'number'])] }, listed([make(['number', 'string'])]));
    assert.equal(match?.status, 'fail');
    assert.match(match?.observed ?? '', /inputSchema/);
  }
});
