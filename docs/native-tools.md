# Tool inputs, approvals and results

An assistant asks for a price on two loaves. The form sends `"02"`. The
pricing function expects the integer `2`. Where should the conversion
happen so a reviewer approves the same quantity the handler will use?

A tool has two contracts. Its **published input schema** tells a client
what to send. Its **parser** may turn a valid request into a different
object for the application. AgentGate runs the parser after checking
access and before resolving an approval. Hooks and the handler receive
that parsed object. A response format selected by AgentGate stays outside
the business arguments.

## Choose a validator

| Need | Configure | Who checks the input |
| --- | --- | --- |
| Plain JSON with no conversion | An object input schema | Built-in [bounded JSON Schema validator](validation.md) |
| A company-wide JSON Schema dialect | A gateway validator | Your synchronous validator for plain inputs and declared output schemas |
| Per-tool validation, parsing or normalization | A parser plus a public schema | Your parser replaces input validation for that tool |
| A smaller response | Mark output properties with `x-agentgate-compact` | The gateway validates the full result, projects it and checks the compact result |

In TypeScript, use a Standard Schema v1 value as `inputSchema` and supply
`mcp.jsonSchema` to describe its accepted input. AgentGate Connect uses
a function in the language of the application. The function returns a
JSON object. Keep domain classes, open files, database handles and tokens
outside that object. A reviewer or audit integration may see its contents.

The parser is authoritative. It must check every constraint it advertises,
including extra fields. Reject invalid requests with a safe public message.
Reserve unexpected exceptions for server diagnostics and keep `exposeErrors`
disabled in production.

## Run the same quote four ways

These self-contained tests mount the gateway in memory and send one MCP
request through its public handler. No port opens. Each example accepts an
ASCII quantity from 1 through 12, with an optional leading zero for single
digits. It returns `2000` cents for two loaves. This tool only quotes a price.
It has no inventory, approval or payment side effects.

Use the [native package setup](connect.md) for your language. The examples
below add HTTP test utilities from the language's normal ecosystem. A real
service can keep the registration and replace the in-memory request with its
framework's listener.

### Python

The decorator accepts a synchronous or asynchronous `parse_input`.
A synchronous callback runs off the ASGI event loop. The example uses
`httpx` for its in-process ASGI transport. Install it as a test dependency.

```python
import asyncio
import re
import httpx
from agentgate_connect import AgentGateway, InputIssue

app = AgentGateway(name="Bakery", url="https://bakery.example")
pattern = r"^(0?[1-9]|1[0-2])$"
schema = {
    "type": "object", "required": ["qty"], "additionalProperties": False,
    "properties": {"qty": {"type": "string", "pattern": pattern}},
}

def parse(args):
    qty = args.get("qty")
    if set(args) != {"qty"} or not isinstance(qty, str) or not re.fullmatch(pattern, qty):
        raise InputIssue("qty: enter a quantity from 1 to 12")
    return {"count": int(qty)}

@app.tool("quote", description="Quote in cents.", public=True,
          input_schema=schema, parse_input=parse)
async def quote(args, ctx):
    return {"totalCents": 1000 * args["count"]}

async def test_quote():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://bakery.example",
    ) as client:
        response = await client.post("/mcp", headers={"Accept": "application/json"}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "quote", "arguments": {"qty": "02"}},
        })
        response.raise_for_status()
        assert response.json()["result"]["structuredContent"] == {"totalCents": 2000}

asyncio.run(test_quote())
```

### .NET

Pass `ParseInput` to `GatewayTool`. A parser returns a
`ValueTask<JsonObject>` and receives the request cancellation token.
Return a fresh JSON object to avoid reparenting existing `JsonNode` values.
This example uses the ASP.NET Core shared framework.

```csharp
using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

var gateway = new AgentGateway(new("Bakery", "https://bakery.example"));
var schema = JsonNode.Parse("""
    {"type":"object","required":["qty"],"additionalProperties":false,
     "properties":{"qty":{"type":"string","pattern":"^(0?[1-9]|1[0-2])$"}}}
    """)!.AsObject();

static ValueTask<JsonObject> Parse(JsonObject args, CancellationToken token)
{
    token.ThrowIfCancellationRequested();
    if (args.Count != 1 || args["qty"] is not JsonValue v ||
        !v.TryGetValue<string>(out var qty) ||
        !Regex.IsMatch(qty, @"\A(0?[1-9]|1[0-2])\z", RegexOptions.NonBacktracking))
        throw new InputIssue("qty: enter a quantity from 1 to 12");
    return ValueTask.FromResult(new JsonObject { ["count"] = int.Parse(qty) });
}

gateway.Tool(new("quote", "Quote in cents.", schema,
    (args, _) => ValueTask.FromResult(new JsonObject { ["totalCents"] = 1000 * (int)args["count"]! }),
    Public: true, ParseInput: Parse));

var http = new DefaultHttpContext();
http.Request.Scheme = "https";
http.Request.Host = new HostString("bakery.example");
http.Request.Path = "/mcp";
http.Request.Method = "POST";
http.Request.Headers.Accept = "application/json";
http.Request.ContentType = "application/json";
http.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes("""
    {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote","arguments":{"qty":"02"}}}
    """));
http.Request.ContentLength = http.Request.Body.Length;
using var output = new MemoryStream();
http.Response.Body = output;
await gateway.HandleAsync(http);
var body = JsonNode.Parse(output.ToArray());
if (http.Response.StatusCode != 200 || (int)body!["result"]!["structuredContent"]!["totalCents"]! != 2000)
    throw new InvalidOperationException("Unexpected quote");
```

### Go

`ParseInput` receives a `context.Context` and the decoded input object.
The example converts the string to a Go `int`. A plain JSON number decoded
from a request can have a different Go type. Check the type before use.

```go
package main

import (
    "context"
    "encoding/json"
    "net/http/httptest"
    "regexp"
    "strconv"
    "strings"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
)

type Object = gateway.Object

func main() {
    app, err := gateway.New(gateway.Options{Name: "Bakery", URL: "https://bakery.example"})
    if err != nil { panic(err) }
    quantity := regexp.MustCompile("^(0?[1-9]|1[0-2])$")
    err = app.Tool(gateway.Tool{
        Name: "quote", Description: "Quote in cents.", Public: true,
        InputSchema: Object{
            "type": "object", "required": []string{"qty"}, "additionalProperties": false,
            "properties": Object{"qty": Object{"type": "string", "pattern": quantity.String()}},
        },
        ParseInput: func(ctx context.Context, args Object) (Object, error) {
            qty, ok := args["qty"].(string)
            if len(args) != 1 || !ok || !quantity.MatchString(qty) {
                return nil, gateway.InputIssue("qty: enter a quantity from 1 to 12")
            }
            n, err := strconv.Atoi(qty)
            return Object{"count": n}, err
        },
        Handle: func(c *gateway.Call, args Object) (Object, error) {
            return Object{"totalCents": 1000 * args["count"].(int)}, nil
        },
    })
    if err != nil { panic(err) }
    body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote","arguments":{"qty":"02"}}}`
    req := httptest.NewRequest("POST", "https://bakery.example/mcp", strings.NewReader(body))
    req.Header.Set("Content-Type", "application/json")
    req.Header.Set("Accept", "application/json")
    w := httptest.NewRecorder()
    app.ServeHTTP(w, req)
    var quote struct { Result struct { StructuredContent struct { TotalCents int } } }
    if err := json.Unmarshal(w.Body.Bytes(), &quote); err != nil { panic(err) }
    if w.Code != 200 || quote.Result.StructuredContent.TotalCents != 2000 {
        panic("unexpected quote")
    }
}
```

### Rust

`tool_with_parser` accepts two async functions. The first consumes the input
and returns a JSON object. The handler takes that object and the call context.
The same registration works inside a plugin. This example uses Axum, Tokio
and `serde_json`.

```rust
use agentgate_connect::gateway::{AgentGateway, GatewayError, Options};
use axum::{body::{Body, to_bytes}, http::Request};
use serde_json::{Value, json};
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut g = AgentGateway::new(Options::site("Bakery", "https://bakery.example"))?;
    g.tool_with_parser(json!({
        "name":"quote", "description":"Quote in cents.", "public":true,
        "inputSchema":{
            "type":"object", "required":["qty"], "additionalProperties":false,
            "properties":{"qty":{"type":"string","pattern":"^(0?[1-9]|1[0-2])$"}}
        }
    }), |args| async move {
        let qty = args["qty"].as_str().unwrap_or_default();
        if !args.as_object().is_some_and(|a| a.len() == 1)
            || !matches!(qty.as_bytes(), [b'1'..=b'9'] | [b'0', b'1'..=b'9'] | [b'1', b'0'..=b'2']) {
            return Err(GatewayError::input("qty: enter a quantity from 1 to 12"));
        }
        Ok(json!({"count": qty.parse::<u32>().expect("validated digits")}))
    }, |args, _| async move {
        Ok(json!({"totalCents":1000 * args["count"].as_u64().expect("validated count")}))
    })?;

    let request = Request::post("https://bakery.example/mcp")
        .header("host", "bakery.example")
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(Body::from(json!({
            "jsonrpc":"2.0", "id":1, "method":"tools/call",
            "params":{"name":"quote","arguments":{"qty":"02"}}
        }).to_string()))?;
    let response = Arc::new(g).handle(request).await;
    assert_eq!(response.status(), 200);
    let data: Value = serde_json::from_slice(&to_bytes(response.into_body(), 65536).await?)?;
    assert_eq!(data["result"]["structuredContent"]["totalCents"], 2000);
    Ok(())
}
```

## What reaches the handler

1. The registry finds the tool for this caller. A missing scope and an
   unknown name give the same `-32602` response. Neither reaches the parser.
2. When the gateway generated compact mode, it checks `responseMode` and
   removes that argument. A hand-written mode remains an application input.
3. The parser or JSON Schema validator runs. An expected input issue produces
   `-32602`. An unexpected parser failure returns `-32603` with a generic
   message by default. The trace or exception stays off the wire.
4. The gateway checks that the registration is still current. If required,
   [approval](native-identity.md) binds the parsed arguments to this tool and
   caller. A pending request stops here. No handler or cache hook has run.
5. The before hook can supply a complete result. Otherwise the handler runs.
   The after hook can replace either result. Validate or authorize access to
   the underlying business data on every path, including a cache hit.
6. If there is an output schema, the successful result must contain the
   declared object. The gateway validates that object before any projection.
   A compact response gets a second check and a new text copy. An invalid
   result is withheld. A failed output check cannot roll back an external write.

### A reviewer approves two units

The cross-language test uses one approval store and multiple workers.
Its parser accepts `"002"` and `"2"` as equivalent, and returns
`{"units":2}` for each. The review page shows `units`. A second worker
can consume that approval with `"02"` exactly once. A request for `"3"`
still needs a separate decision. The example parser above deliberately
allows only one leading zero. Define the accepted forms for your own data.

Keep parsing deterministic across workers. If your parser uses a price,
currency or pickup date from another service, bind that choice explicitly.
Do not accept an approval for an old value after the price changes.

### Hooks, cancellation and errors

| Stage | TypeScript | Python | .NET | Go | Rust |
| --- | --- | --- | --- | --- | --- |
| Parse input | `~standard.validate` | `parse_input` | `ParseInput` | `ParseInput` | `tool_with_parser` |
| Public input problem | `issues` | raise `InputIssue` | throw `InputIssue` | return `gateway.InputIssue` | `GatewayError::input` |
| Before execution | `hooks.beforeToolCall` | `before_tool_call` | `BeforeToolCall` | `Before` | `before` |
| After execution | `hooks.afterToolCall` | `after_tool_call` | `AfterToolCall` | `After` | `after` |
| Cancellation | `ctx.signal` | `ctx.canceled` | `call.Cancellation` | `call.Context` | `call.cancellation` |

Treat request metadata as untrusted. Use the authenticated principal for
access control. Propagate cancellation to database queries and outbound HTTP
calls. An interrupted client cannot know whether a write already occurred.
For retries, record an [operation](operations.md) and reconcile uncertain
outcomes before allowing another attempt.

### What the deadline covers

The default tool execution limit is 30 seconds. Set `timeoutMs` in the
TypeScript or Rust descriptor, `timeout_ms` in Python, `TimeoutMs` in
.NET or `TimeoutMS` in Go. The clock starts just before the before hook.
It covers that hook, the handler and the after hook. The parser and the
approval check run earlier and can be cancelled. Give external validators
and approval delivery services their own network deadlines. Also set an
overall request budget in the application or reverse proxy.

| Event | What the caller gets | What the application should do |
| --- | --- | --- |
| A tool runs past its execution limit | A tool result with `isError: true` and the limit in milliseconds | Stop outstanding work and check durable state before trying again. |
| A matching `notifications/cancelled` arrives | HTTP 202 without a JSON-RPC result for the cancelled JSON request | End pending work. An in-progress write may already have committed. |
| The request ID is ambiguous | The notification is acknowledged. The calls keep running. | Give each concurrent request a distinct ID. |
| The client disconnects | No further response can be relied on | Pass through the request's abort signal or cancellation token and close resources in cleanup code. |

The gateway matches a cancellation to the caller and the active session,
when there is one. The number `7` and the string `"7"` are distinct.
Concurrent requests with the same ID, principal and session cannot be
distinguished. A cancellation notification for that combination stops
neither request. The [interruption tests](../connect/cancel-conformance.py)
hold callbacks open during each phase and check which later phases ran.

Cancellation is cooperative. A synchronous callback that blocks the event
loop can also delay an in-process timer. Use cancellable asynchronous I/O,
avoid long CPU-bound callbacks on a request thread, and make every write
safe to reconcile.

### Reading a result

For a typed success, clients read `result.structuredContent`. When a tool
with a declared output schema returns `isError: true`, the gateway moves
any structured error payload into
`result._meta["io.github.bdbrown4.agentgate/errorData"]`. This leaves
the success field available for the schema clients expect. JSON-RPC
errors live in the top-level `error` object.

Use an object for handler `_meta`. When moving structured error data,
the gateway keeps the other fields of a valid metadata object. A string,
array or null value contributes no fields. The error still carries the
original request ID and the structured details. The
[tool checks](../connect/tool-conformance.py) exercise all four cases.

See [response efficiency](efficiency.md) for projection constraints and
[validation limits](validation.md) for pattern, reference and result budgets.
