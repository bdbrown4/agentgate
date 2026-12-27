# MCP connection analytics

At noon a monitor opens a session and lists tools. A shopper's assistant discovers the same server, lists tools and asks for a quote. The quote fails validation. All five HTTP requests can return 200. Did anyone get a price?

[HTTP counters](public-documents.md) tell you that five requests reached the application. MCP analytics shows two successful starts, two successful listings and one failed tool call. **Zero successful calls** is the useful answer here. For a successful call, the counter cannot distinguish a quote from another tool. Count completed quotes in the application if you need that total.

Available in TypeScript 4.1 and AgentGate Connect 1.1 for Python, .NET, Go and Rust. Off by default. The gateway records one increment when an eligible MCP operation finishes. Your app owns the logging destination, retention and dashboards. AgentGate has no hosted collector or reporting endpoint.

[Doctor](doctor.md#three-mcp-assessments) checks whether a website advertises a working endpoint. Its own probes can contribute successful listings. Mark them separately when measuring other clients. [Rustbelt Bakehouse](rustbelt-bakehouse.md#what-the-bakery-can-measure) uses this distinction for its storefront.

## Decide what to count

| Method | A successful response means | What remains unknown |
| --- | --- | --- |
| `initialize` | The gateway negotiated a legacy session | Whether the client continued or returned later |
| `server/discover` | The gateway answered a modern discovery request | Whether an assistant connected or a cache served other clients |
| `tools/list` | The server returned a tool list, possibly empty | Whether a tool was chosen |
| `tools/call` | The call returned a successful MCP result | Whether a purchase or other business goal was completed |

The gateway emits one row per eligible JSON-RPC request, before JSON or event-stream framing. Progress frames add no counts. Eligible members of a supported legacy batch count individually. A retry counts again, even with the same ID. Notifications, replies, pings, unknown methods, requests without a string or safe integer ID, and failures before dispatch are excluded. Track rejected origins, bad credentials, malformed transport headers and rate limits through your HTTP metrics. Client disconnects may leave no completed response.

## Send increments to your application

Create one counter for the gateway's lifetime. Supply a quick synchronous classifier only when you have an agreed marker. Here the example client deliberately sends `X-Probe: catalog-check`. The app labels that traffic as monitoring. An ordinary request receives the `unattributed` label.

### TypeScript

```js
import { createAgentGateway } from '@bdbrown4/agentgate';
import { createMcpAnalytics } from '@bdbrown4/agentgate/traffic';

const metrics = createMcpAnalytics({
  hours: 6,
  classify: req => req.headers.get('x-probe') === 'catalog-check'
    ? 'monitor' : 'unattributed',
  onCount: row => console.log(JSON.stringify(row)),
});
const gateway = createAgentGateway({
  site: { name: 'Bakery', url: 'https://shop.example' },
  mcpAnalytics: metrics,
});
```

### Python

```python
import json
from agentgate_connect import AgentGateway, McpAnalytics

metrics = McpAnalytics(
    hours=6,
    classify=lambda req: "monitor" if req.headers.get("x-probe") == "catalog-check" else "unattributed",
    on_count=lambda row: print(json.dumps(dict(row))),
)
gateway = AgentGateway(name="Bakery", url="https://shop.example", mcp_analytics=metrics)
```

### .NET

```csharp
using AgentGate.Connect;
using System.Text.Json;

var metrics = new McpAnalytics(
    hours: 6,
    classify: req => req.Headers["X-Probe"] == "catalog-check" ? "monitor" : "unattributed",
    onCount: row => Console.WriteLine(JsonSerializer.Serialize(row)));
var gateway = new AgentGateway(new GatewayOptions("Bakery", "https://shop.example")
{
    McpAnalytics = metrics
});
```

### Go

```go
package main

import (
    "encoding/json"
    "log"
    "net/http"
    "os"
    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

func main() {
    hours := 6
    metrics, err := gateway.NewMCPAnalytics(gateway.MCPAnalyticsOptions{
        Hours: &hours,
        Classify: func(r *http.Request) string {
            if r.Header.Get("X-Probe") == "catalog-check" { return "monitor" }
            return "unattributed"
        },
        OnCount: func(row gateway.MCPCount) {
            _ = json.NewEncoder(os.Stdout).Encode(row)
        },
    })
    if err != nil { log.Fatal(err) }
    g, err := gateway.New(gateway.Options{
        Name: "Bakery", URL: "https://shop.example", MCPAnalytics: metrics,
    })
    if err != nil { log.Fatal(err) }
    _ = g // Mount this gateway on your HTTP server.
}
```

### Rust

```rust
use agentgate_connect::gateway::{AgentGateway, GatewayResult, McpAnalytics, McpAnalyticsOptions, Options};
use std::sync::Arc;

fn bakery() -> GatewayResult<AgentGateway> {
    let metrics = McpAnalytics::new(McpAnalyticsOptions {
        hours: Some(6),
        classify: Some(Arc::new(|req| {
            match req.headers.get("x-probe").and_then(|v| v.to_str().ok()) {
                Some("catalog-check") => "monitor",
                _ => "unattributed",
            }
        })),
        on_count: Some(Arc::new(|row| {
            if let Ok(line) = serde_json::to_string(&row) { println!("{line}"); }
        })),
    })?;
    let mut gateway = AgentGateway::new(Options::site("Bakery", "https://shop.example"))?;
    gateway.set_mcp_analytics(metrics);
    Ok(gateway)
}
```

The snippets configure the gateway. [Mount a public endpoint in your language](https://bdbrown4.github.io/agentgate/docs/languages/) and keep your existing handler, credentials, access policies and audit hook. The embedded gateway observes its public MCP endpoint. Private connectors, stdio clients, A2A, separate UCP handlers and ordinary page visits are outside this counter. A WebMCP tool forwarded to this MCP route counts like any other MCP request.

## Read one event

```json
{"hour":1767225600000,"method":"tools/list","protocol":"modern","source":"monitor","outcome":"success","count":1}
```

| Field | Contract |
| --- | --- |
| `hour` | Start of the UTC hour at completion, in Unix milliseconds |
| `method` | One of the four methods above |
| `protocol` | `legacy` for the session flow or `modern` for the per-request flow |
| `source` | `unattributed` by default. A host classifier can select `monitor`, `test` or `referral`. Other values and classifier errors fall back to `unattributed` |
| `outcome` | `success`, `error`, `pending` or `cancelled` |
| `count` | One in the callback. A snapshot sums matching increments within each hour |

JSON-RPC errors, unknown tools, timeouts and tool results with `isError: true` count as `error`. A gateway approval awaiting a decision or an MCP `input_required` response counts as `pending`. A later approved retry has its own outcome. An interrupted call that yields no result counts as `cancelled`. A successful reply can contain a negative business answer such as “out of stock.”

The callback receives exactly those six fields. It has no request ID, session ID, client name, address, URL, tool name, arguments, output, token, raw header or error message. A classifier is trusted application code with access to the request. Read only the marker you need there. Keep identifiers, request context and automatic log enrichment out of exported analytics. Review your platform's ordinary access logs separately.

## Operate across workers

- `snapshot()` in TypeScript, Python and Rust or `Snapshot()` in .NET and Go returns independent rows in unspecified order. Retain 1 to 24 UTC hours including the current one. The default is 24. Reads and writes prune stale buckets. Restarts clear them.
- For a fleet, sum callback increments once across workers. Adding snapshots to the same stream would double-count. Keep snapshots behind your own administrative access checks. AgentGate exposes no public metrics route.
- Prefer a nonblocking logger or bounded queue. A slow synchronous callback adds latency. Use thread-safe callbacks in concurrent hosts. The SDK isolates callback exceptions and handles rejected async sinks in TypeScript and Python. It provides no automatic retry, durable delivery or billing guarantees. Monitor drops in the host.
- Use a private log sink or map `count` to a monotonic counter with method, protocol, source and outcome as dimensions. Use the hour as a timestamp. A unique timestamp as a label creates an ever-growing set of time series.

## Compare a directory listing with your gateway

Agree on UTC dates and separate markers for monitoring and referred clients before starting. Have the directory send its monitor tag on **every** probe. A caller can copy or omit a marker. Never use a source label to authorize access, skip a quota or accept a transaction.

For each complete UTC day, report directory impressions and listing opens separately from successful `initialize`, `server/discover`, `tools/list` and `tools/call` counts. Split out monitoring and your own tests. Keep unattributed traffic visible. If only monitors carry a marker, the remaining calls still have unknown origin. Never subtract an assumed number of hourly checks.

A modern client may skip discovery, retry a listing, or call a tool directly. A legacy client can list tools repeatedly in one session. These totals measure operations. They cannot establish unique agents, join an impression to a call, or prove an order came from a specific directory.

The [shared analytics checks](../connect/mcp-analytics-conformance.py) compare the same traffic across all five SDKs. The [interruption tests](../connect/cancel-conformance.py) cover cancellations, late callbacks and timeouts.
