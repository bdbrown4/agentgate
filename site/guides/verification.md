# Integration tests

A public document can be reachable while the underlying handler returns incorrect data. Test the actual request and business result with a fixture, then check deployment and discovery separately.

Use the [Rustbelt Bakehouse example](/docs/rustbelt-bakehouse/) to choose a check for the part of the shopping flow you changed.

| Question | How to test it |
| --- | --- |
| Does “sourdough bread” find the loaves? | [Score the recorded results](/docs/search-quality/) against known product IDs. Include a query that should return nothing. |
| Did quoting two loaves reserve either one? | [Run one read-only contract over MCP, WebMCP and A2A](/docs/contract-testing/). Compare the price and pickup details, then check stock, holds and attempted payments independently. Repeat with only one loaf available. |
| Can a second tab start a duplicate checkout? | [Race the two routes](/docs/transactions/) with enough stock for both. Lose a provider reply, restart the worker and verify the original receipt, payment object and inventory adjustment. |

## Check a real MCP call in memory

Save this script as `verify.ts` beside the [quickstart](/docs/quickstart/) config. It calls the same gateway that serves HTTP, using a local `Request` and no network listener.

```ts
import assert from 'node:assert/strict';
import { analyzeToolResult } from '@bdbrown4/agentgate/efficiency';
import { gateway } from './agentgate.config.ts';

async function hours(day: string) {
  const request = new Request('http://127.0.0.1:3000/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_hours', arguments: { day } },
    }),
  });
  const response = await gateway.handle(request);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, 1);
  return body;
}

const { result } = await hours('Saturday');
assert.ok(!result.isError);
assert.equal(result.structuredContent.close, '17:00');
assert.equal(result.structuredContent.timeZone, 'America/New_York');

const invalid = await hours('Friday');
assert.equal(invalid.error.code, -32602);

const report = analyzeToolResult(result, { maxBytes: 512 });
assert.equal(report.overBudget, false);
console.log('Hours contract passed', report.bytes, 'bytes');
```

Run `node --experimental-strip-types verify.ts`. Expect a passing message and a result smaller than 512 bytes. Deliberately change the expected closing time and make sure the test fails. Restore the correct time before committing the check.

## Measure the right object

The script measures the JSON-RPC `result`, including both visible text and structured content. An HTTP response includes other metadata. Use the same measurement boundary when comparing releases. Pick a budget from typical answers and a realistic upper bound. Test long product names and non-ASCII text too.

You can measure a saved, sanitized result without importing the gateway. Replace the fixture filename and limit to match the operation.

```sh
npx @bdbrown4/agentgate efficiency ./result.json --max-bytes 512 --json
```

The byte count measures serialized UTF-8. The token figure is an estimate. See [response efficiency](/docs/efficiency/) for repeated objects, mirrored text and output projections.

## Check the live deployment

After releasing the [host homepage](/docs/discovery/), run Doctor against the public hostname. The library skips A2A checks until that service is enabled. Set `--origin` only when testing cross-origin public reads and choose the real reader origin.

```sh
npx @bdbrown4/agentgate doctor https://library.example/ --front-door --disable a2a --json
```

For a website, Doctor reads published documents, connects to MCP and lists tools without running business operations. Exit code 0 can include warnings or skips, 1 signals failed checks and 2 indicates usage errors or an incomplete run. Parse the named checks you care about.

To see whether clients later call a tool, [send MCP counts to your application](/docs/mcp-analytics/). Separate your own probes from other traffic. A successful call alone cannot tell you whether an order was placed.

For local servers, `doctor --stdio` checks metadata by default. CLI 3.11.0 and later can [run functional cases over stdio](/doctor/#run-functional-cases-over-stdio) to check a text fragment or an exact structured result. Use a disposable environment. Review the inputs in `--cases` and authorize the exact set of tools with `--allow-tools`.

## Expand coverage before a write

| Scenario | What the test should prove |
| --- | --- |
| Anonymous and scoped callers | Each sees the correct list and direct calls enforce the same policy |
| Human review | The pending request has no side effect and a denial stops execution |
| Duplicate delivery | Repeating a completed request cannot create another charge or booking |
| Restart or second worker | Required approvals, tokens and tasks survive according to your storage design |
| Partial upstream failure | The client can distinguish a confirmed result from an unknown outcome |

Keep production probes read-only. Use [the approval recipe](/examples/handoff/) and [deployment checklist](/docs/deployment/) to plan isolated tests of state-changing paths.
