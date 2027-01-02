# One quote, three protocols

A shopper asks for two sliced loaves at $10 each. The agent returns $20. Would your test catch a change that also reserved the loaves?

A read-only contract checks two things independently. The response must match **your expected result** and the application state you observe must stay unchanged. Run the same basket through MCP, a registered WebMCP tool and A2A, with one assertion and one observer. TypeScript 4.2 and Connect 1.2 include independent implementations.

**Run this in an isolated test environment.** The runner actually calls the operation three times. It cannot enforce read-only behavior, undo a write, or block a payment for you. Use disposable data, no real credentials, an instrumented payment fake and a network boundary. Keep this test out of production routes. The default [Doctor inspection](native-doctor.md) still makes no business calls.

For an operation that should change state, use [transaction and recovery contracts](transactions.md). They check how many times the write happened and what a retry returned.

## Start with a business rule

Seed exactly two loaves. Keep the same database between calls. Read the product directly from the store, include a revision or write count, count holds and orders, and record payment **attempts** before the fake returns or throws. Skip unrelated counters such as rate limits. A value in the quote saying `reserved: false` is insufficient evidence.

| Starting stock | Requested | Expected business result | Stock after each call | Holds and payment attempts |
| --- | --- | --- | --- | --- |
| 2 | 2 sliced | 2,000 USD cents | 2 | 0 |
| 1 | 2 sliced | Insufficient stock | 1 | 0 |

Change stock **between** the two scenarios. A failed HTTP request, JSON-RPC error or missing browser tool must fail the test even when the scenario expects a refusal.

## TypeScript

Import the test helper from its own subpath. This example uses an application fixture called `shop`. It supplies an in-process Fetch handler, a browser adapter, an isolated store and a disabled payment transport that counts attempts. The [working TypeScript consumer](../connect/clients/typescript/read-only.mjs) and [browser fixture](../connect/contract-host.mjs) show the full boundary.

```ts
import { runReadOnlyContract, type ReadOnlyContract } from '@bdbrown4/agentgate/testing';

type Shop = {
  origin: string;
  handle(request: Request): Promise<Response>;
  invokeRegisteredTool: ReadOnlyContract['webMcp'];
  seedStock(quantity: number): Promise<void>;
  readProduct(): Promise<{ inventory: number; revision: number }>;
  countHolds(): Promise<number>;
  countOrders(): Promise<number>;
  paymentAttempts(): number;
};

export async function checkQuotes(shop: Shop) {
  const input = { items: [{ quantity: 2, sliced: true }] };
  for (const available of [2, 1]) {
    await shop.seedStock(available);
    const passed = await runReadOnlyContract({
      tool: 'quote_cart',
      input,
      expected: available === 2
        ? { totalCents: 2000, currency: 'USD', sliced: true }
        : { unavailable: true },
      async observe() {
        const product = await shop.readProduct();
        return {
          stock: product.inventory, revision: product.revision,
          holds: await shop.countHolds(), orders: await shop.countOrders(),
          payments: shop.paymentAttempts(),
        };
      },
      async exchange({ path, headers, body }) {
        const response = await shop.handle(new Request(shop.origin + path, {
          method: 'POST', headers, body: JSON.stringify(body),
        }));
        return { status: response.status, body: await response.json() };
      },
      webMcp: (name, args) => shop.invokeRegisteredTool(name, args),
      project({ data, toolError }) {
        if ((toolError ?? data?.error) === 'insufficient stock') return { unavailable: true };
        const quote = data?.quote;
        if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
          throw new Error('Unexpected quote');
        }
        return { ...quote };
      },
    });
    console.log(passed); // ['mcp', 'webmcp', 'a2a']
  }
}
```

This example uses a small quote object. For a full cart, check quantities, slicing, discounts, currency and pickup groups in `project` before selecting comparable fields. Assert the initial fixture values when seeding. The runner compares snapshots for equality, so a consistently wrong starting value is invisible to that comparison.

## Choose a native runner

The following excerpts call the same API in each host language. They assume equivalent fixture methods. Follow the linked consumer for complete HTTP adapters and error handling. For a simple contract, omit the projection and supply the **entire** structured result as `expected`. A tool error then fails automatically.

### Python

[Python fixture](../connect/clients/python/fixture_contract.py). Supply synchronous or asynchronous callbacks. The runner itself is async.

```python
from agentgate_connect.testing import run_read_only_contract

passed = await run_read_only_contract(
    tool="quote_cart", input={"items": [{"quantity": 2, "sliced": True}]},
    expected={"totalCents": 2000, "currency": "USD", "sliced": True},
    observe=shop.observe, exchange=shop.exchange, web_mcp=shop.web_mcp,
    project=lambda result: result["data"]["quote"],
)
```

### .NET

[C# fixture](../connect/clients/dotnet/ReadOnly.cs). Use `JsonObject` values and `ValueTask` callbacks. Pass a test cancellation token through to the transports.

```csharp
using AgentGate.Connect.Testing;
using System.Text.Json.Nodes;

var passed = await ReadOnlyContract.RunAsync(
    "quote_cart",
    new JsonObject { ["items"] = new JsonArray(new JsonObject {
        ["quantity"] = 2, ["sliced"] = true }) },
    new JsonObject { ["totalCents"] = 2000, ["currency"] = "USD", ["sliced"] = true },
    shop.Observe, shop.Exchange, shop.WebMcp,
    outcome => outcome.Data!["quote"]!.AsObject(), cancellation);
```

### Go

[Go fixture](../connect/clients/go/read_only.go). Supply a context with a deadline and check the returned error.

```go
import "github.com/bdbrown4/agentgate/sdks/go/contract"

passed, err := contract.RunReadOnly(ctx, contract.Options{
    Tool: "quote_cart",
    Input: contract.Object{"items": []any{contract.Object{"quantity": 2, "sliced": true}}},
    Expected: contract.Object{"totalCents": 2000, "currency": "USD", "sliced": true},
    Observe: shop.Observe, Exchange: shop.Exchange, WebMCP: shop.WebMCP,
    Project: func(out contract.Outcome) (contract.Object, error) {
        quote, _ := out.Data["quote"].(contract.Object)
        return quote, nil // a nil projection fails
    },
})
if err != nil { t.Fatal(err) }
t.Log(passed)
```

### Rust

[Rust fixture](../connect/clients/rust/src/read_only.rs). Implement `testing::ContractHost` with `observe`, `exchange` and `web_mcp`. In this example `project` returns the quote from `ContractOutcome::Data` and rejects other outcomes with `None`.

```rust
use agentgate_connect::testing::run_read_only_contract;
use serde_json::json;

let passed = run_read_only_contract(
    &mut shop, "quote_cart",
    json!({"items":[{"quantity":2,"sliced":true}]}),
    json!({"totalCents":2000,"currency":"USD","sliced":true}),
).await?;
```

## What the adapters do

The runner accepts a nonblank tool name, a JSON object as input, a nonempty expected object and three callbacks. Use plain JSON objects, arrays, finite numbers, booleans, strings and null. Keep integers within ±9,007,199,254,740,991. Object key order is irrelevant. Array order, booleans, amounts and currency are significant.

| Adapter | Your application supplies | The runner supplies |
| --- | --- | --- |
| Observe | A fresh nonempty JSON object from independent state and payment instrumentation | Before and after comparisons, plus comparison to the first baseline between calls |
| Exchange | A bounded POST to the local gateway, returning HTTP status and decoded JSON-RPC body | Relative path, content negotiation, JSON-RPC ID, method, parameters and envelope checks |
| WebMCP | A driver that invokes the named registered tool in an isolated browser | The tool name and a fresh copy of the same input |
| Project (optional) | One function that checks or selects the relevant business fields | The decoded outcome and exact comparison to the expected object |

1. **MCP** uses `POST /mcp` and `tools/call`. The response needs a content array and a structured object, or a confirmed `isError: true` text result. Treat unrecognized errors as failures.
2. **WebMCP** executes the page's registered tool. The driver returns `{ data: object }` or `{ toolError: string }`. Go, .NET and Rust use their typed equivalents. If the browser hides the error detail, correlate the actual bridge response with the request. A missing provider, exception or timeout alone cannot establish a business refusal. Throw or return an adapter error. Never bypass registration with a second direct MCP call.
3. **A2A** uses `POST /a2a`, `A2A-Version: 1.0` and `SendMessage`. Your message handler receives the input as a data part and decides how to route it. The SDK requests JSON and expects a single inline agent message with one data part. Align the handler with the same business operation. A2A does not choose a skill by the MCP tool name.

Both HTTP calls require status 200, JSON-RPC 2.0, the matching ID and no RPC error. A session-aware adapter can initialize a client in fixture setup. For an SSE server, let your adapter decode the correlated JSON-RPC response with a deadline. The built-in checks cover immediate structured results. Streaming progress, long-running tasks, write operations, retries, concurrency and delayed work need separate tests. Drain queues in the observer when a handler can schedule effects.

## Read a failure

Success returns `mcp`, `webmcp` and `a2a` in order. The runner stops at the first failure. It reports only a protocol and stage, such as `Read-only contract failed: webmcp/state`. Inspect sensitive data in your private fixture. Do not send customer payloads or credentials to test logs.

| Stage | Where to look |
| --- | --- |
| `setup` | Tool, input, expected object or missing callbacks |
| `before` or `after` | Observer failed or returned an invalid snapshot |
| `state` | A monitored field changed during a call or between routes |
| `invoke` | The adapter failed, including transport and driver exceptions |
| `response` | Unexpected HTTP status, envelope, response ID, content or message type |
| `project` | The projection failed, returned an invalid object or left an unhandled tool error |
| `expect` | The projected object differs from the expected value |

The runner checks state after a reported invocation error. A detected state change takes precedence. Test-process termination, cancellation or a panic can interrupt observation. Use independent cleanup and hard deadlines. A matching snapshot can only establish what you actually measured. A database revision and an attempt counter can catch writes that restore the original balance.

### How this differs from a production check

The [Rustbelt walkthrough](rustbelt-bakehouse.md#how-the-bakery-tests-the-quote)
shows how a merchant can run the contract with a real browser and a
disposable database. On a live host, [Doctor](doctor.md) can inspect
discovery and list tools. [MCP counters](mcp-analytics.md) can show
how many calls returned a successful result. Neither check observes a
change in inventory.

## Reproduce the SDK comparison

Use the [package build instructions](../connect/RELEASING.md) through the browser setup step. From the repository root, run `python connect/contract-conformance.py`. Pass one name such as `python connect/contract-conformance.py rust` to isolate a runtime.

The [comparison](../connect/contract-conformance.py) drives the five installed SDKs against a disposable loopback bakery. Chromium loads the real WebMCP script with a test provider for registration. The test also injects a hidden hold, a payment attempt, a stock change, a wrong amount and malformed replies. The test HTTP callbacks live exclusively in the fixture. Keep state inspection private in your own app.
